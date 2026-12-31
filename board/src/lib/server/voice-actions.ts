// What the voice assistant changes on the board (Spec #1119, #1121): one tool for each everyday
// action, and one for every other operation of the board, taken from the pass rules' own list
// (pass-rules.ts). Each goes through the board's own route as the calling device, so the login,
// test-device and preview checks are that route's, made again at that moment. What the conversation
// shows and the backend is told of an action comes only from what the route answered
// (voice-results.ts). A tool only says which request it makes; `effectOf` tells whether two are the same.
import { randomUUID } from 'node:crypto';
import { lastSegment, shortName } from '../board/agents.ts';
import { CLIENT_LABEL, isLaunchClient, type LaunchList } from '../board/launch.ts';
import type { QuotaSnapshot } from '../board/quota.ts';
import { everyController, isInactive, needsWake, type Agent, type BoardSnapshot, type Controller, type InboxItem } from '../board/types.ts';
import { PASS_RULES } from './pass-rules.ts';
import { ANSWERED_TEXT, CHANGED_TEXT, resultOf, whyUnread, type ActionResult, type BoardRequest } from './voice-results.ts';

/** An action whose target is settled. */
export interface VoiceAction {
	/** What is done and to whom, then with what: the two parts of its line. */
	title: string;
	content: string;
	request: BoardRequest;
	/** The controller or agent it is done to, when it is one. */
	subject?: string;
	/** The inbox item where the user can answer instead, when the question has changed. */
	item?: string;
}

/** An action, or why there is none: `ask`, it is not clear for whom or what, so nothing was tried
 *  and the user is asked; otherwise a refusal, which gets its own line. */
export type Prepared = VoiceAction | { ask: string } | { title: string; content: string; refused: string; item?: string; /** The answer it would have been. */ question?: BoardRequest };

/** What a tool can use: the board's routes, and what this call has read of the waiting questions. */
export interface ActionContext {
	board(method: string, path: string, options?: { body?: unknown; signal?: AbortSignal }): Promise<{ status: number; body: unknown }>;
	/** The questions as the board last had them, by `questionKey`: an answer goes to that version. */
	seen: Map<string, SeenQuestion>;
	snapshot(): Promise<{ ok: true; value: BoardSnapshot } | { ok: false; reason: string }>;
}
export interface SeenQuestion {
	revision: number;
	sectionSha256: string;
	title: string;
	kind: 'single' | 'multi' | 'text';
	options: { letter: string; label: string }[];
	/** The version it had when the board first published it in this conversation, or before it. */
	first: string;
	/** It has had another since. The user may have heard any of them, and which cannot be told: it is
	 *  not answered by voice in this conversation, even if it is put back. */
	changed: boolean;
	/** board_status has listed it: nothing is answered that the backend was never given. */
	listed: boolean;
	/** Answered, whether or not its controller has recorded that. */
	settled: boolean;
	/** Its item in the inbox. */
	item: string;
}
const versionOf = (revision: number, sectionSha256: string) => `${revision} ${sectionSha256}`;
export const questionKey = (controllerId: string, questionId: string) => `${controllerId} ${questionId}`;

/** Note the questions of every controller as the board has them now. */
export function remember(seen: Map<string, SeenQuestion>, inbox: InboxItem[]): void {
	for (const entry of inbox) {
		if (entry.kind !== 'question') continue;
		const { id, revision, section_sha256: sectionSha256, title, kind, options, status } = entry.question;
		const key = questionKey(entry.controllerId, id);
		const before = seen.get(key);
		const version = versionOf(revision, sectionSha256);
		// The answer written into it makes it another version, but not another question.
		if (before && status !== 'pending') before.settled = true;
		else seen.set(key, { revision, sectionSha256, title, kind, options, first: before?.first ?? version, changed: !!before && (before.changed || before.first !== version), listed: !!before?.listed, settled: status !== 'pending', item: entry.key });
	}
}

export interface VoiceWriteTool {
	name: string;
	description: string;
	inputSchema: object;
	kind: 'write';
	prepare(args: Record<string, unknown>, context: ActionContext): Promise<Prepared>;
}

/** Someone on the board a call names. */
export interface Target {
	id: string;
	name: string;
	controller: Controller | null;
	agent: Agent | null;
	/** Only in the list of closed agents. */
	closed: boolean;
}

