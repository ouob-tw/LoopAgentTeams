// What the voice assistant can do on the board: the tools its backend is given, each through the
// board's own routes as the calling device (inner-request.ts). A `read`, here, runs as often as
// asked. A `write` (voice-actions.ts) changes something: the call runs it once per spoken sentence
// (voice-utterances.ts) and gives it a line of its own in the conversation.
import type { TranscriptUpdate } from '../board/transcript.ts';
import { AGENT_STATUS_LABEL, everyController, phaseText, STATUS_LABEL, type Agent, type BoardSnapshot, type Controller } from '../board/types.ts';
import { lastSegment, shortName } from '../board/agents.ts';
import { agyTerminalLabel } from '../board/permissions.ts';
import type { BoardCaller } from './inner-request.ts';
import { boardRead, named, questionKey, VOICE_ACTIONS, type SeenQuestion, type VoiceWriteTool } from './voice-actions.ts';
import type { ActionResult } from './voice-results.ts';

export type ReadResult = { ok: true; data: unknown } | { ok: false; reason: string };
export type VoiceToolResult = ReadResult | ActionReport;
/** What the backend is told of an action (voice-actions.ts). */
export interface ActionReport {
	ok: boolean;
	state: ActionResult['state'];
	/** What came of it, in the words the user is to hear. */
	tell_user: string;
	note?: string;
	data?: unknown;
}

export interface VoiceToolContext {
	board: BoardCaller;
	signal: AbortSignal;
	/** The waiting questions as this call was last given them. */
	seen: Map<string, SeenQuestion>;
	/** As in `ActionContext`. */
	reply(): (turnId: string) => boolean;
}

export interface VoiceReadTool {
	name: string;
	description: string;
	inputSchema: object;
	kind: 'read';
	/** What its line in the conversation says while it runs. */
	label: string;
	run(args: Record<string, unknown>, context: VoiceToolContext): Promise<ReadResult>;
}
export type VoiceTool = VoiceReadTool | VoiceWriteTool;

/** How much of a controller's conversation one read gives. */
const TEXTS = 12;
const TEXT_CHARS = 700;
const REPORTS = 5;
const CONTEXT_CHARS = 500;
/** How many of the longer lists one read gives. */
const LISTED = 15;

const cut = (text: string, limit: number) => (text.length > limit ? `${text.slice(0, limit)}…` : text);

/** A route's answer, or why there is none, in the board's own words when it gave any. */
async function read<T>({ board, signal }: Pick<VoiceToolContext, 'board' | 'signal'>, path: string): Promise<{ ok: true; value: T } | { ok: false; reason: string }> {
	const { status, body } = await board('GET', path, { signal });
	if (status === 200 && body !== null) return { ok: true, value: body as T };
	if (status === 401) return { ok: false, reason: '這台裝置已登出' };
	const reason = (body as { reason?: unknown } | null)?.reason;
	return { ok: false, reason: typeof reason === 'string' ? reason : `看板沒有回應（${status}）` };
}

/** The board as it was read; a board that could read nothing is a failed read, not an empty one. */
export async function snapshotOf(context: Pick<VoiceToolContext, 'board' | 'signal'>): Promise<{ ok: true; value: BoardSnapshot } | { ok: false; reason: string }> {
	const result = await read<BoardSnapshot>(context, '/api/board');
	if (result.ok && result.value.errors.length && !everyController(result.value).length && !result.value.agents.length) return { ok: false, reason: result.value.errors[0] };
	return result;
}

/** How a controller is told apart by voice: its short name. */
export const controllerName = (controller: Pick<Controller, 'hcomName'>) => lastSegment(controller.hcomName);

function terminalStatus(agent?: Agent): string | null {
	return agent?.client === 'agy' && agent.inHerdr ? agyTerminalLabel(agent.agyTerminal) : null;
}

function controllerStatus(board: BoardSnapshot, controller: Controller): string {
	const agent = controller.client === 'agy' ? board.agents.find((row) =>
		row.id === controller.id && row.client === controller.client && row.inHerdr) : undefined;
	return terminalStatus(agent) ?? STATUS_LABEL[controller.status];
}

const agentStatus = (agent: Agent) => terminalStatus(agent) ?? AGENT_STATUS_LABEL[agent.status];

