// What the voice assistant can do on the board: the tools its backend is given, each through the
// board's own routes as the calling device (inner-request.ts). A `read` runs as often as asked. A
// `write` changes something: the call runs it once per spoken sentence (voice-utterances.ts), so a
// new one only has to be added to the list with that kind.
import type { TranscriptUpdate } from '../board/transcript.ts';
import { AGENT_STATUS_LABEL, everyController, phaseText, STATUS_LABEL, type Agent, type BoardSnapshot, type Controller } from '../board/types.ts';
import { lastSegment, shortName } from '../board/agents.ts';
import { agyTerminalLabel } from '../board/permissions.ts';
import type { BoardCaller } from './inner-request.ts';

export type VoiceToolResult = { ok: true; data: unknown } | { ok: false; reason: string };

export interface VoiceToolContext {
	board: BoardCaller;
	signal: AbortSignal;
}

export interface VoiceTool {
	name: string;
	description: string;
	inputSchema: object;
	kind: 'read' | 'write';
	/** What its line in the conversation says while it runs. */
	label: string;
	run(args: Record<string, unknown>, context: VoiceToolContext): Promise<VoiceToolResult>;
}

/** How much of a controller's conversation one read gives. */
const TEXTS = 12;
const TEXT_CHARS = 700;
const REPORTS = 5;
const CONTEXT_CHARS = 500;

const cut = (text: string, limit: number) => (text.length > limit ? `${text.slice(0, limit)}…` : text);

/** A route's answer, or why there is none, in the board's own words when it gave any. */
async function read<T>({ board, signal }: VoiceToolContext, path: string): Promise<{ ok: true; value: T } | { ok: false; reason: string }> {
	const { status, body } = await board('GET', path, { signal });
	if (status === 200 && body !== null) return { ok: true, value: body as T };
	if (status === 401) return { ok: false, reason: '這台裝置已登出' };
	const reason = (body as { reason?: unknown } | null)?.reason;
	return { ok: false, reason: typeof reason === 'string' ? reason : `看板沒有回應（${status}）` };
}

/** The board as it was read; a board that could read nothing is a failed read, not an empty one. */
async function snapshotOf(context: VoiceToolContext): Promise<{ ok: true; value: BoardSnapshot } | { ok: false; reason: string }> {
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

const boardStatus: VoiceTool = {
	name: 'board_status',
	description: '讀看板現況：等使用者回答的題目（含選項）與題數、所有主控和一般 Agent 的名稱與狀態。',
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
			return {
				controller: lastSegment(item.hcomName),
				controller_id: item.controllerId,
				project: item.project,
				n,
				id: item.question.id,
				revision: item.question.revision,
				title: item.title,
				options: item.question.options.map((option) => `${option.letter} ${option.label}${option.recommended ? '（建議）' : ''}`),
				...(item.question.context ? { context: cut(item.question.context, CONTEXT_CHARS) } : {})
			};
		});
		const asks = board.asks.filter((ask) => ask.state === 'waiting').length;
		return {
			ok: true,
			data: {
				waiting_question_count: questions.length,
				waiting_questions: questions,
				...(asks ? { agent_prompts_waiting: asks } : {}),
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
				...(board.errors.length ? { could_not_read: board.errors.map((error) => cut(error, 200)) } : {})
			}
		};
	}
};

/** The controller or agent a call names: by its ID, or by a name only one has. */
function named(board: BoardSnapshot, wanted: string): { id: string; client: string; controller: boolean } | { reason: string } {
	const controllers = everyController(board);
	const agents = board.agents.filter((agent) => agent.id && !agent.controller);
	const same = (name: string) => name.toLowerCase() === wanted.trim().toLowerCase();
	const found = new Map<string, { client: string; controller: boolean }>();
	for (const controller of controllers) if (controller.id === wanted || same(controller.hcomName) || same(controllerName(controller))) found.set(controller.id, { client: controller.client, controller: true });
	for (const agent of agents) if (!found.has(agent.id!) && (agent.id === wanted || same(agent.name) || same(shortName(agent)))) found.set(agent.id!, { client: agent.client, controller: false });
	// A project's name will do when one controller works in it.
	if (!found.size) for (const controller of controllers) if (same(controller.project)) found.set(controller.id, { client: controller.client, controller: true });
	if (found.size === 1) return [...found].map(([id, entry]) => ({ id, ...entry }))[0];
	return { reason: found.size ? '有好幾個同名的，請說是哪個專案' : '看板上沒有這個主控或 Agent' };
}

const agentProgress: VoiceTool = {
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
		const matches = (entry: Pick<Agent, 'id' | 'client'>) => entry.id === target.id && entry.client === target.client;
		const controller = target.controller ? everyController(board.value).find(matches) : undefined;
		const agent = target.controller ? undefined : board.value.agents.find(matches);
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

export const VOICE_TOOLS: readonly VoiceTool[] = [boardStatus, agentProgress];