/** The controller or agent a call names: by its ID, or by a name only one has. One at work comes
 *  before others of its name that are not. */
export function named(board: BoardSnapshot, wanted: unknown): Target | { reason: string } {
	if (typeof wanted !== 'string' || !wanted.trim()) return { reason: '沒有說是哪一個主控或 Agent' };
	const same = (name: string | null | undefined) => !!name && name.toLowerCase() === wanted.trim().toLowerCase();
	const agents = new Map(board.agents.filter((agent) => agent.id).map((agent) => [agent.id!, agent]));
	const all: (Target & { names: (string | null)[]; project: string | null; off: boolean })[] = [
		...everyController(board).map((controller) => ({
			id: controller.id, name: lastSegment(controller.hcomName), controller, agent: agents.get(controller.id) ?? null, closed: false,
			names: [controller.hcomName, lastSegment(controller.hcomName)], project: controller.project, off: isInactive(controller.status)
		})),
		...[...agents.values()].filter((agent) => !agent.controller).map((agent) => ({ id: agent.id!, name: shortName(agent), controller: null, agent, closed: false, names: [agent.name, shortName(agent)], project: null, off: false })),
		...board.closed.agents.filter((agent) => !agent.controller).map((agent) => ({ id: agent.id, name: agent.tab || lastSegment(agent.hcomName), controller: null, agent: null, closed: true, names: [agent.hcomName, lastSegment(agent.hcomName), agent.tab], project: null, off: true }))
	];
	const byId = all.find((entry) => entry.id === wanted);
	if (byId) return byId;
	let found = all.filter((entry) => entry.names.some(same));
	// A project's name will do when one controller works in it.
	if (!found.length) found = all.filter((entry) => same(entry.project));
	if (found.some((entry) => !entry.off)) found = found.filter((entry) => !entry.off);
	if (found.length === 1) return found[0];
	return { reason: found.length ? '有好幾個同名的，請問使用者是哪個專案的' : '看板上沒有這個主控或 Agent，請對照名單，仍分不出來就問使用者' };
}

const text = (value: unknown) => (typeof value === 'string' ? value.trim() : '');
/** The same arguments in any order are the same. */
const stable = (value: unknown): string =>
	JSON.stringify(value, (_key, entry) => (entry && typeof entry === 'object' && !Array.isArray(entry) ? Object.fromEntries(Object.entries(entry).sort(([a], [b]) => (a < b ? -1 : 1))) : entry));

/** A request with a body, by its line in the pass rules, whose address has no value in it. */
const post = (path: string, body: Record<string, unknown>): BoardRequest => ({ operation: `POST ${path}`, path, body });

/** What a route wants of its own for each request, which says nothing of what is done. */
const ownId = (operation: string): string | null =>
	operation === 'POST /api/agents/keys' || operation === 'POST /api/agents/screen/recover' ? 'recovery' : operation.startsWith('POST /api/residents/[id]/') ? 'requestId' : null;

/** The fields with words to someone. Within one sentence the same words are the same change whatever
 *  their punctuation and spacing: another turn may write them otherwise. */
const WORDS = new Set(['text', 'note', 'reason']);
const sameWords = (value: string) => value.normalize('NFC').replace(/[\s\p{P}]+/gu, '') || value;

/** The ways to say something to someone: which one it takes depends on whether they are at work then. */
const SAYING = new Set(['POST /api/messages', 'POST /api/wake', 'POST /api/agents/send', 'POST /api/agents/closed/resume']);
const MODEL = new Set(['POST /api/model', 'POST /api/agents/model']);

/** What a request does, from the request alone: two with the same effect are one change for a
 *  sentence, whichever tool or name they came by, and any difference makes them two. */
export function effectOf({ operation, path, body = {} }: BoardRequest): string {
	// A question takes one answer, so a sentence gives it one, whatever version is read meanwhile.
	if (operation === 'POST /api/answers') return stable(['answer', body.controllerId, body.questionId]);
	const own = ownId(operation);
	const fields = Object.fromEntries(Object.entries(body).filter(([key]) => key !== own).map(([key, value]) => [key, WORDS.has(key) && typeof value === 'string' ? sameWords(value) : value]));
	const { controllerId, session = controllerId, ...rest } = fields;
	if (SAYING.has(operation)) return stable(['say', session, rest]);
	if (MODEL.has(operation)) return stable(['model', session, rest]);
	return stable([operation, path, fields]);
}