const boardStatus: VoiceReadTool = {
	name: 'board_status',
	description: '讀看板現況：等使用者回答的題目（含選項）與題數、所有主控和一般 Agent 的名稱與狀態、Agent 等使用者回應的提問與權限請求、未讀回報。',
	inputSchema: { type: 'object', properties: {}, additionalProperties: false },
	kind: 'read',
	label: '查看看板',
	async run(_args, context) {
		const result = await snapshotOf(context);
		if (!result.ok) return result;
		const board = result.value;
		const waiting = board.inbox.flatMap((item) => (item.kind === 'question' && item.unsent ? [item] : []));
		const nth = new Map<string, number>();
		const questions = waiting.map((item) => {
			const n = (nth.get(item.controllerId) ?? 0) + 1;
			nth.set(item.controllerId, n);
			const { id, revision, section_sha256: sectionSha256, title, kind, options } = item.question;
			const key = questionKey(item.controllerId, id);
			const before = context.seen.get(key);
			const rewritten = before && before.sectionSha256 !== sectionSha256 ? { replied: context.reply() } : before?.rewritten;
			context.seen.set(key, { revision, sectionSha256, title, kind, options, ...(rewritten ? { rewritten } : {}) });
			return {
				controller: lastSegment(item.hcomName),
				controller_id: item.controllerId,
				project: item.project,
				n,
				id: item.question.id,
				revision: item.question.revision,
				title: item.title,
				kind: item.question.kind,
				options: item.question.options.map((option) => `${option.letter} ${option.label}${option.recommended ? '（建議）' : ''}`),
				...(item.question.context ? { context: cut(item.question.context, CONTEXT_CHARS) } : {})
			};
		});
		const asks = board.asks.filter((ask) => ask.state === 'waiting').slice(0, LISTED);
		const reports = board.inbox.flatMap((item) => (item.kind === 'report' && !item.readAt && !item.archived ? [{ key: item.key, controller: lastSegment(item.hcomName), title: cut(item.title, 100) }] : [])).slice(0, LISTED);
		return {
			ok: true,
			data: {
				waiting_question_count: questions.length,
				waiting_questions: questions,
				...(asks.length ? { agent_prompts: asks.map((ask) => cut(JSON.stringify(ask), 1_500)) } : {}),
				...(reports.length ? { unread_reports: reports } : {}),
				...(board.demoShareRequests.length ? { demos_waiting_for_passkey: board.demoShareRequests.map((request) => request.name) } : {}),
				controllers: board.controllers.map((controller) => ({
					id: controller.id,
					name: controllerName(controller),
					project: controller.project,
					status: controllerStatus(board, controller),
					waiting_questions: controller.pendingCount,
					latest: cut(phaseText(controller), 200),
					...(controller.duty ? { duty: cut(controller.duty.text, 200) } : {})
				})),
				agents: board.agents.filter((agent) => !agent.controller && agent.id).map((agent) => ({ id: agent.id, name: shortName(agent), status: agentStatus(agent), folder: agent.folder.split('/').at(-1) })),
				closed_agents: board.closed.agents.filter((agent) => !agent.controller).slice(0, LISTED).map((agent) => ({ id: agent.id, name: agent.tab || lastSegment(agent.hcomName), folder: agent.folder.split('/').at(-1) })),
				...(board.errors.length ? { could_not_read: board.errors.map((error) => cut(error, 200)) } : {})
			}
		};
	}
};

const agentProgress: VoiceReadTool = {
	name: 'read_progress',
	description: '讀某個主控或 Agent 最近的對話與回報，用來回答它在做什麼、做到哪裡。',
	inputSchema: {
		type: 'object',
		properties: { target: { type: 'string', description: 'board_status 給的 id，或名稱；名稱不確定或有同名時先用 board_status 查 id' } },
		required: ['target'],
		additionalProperties: false
	},
	kind: 'read',
	label: '查看對話紀錄',
	async run(args, context) {
		if (typeof args.target !== 'string' || !args.target.trim()) return { ok: false, reason: '沒有指定要看哪一個主控或 Agent' };
		const board = await snapshotOf(context);
		if (!board.ok) return board;
		const target = named(board.value, args.target);
		if ('reason' in target) return { ok: false, reason: target.reason };
		const id = encodeURIComponent(target.id);
		const [talk, reports] = await Promise.all([
			read<TranscriptUpdate>(context, target.controller ? `/api/transcript?controller=${id}` : `/api/agents/transcript?session=${id}`),
			target.controller ? read<{ reports: { time: string; tag: string; summary: string }[] }>(context, `/api/reports?controller=${id}`) : null
		]);
		const page = talk.ok ? talk.value : { ok: false as const, reason: talk.reason };
		if (!page.ok && !(reports?.ok && reports.value.reports.length)) return { ok: false, reason: page.reason };
		const controller = target.controller ?? undefined;
		const agent = controller ? undefined : (target.agent ?? undefined);
		return {
			ok: true,
			data: {
				name: controller ? controllerName(controller) : agent ? shortName(agent) : args.target,
				status: controller ? controllerStatus(board.value, controller) : agent ? agentStatus(agent) : null,
				...(controller?.duty ? { duty: controller.duty.text } : {}),
				...(reports ? (reports.ok ? { reports: reports.value.reports.slice(0, REPORTS).map(({ time, tag, summary }) => ({ time, tag, summary: cut(summary, 300) })) } : { reports_unread: reports.reason }) : {}),
				...(page.ok
					? { conversation: page.page.items.filter((item) => item.kind !== 'tool').slice(-TEXTS).map((item) => ({ from: item.kind === 'user' ? 'user' : 'agent', time: item.time, text: cut(item.text, TEXT_CHARS) })) }
					: { conversation_unread: page.reason })
			}
		};
	}
};

export const VOICE_TOOLS: readonly VoiceTool[] = [boardStatus, agentProgress, boardRead, ...VOICE_ACTIONS];