/** Ask it of the board, once; what came of it by the board's answer. */
export async function perform(request: BoardRequest, board: ActionContext['board']): Promise<ActionResult> {
	const own = ownId(request.operation);
	const body = own ? { ...request.body, [own]: randomUUID() } : request.body;
	const { status, body: answer } = await board(request.operation.split(' ')[0], request.path, body ? { body } : {});
	return resultOf({ ...request, body }, status, answer);
}

/** What an action's target was told by: the call holds one the user did not name to the page open when
 *  the sentence was begun (voice-page.ts). */
const NAMED = {
	named: { type: 'boolean', description: '對象是使用者說出名稱的，或你反問後他回答的，填 true。使用者說「他」「這個」或沒說對象，指開著的頁面，填 false' },
	sentence: { type: 'string', description: '看板要求時才填：使用者說這件事的那句話的編號' }
};
const TARGET = { type: 'string', description: 'board_status 給的 id；沒有 id 時用名稱' };

/** Say something to a controller or agent, the way the board's own box does: one that is not at work
 *  is woken with it. */
function saying({ id, name, controller, closed }: Target, message: string, waking: boolean): VoiceAction {
	const wakes = controller ? waking || needsWake(controller) : closed;
	return {
		subject: id,
		title: waking ? `喚醒 ${name}` : wakes ? `喚醒並傳話給 ${name}` : `傳話給 ${name}`,
		content: message,
		request: controller ? post(wakes ? '/api/wake' : '/api/messages', { controllerId: id, text: message }) : post(closed ? '/api/agents/closed/resume' : '/api/agents/send', { session: id, text: message })
	};
}

async function targetOf(args: Record<string, unknown>, context: ActionContext): Promise<{ target: Target; board: BoardSnapshot } | { ask: string }> {
	const board = await context.snapshot();
	if (!board.ok) return { ask: `看板讀不到，什麼都沒做：${board.reason}` };
	const target = named(board.value, args.target);
	return 'reason' in target ? { ask: target.reason } : { target, board: board.value };
}

const sendMessage: VoiceWriteTool = {
	name: 'send_message',
	description: '傳話給一個主控或 Agent。內容照使用者說的意思寫，不加自己的話。它沒在執行時，看板會叫醒它再傳。',
	inputSchema: { type: 'object', properties: { target: TARGET, ...NAMED, text: { type: 'string', description: '要傳的內容' } }, required: ['target', 'named', 'text'], additionalProperties: false },
	kind: 'write',
	async prepare(args, context) {
		const message = text(args.text);
		if (!message) return { ask: '沒有說要傳什麼' };
		const found = await targetOf(args, context);
		return 'ask' in found ? found : saying(found.target, message, false);
	}
};

const WAKE_TEXT = '請繼續。';
const wake: VoiceWriteTool = {
	name: 'wake',
	description: '喚醒一個主控或 Agent，讓它繼續做事；已關閉的會接回來。',
	inputSchema: { type: 'object', properties: { target: TARGET, ...NAMED, text: { type: 'string', description: `使用者有交代要說什麼才給；不給就說「${WAKE_TEXT}」` } }, required: ['target', 'named'], additionalProperties: false },
	kind: 'write',
	async prepare(args, context) {
		const found = await targetOf(args, context);
		return 'ask' in found ? found : saying(found.target, text(args.text) || WAKE_TEXT, true);
	}
};

const onAgent = (name: 'interrupt' | 'close', verb: string, description: string): VoiceWriteTool => ({
	name,
	description,
	inputSchema: { type: 'object', properties: { target: TARGET, ...NAMED }, required: ['target', 'named'], additionalProperties: false },
	kind: 'write',
	async prepare(args, context) {
		const found = await targetOf(args, context);
		if ('ask' in found) return found;
		const { target } = found;
		const title = `${verb} ${target.name}`;
		if (target.closed) return { title, content: '', refused: '它已經關閉了' };
		return { subject: target.id, title, content: '', request: post(`/api/agents/${name}`, { session: target.id }) };
	}
});

const answerQuestion: VoiceWriteTool = {
	name: 'answer_question',
	description: '回答一題等使用者決定的題目。先用 board_status 讀過這一題，再照它給的 controller_id、id、revision 填。題目已改版或已回答時照實說，不要改答新的題目。',
	inputSchema: {
		type: 'object',
		properties: {
			controller_id: { type: 'string' },
			...NAMED,
			question_id: { type: 'string' },
			revision: { type: 'integer' },
			options: { type: 'array', items: { type: 'string' }, description: '選項的代號，例如 ["A"]；使用者說的是別的答案時留空，寫在 text' },
			text: { type: 'string', description: '沒有選項的題目，或選項以外的答案' },
			note: { type: 'string', description: '使用者在選項之外補充的話；沒有就不給' }
		},
		required: ['controller_id', 'named', 'question_id', 'revision'],
		additionalProperties: false
	},
	kind: 'write',
	async prepare(args, context) {
		const controllerId = text(args.controller_id);
		const questionId = text(args.question_id);
		const board = await context.snapshot();
		if (!board.ok) return { ask: `看板讀不到，什麼都沒做：${board.reason}` };
		const seen = context.seen.get(questionKey(controllerId, questionId));
		if (!seen) return { ask: '看板沒有這一題，請先用 board_status 讀題目' };
		const controller = everyController(board.value).find((entry) => entry.id === controllerId);
		const title = `回答${controller ? ` ${lastSegment(controller.hcomName)}` : ''}：${seen.title}`;
		const question = post('/api/answers', { controllerId, questionId });
		if (seen.settled || board.value.recordedKeys.includes(seen.item)) return { title, content: '', refused: ANSWERED_TEXT, question };
		if (seen.changed) return { title, content: '', refused: CHANGED_TEXT, item: seen.item, question };
		if (!seen.listed || seen.revision !== args.revision) return { ask: '還沒讀過這一題的這個版本，請先用 board_status 讀題目' };
		const letters = Array.isArray(args.options) ? args.options.map((option) => text(option).toUpperCase()) : [];
		const select = letters.map((letter) => seen.options.findIndex((option) => option.letter.toUpperCase() === letter) + 1);
		const own = text(args.text);
		if (select.includes(0)) return { ask: '這一題沒有這個選項，請問使用者要選哪一個' };
		if (!select.length && !own) return { ask: '沒有說要怎麼回答，請問使用者' };
		if (seen.kind !== 'multi' && select.length + (own ? 1 : 0) > 1) return { ask: '這一題只能有一個答案，請問使用者要哪一個；補充的話放在 note' };
		const note = text(args.note);
		const chosen = [...select.map((position) => seen.options[position - 1].label), ...(own ? [own] : [])].join('、');
		return {
			subject: controllerId,
			title,
			item: seen.item,
			content: note ? `${chosen}（${note}）` : chosen,
			request: post('/api/answers', { controllerId, questionId, revision: seen.revision, sectionSha256: seen.sectionSha256, select, text: own, note })
		};
	}
};

const launch: VoiceWriteTool = {
	name: 'launch',
	description: '開一個新的主控或 Agent，交代第一件事。使用者沒說專案就不給 project 和 beside，看板會用最近開過的專案，不必反問。',
	inputSchema: {
		type: 'object',
		properties: {
			kind: { type: 'string', enum: ['controller', 'agent'], description: '主控，或一般 Agent（助手）' },
			task: { type: 'string', description: '第一件要它做的事，照使用者說的意思寫' },
			project: { type: 'string', description: '專案名稱，或資料夾完整路徑' },
			beside: { type: 'string', description: '在哪個主控或 Agent 的專案和工作區裡開：它的 id 或名稱' },
			...NAMED,
			client: { type: 'string', enum: ['claude', 'codex', 'agy'], description: '使用者有指定才給' },
			name: { type: 'string', description: '一般 Agent 的分頁名稱；使用者有指定才給' }
		},
		required: ['kind', 'task'],
		additionalProperties: false
	},
	kind: 'write',
	async prepare(args, context) {
		const task = text(args.task);
		if (args.kind !== 'controller' && args.kind !== 'agent') return { ask: '沒有說要開主控還是 Agent' };
		if (!task) return { ask: '沒有說要它做什麼' };
		const [board, launches] = await Promise.all([context.snapshot(), context.board('GET', '/api/launches')]);
		if (!board.ok) return { ask: `看板讀不到，什麼都沒做：${board.reason}` };
		if (launches.status !== 200) return { ask: `讀不到專案清單，什麼都沒做：${whyUnread(launches.status, launches.body)}` };
		const list = launches.body as LaunchList;
		const lately = list.launches.find((entry) => entry.role !== 'agent');
		let folder: string | undefined;
		let workspace: string | null = null;
		let subject: string | undefined;
		if (text(args.beside)) {
			const near = named(board.value, args.beside);
			if ('reason' in near) return { ask: near.reason };
			subject = near.id;
			folder = near.controller?.workspace ?? near.agent?.folder;
			workspace = near.agent?.herdr.workspace ?? near.controller?.herdr?.workspace ?? null;
		} else if (text(args.project)) {
			const wanted = text(args.project).toLowerCase();
			const folders = new Set([...everyController(board.value).map((entry) => entry.workspace), ...list.projects.filter((entry) => entry.exists).map((entry) => entry.path)]);
			const fits = [...folders].filter((path) => path.toLowerCase() === wanted || path.split('/').at(-1)!.toLowerCase() === wanted);
			if (fits.length > 1) return { ask: `有好幾個同名的專案，請問使用者是哪一個：${fits.join('、')}` };
			if (!fits.length) return { ask: '找不到這個專案，請問使用者是哪一個' };
			folder = fits[0];
		} else {
			const usable = list.projects.filter((entry) => entry.exists && (args.kind === 'agent' || entry.git));
			folder = usable.find((entry) => entry.path === lately?.folder)?.path ?? usable[0]?.path;
		}
		if (!folder) return { ask: '不知道要開在哪個專案，請問使用者' };
		const client = isLaunchClient(args.client) ? args.client : (lately?.client ?? 'claude');
		const known = workspace !== null && board.value.workspaces.some((entry) => entry.id === workspace);
		const controller = args.kind === 'controller';
		const body = {
			client, folder, text: task, gitInit: false,
			...(controller ? { mode: 'manual' } : { agent: { tabName: text(args.name).slice(0, 60) }, workspace: known ? { kind: 'existing', id: workspace } : { kind: 'auto' } })
		};
		return {
			subject,
			title: `開新${controller ? '主控' : ' Agent'}（${folder.split('/').at(-1)}，${CLIENT_LABEL[client]}）`,
			content: task,
			request: post('/api/launches', body)
		};
	}
};

// --- Every other operation ----------------------------------------------------------------------

/** Operations that have a tool of their own above. */
const OWN_TOOL: Record<string, string> = {
	'POST /api/answers': 'answer_question',
	'POST /api/messages': 'send_message',
	'POST /api/agents/send': 'send_message',
	'POST /api/wake': 'wake',
	'POST /api/agents/closed/resume': 'wake',
	'POST /api/agents/interrupt': 'interrupt',
	'POST /api/agents/close': 'close',
	'POST /api/launches': 'launch'
};
/** The user's own to do, though their class would let a device: logging a Codex account in (Spec
 *  #1119), and settling an agent's share request, which must stay as it is until the user's passkey. */
const USERS_OWN = new Set(['GET /api/quota/codex-login', 'POST /api/quota/codex-login', 'DELETE /api/demo-share/requests/[name]']);

/** What an operation takes, where it takes anything: `?` for the address, the rest for the body. */
export const OPERATION_FIELDS: Record<string, string> = {
	'GET /api/agents/log': '?session', 'GET /api/agents/model': '?session', 'GET /api/agents/permission': '?session', 'GET /api/agents/recorded': '?session',
	'GET /api/agents/transcript': '?session', 'GET /api/agents/transcript/mine': '?session', 'GET /api/agents/workspace/close': '?workspace',
	'GET /api/answered': '?controller', 'GET /api/browse': '?q=路徑', 'GET /api/issue-tracker': '?folder', 'GET /api/launches/defaults': '?folder',
	'GET /api/ledger/evidence': '?path', 'GET /api/ledger/rounds': '?controller', 'GET /api/messages': '?controller', 'GET /api/model': '?controller',
	'GET /api/preauth': '?controller', 'GET /api/reports': '?controller', 'GET /api/review': '?controller', 'GET /api/skills': '?client&folder',
	'GET /api/transcript': '?controller', 'GET /api/transcript/mine': '?controller',
	'POST /api/answers/notify': 'controllerId',
	'POST /api/asks/answer': '權限請求 {id, decision: allow|deny, reason?}；提問 {id, picks: [{select: [選項序號，從 1 起], other: 布林, text: 其他答案}]}，每題一個；看 board_status 的 agent_prompts',
	'POST /api/asks/resend': 'id',
	'POST /api/inbox/read': 'key（board_status 的 unread_reports）', 'POST /api/inbox/unread': 'key',
	'POST /api/agents/agy-confirm': 'session', 'POST /api/agents/keys': 'session, keys: [{key: "enter"} 或 {text}]', 'POST /api/agents/steer': 'session',
	'POST /api/agents/model': 'session, model, effort（null 是預設）', 'POST /api/agents/model/abandon': 'session',
	'POST /api/agents/pause': 'session', 'POST /api/agents/unpause': 'session', 'POST /api/agents/permission': 'session, mode（可用的看 GET /api/agents/permission）',
	'POST /api/agents/relink': 'session', 'POST /api/agents/screen/recover': 'session',
	'POST /api/agents/tab/move': 'workspace, tab, session, onto: 目標分頁', 'POST /api/agents/tab/rename': 'workspace, tab, session, label',
	'POST /api/agents/workspace/close': 'workspace, agents: 數量, tabs: 數量（先讀 GET /api/agents/workspace/close）', 'POST /api/agents/workspace/move': 'workspace, onto: 目標工作區',
	'POST /api/model': 'controllerId, model, effort（null 是預設）', 'POST /api/wake/abandon': 'controllerId, wakeId', 'POST /api/delegated/seen': 'controllerId, id',
	'PUT /api/preauth': 'layer: project|global, controller, sha256, changes（先讀 GET /api/preauth）',
	'POST /api/unattended': 'controllerId, op: create|update|close, goal, done: [完成條件], scope: {ticket_confirmation, assume_defaults, prototype_decide} 布林, maxHours',
	'PUT /api/unattended/settings': '先讀 GET /api/unattended/settings，照它的形狀改',
	'POST /api/automation': '一個任務，形狀照 GET /api/automation', 'PUT /api/automation/[id]': '整個任務，形狀照 GET /api/automation', 'DELETE /api/automation/[id]': '',
	'POST /api/automation/[id]/pause': 'paused: 布林', 'POST /api/automation/[id]/run': '', 'POST /api/automation/[id]/stop': '', 'POST /api/automation/[id]/reply': 'text',
	'POST /api/automation/[id]/carried': 'marker', 'POST /api/automation/[id]/dismiss-missed': '', 'POST /api/automation/[id]/trigger': '', 'POST /api/automation/[id]/retry': '',
	'POST /api/residents/[id]/pause': '', 'POST /api/residents/[id]/resume': '', 'POST /api/residents/[id]/restart': '', 'POST /api/residents/[id]/send': 'text',
	'POST /api/residents/[id]/permissions': 'ref, ability, on: 布林, revision（先讀 GET 同一個）',
	'POST /api/alerts/[id]/dismiss': '', 'POST /api/pd/deny': 'id', 'POST /api/ask-user': 'kind: task-proposal|pd|demo-share, id: 那一筆的 id（密碼庫請求是數字，demo-share 是名稱）；推播到使用者手機請他核准，不會替他核准', 'POST /api/task-proposals/[id]/reject': 'reason',
	'PUT /api/demo-share': 'name，再加 shared: 布林（公開或收回）或 keep: 布林（永久保存）；名稱看 GET /api/demo-share',
	'PUT /api/usage-style': 'style: detailed|compact', 'PUT /api/translate-mode': 'mode: auto|manual',
	'POST /api/quota/redeem': 'resetKey, creditKey（看 GET /api/quota）', 'POST /api/quota/account': 'resetKey，再加 weight 或 enabled', 'POST /api/quota/reserve': 'resetKey, reserve',
	'POST /api/quota/codex-use': '要改的開關: 布林（看 GET /api/quota/codex-use）', 'POST /api/model-settings': 'item, model, version（看 GET /api/model-settings）',
	'POST /api/refresh': ''
};
/** They take a file, a recording or a page's own report: not to be asked for by voice. */
const NOT_SPOKEN = new Set(['POST /api/translate', 'POST /api/voice', 'POST /api/uploads', 'PUT /api/uploads/[id]', 'POST /api/client-error']);

/** Whether an operation of the pass rules can be asked for by voice: `users`, only the user may do
 *  it; null for what is no operation here (the call itself, streams, pages). */
export function operationKind(operation: string): 'open' | 'users' | null {
	const rule = Object.hasOwn(PASS_RULES, operation) ? PASS_RULES[operation][0] : undefined;
	if (!rule) return null;
	if (rule === 'passkey' || rule === 'login' || USERS_OWN.has(operation)) return 'users';
	const path = operation.split(' ')[1];
	if (rule === 'later' || NOT_SPOKEN.has(operation) || !path.startsWith('/api/') || path.startsWith('/api/voice-call') || path.endsWith('/events')) return null;
	return 'open';
}

const listed = (read: boolean) =>
	Object.entries(PASS_RULES)
		.filter(([operation]) => operation.startsWith('GET ') === read && operationKind(operation) === 'open' && !OWN_TOOL[operation])
		.map(([operation, [, words]]) => `${operation} ${words}${OPERATION_FIELDS[operation] ? `：${OPERATION_FIELDS[operation]}` : ''}`)
		.join('\n');

const REQUEST_SCHEMA = {
	operation: { type: 'string', description: '清單裡的一項，例如 PUT /api/usage-style；方括號照原樣寫' },
	path: { type: 'object', description: '方括號裡的值，例如 {"id": "..."}', additionalProperties: { type: 'string' } },
	query: { type: 'object', description: '網址參數（清單中 ? 開頭的）', additionalProperties: { type: 'string' } }
};

/** The address of an operation with its values; null when one is missing or not plain. */
function addressOf(operation: string, args: Record<string, unknown>): string | null {
	const values = (args.path && typeof args.path === 'object' ? args.path : {}) as Record<string, unknown>;
	let whole = true;
	const path = operation.split(' ')[1].replace(/\[(\w+)\]/g, (_, name) => {
		const value = values[name];
		// A dot segment would make it another address than the one that was checked.
		if (typeof value !== 'string' || !value || /^\.+$/.test(value)) whole = false;
		return encodeURIComponent(String(value));
	});
	const query = new URLSearchParams(Object.entries((args.query && typeof args.query === 'object' ? args.query : {}) as Record<string, unknown>).filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
	return whole ? path + (query.size ? `?${query}` : '') : null;
}

export const USERS_OWN_TEXT = '要你自己在看板上處理，語音不能做';
const NO_OPERATION = '看板沒有這個操作，請照清單寫';
const READ_CHARS = 12_000;

export const boardRead = {
	name: 'board_read',
	description: `讀看板的其他資料；看板現況和某個主控的進度用 board_status、read_progress。可用的：\n${listed(true)}`,
	inputSchema: { type: 'object', properties: REQUEST_SCHEMA, required: ['operation'], additionalProperties: false },
	kind: 'read' as const,
	label: '查看看板資料',
	async run(args: Record<string, unknown>, { board, signal }: { board: ActionContext['board']; signal: AbortSignal }) {
		const operation = text(args.operation);
		const kind = operation.startsWith('GET ') ? operationKind(operation) : null;
		if (kind !== 'open') return { ok: false as const, reason: kind ? USERS_OWN_TEXT : NO_OPERATION };
		const path = addressOf(operation, args);
		if (!path) return { ok: false as const, reason: '少了網址裡的值' };
		const { status, body } = await board('GET', path, { signal });
		if (status !== 200) return { ok: false as const, reason: whyUnread(status, body) };
		const whole = JSON.stringify(body);
		return { ok: true as const, data: whole.length > READ_CHARS ? `${whole.slice(0, READ_CHARS)}…（太長，後面省略）` : body };
	}
};

/** What the fields of a request are called on its line; one not here keeps its own name. */
const FIELD_NAME: Record<string, string> = {
	session: '對象', controllerId: '對象', controller: '對象', id: '編號', name: '名稱', label: '名稱', text: '內容', reason: '原因', model: '模型', effort: '思考強度', mode: '模式', style: '樣式',
	shared: '公開', keep: '永久保存', paused: '暫停', enabled: '啟用', weight: '權重', reserve: '保留額度', on: '開啟', goal: '目標', done: '完成條件', decision: '決定', maxHours: '最長時數', layer: '範圍', changes: '改動'
};
/** Only for the board: the line leaves them out. */
const UNSAID = new Set(['sha256', 'recovery', 'version', 'revision', 'requestId', 'resetKey', 'creditKey']);

/** The name something with this ID has in the board's data, when it has one. */
function nameIn(data: unknown, id: string): string | null {
	if (!data || typeof data !== 'object') return null;
	if (!Array.isArray(data)) {
		const entry = data as Record<string, unknown>;
		const name = [entry.hcomName, entry.title, entry.name, entry.label].find((value): value is string => typeof value === 'string' && !!value);
		if (entry.id === id && name) return name === entry.hcomName ? lastSegment(name) : name;
	}
	for (const value of Object.values(data)) {
		const found = nameIn(value, id);
		if (found) return found;
	}
	return null;
}

const saidValue = (value: unknown): string =>
	typeof value === 'boolean' ? (value ? '是' : '否') : value === null ? '預設' : Array.isArray(value) ? value.map(saidValue).join('、') : typeof value === 'object' ? Object.entries(value).map(([key, entry]) => `${FIELD_NAME[key] ?? key}：${saidValue(entry)}`).join('，') : String(value);

const operate: VoiceWriteTool = {
	name: 'board_operate',
	description: `做看板的其他操作。需要編號或現況時先用 board_status 或 board_read 讀。可用的：\n${listed(false)}`,
	inputSchema: { type: 'object', properties: { ...REQUEST_SCHEMA, ...NAMED, body: { type: 'object', description: '清單中冒號後面的欄位' } }, required: ['operation', 'named'], additionalProperties: false },
	kind: 'write',
	async prepare(args, context) {
		const operation = text(args.operation);
		if (OWN_TOOL[operation]) return { ask: `這個操作請用 ${OWN_TOOL[operation]}` };
		const kind = operation.startsWith('GET ') ? null : operationKind(operation);
		if (!kind) return { ask: NO_OPERATION };
		const title = PASS_RULES[operation][1];
		if (kind === 'users') return { title, content: '', refused: USERS_OWN_TEXT };
		const path = addressOf(operation, args);
		if (!path) return { ask: '少了網址裡的值，請先讀清單找編號' };
		const [method] = operation.split(' ');
		const body = (args.body && typeof args.body === 'object' && !Array.isArray(args.body) ? args.body : {}) as Record<string, unknown>;
		// The IDs in it by name, from the list the operation belongs to and the board.
		const parts = [...Object.entries((args.path ?? {}) as Record<string, unknown>), ...Object.entries(body)].filter(([key]) => !UNSAID.has(key));
		const collection = /^\/api\/([\w-]+)\/\[id\]/.exec(operation.split(' ')[1])?.[1];
		const [board, list] = await Promise.all([context.snapshot(), collection && operationKind(`GET /api/${collection}`) === 'open' ? context.board('GET', `/api/${collection}`) : null]);
		// An account goes by a key that says nothing; its card has the address it is logged in with.
		let account: string[] = [];
		if (typeof body.resetKey === 'string') {
			const quota = await context.board('GET', '/api/quota');
			const email = quota.status === 200 ? (quota.body as QuotaSnapshot).codex.accounts?.find((entry) => entry.resetKey === body.resetKey)?.email : undefined;
			if (!email) return { ask: '額度清單上找不到這個帳號，什麼都沒做；請先讀 GET /api/quota' };
			account = [`帳號：${email}`];
		}
		const said = parts.map(([key, value]) => {
			const name = typeof value === 'string' ? (nameIn(list?.body, value) ?? (board.ok ? nameIn(board.value, value) : null)) : null;
			return name ?? `${FIELD_NAME[key] ?? key}：${saidValue(value)}`;
		});
		const content = [...account, ...said].join('，').slice(0, 1_000);
		// A prompt is its agent's.
		const asker = board.ok ? board.value.asks.find((ask) => parts.some(([, value]) => value === ask.id))?.sessionId : undefined;
		const subject = [body.session, body.controllerId, body.controller, asker].find((value): value is string => typeof value === 'string');
		return { subject, title, content, request: { operation, path, ...(method === 'DELETE' ? {} : { body }) } };
	}
};

export const VOICE_ACTIONS: readonly VoiceWriteTool[] = [
	answerQuestion,
	sendMessage,
	launch,
	wake,
	onAgent('interrupt', '中斷', '中斷一個主控或 Agent 正在做的事；它不會關閉。'),
	onAgent('close', '關閉', '關閉一個主控或 Agent。使用者要停下手邊工作時用 interrupt，不是這個。'),
	operate
];
