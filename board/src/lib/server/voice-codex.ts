// One Codex app server for one voice call: starts it, opens the realtime voice session, relays the
// page's connection offer and tells the call what happens (voice-call.ts). The audio never passes
// here: the page talks to OpenAI itself, and no credential goes to it.
//
// The backend must reach nothing but the board's tools. Of Codex 0.180's own tools the settings
// leave `exec` (JavaScript with no file system, network or process, through which it calls the
// board's tools), `wait`, a clock, MCP lists without a server, a question to the user (refused here)
// and `apply_patch`, which has no environment to act on (`environments: []`). See README, 語音助理.
import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { usageLimit } from './codex-turn.ts';
import { ownEnv } from './hcom.ts';
import { log } from './log.ts';
import type { VoiceTool } from './voice-tools.ts';
import { VOICE_FAILED_TEXT } from '../board/voice-call.ts';

/** How long Codex may take over one request of ours. */
const REQUEST_MS = 20_000;
/** How long it gets to hang up by itself before it is killed. */
const STOP_MS = 500;
/** The most the backend's conversation may come to, however long the call and however many pages it
 *  was given (voice-page.ts): Codex empties it there, amid a turn too. It begins at about 8,000. The
 *  call empties it earlier, while nobody talks (voice-call.ts), as amid a turn the backend may first
 *  ask whom the user means before it reads the page again. */
export const CONTEXT_TOKENS = 90_000;

export interface VoiceCodexEvents {
	/** Part of what one side says, then the whole of it once it is finished. */
	delta(role: 'user' | 'assistant', text: string): void;
	said(role: 'user' | 'assistant', text: string): void;
	/** The voice handed something to the backend: the item's ID and the user's words. */
	handoff(item: string, texts: string[]): void;
	turnStarted(turnId: string): void;
	/** A backend turn ended with this last message, or failed for `reason`. */
	turnEnded(turnId: string, reply: string, reason: string | null): void;
	tool(turnId: string, name: string, args: Record<string, unknown>): Promise<{ ok: boolean; [key: string]: unknown }>;
	/** What the backend's conversation comes to, in tokens. */
	used(tokens: number): void;
	/** Codex emptied that conversation. */
	emptied(): void;
	/** The session or Codex itself is gone, with what the user is told. */
	lost(reason: string): void;
}

export interface VoiceCodexOptions {
	command: string[];
	model: string;
	offer: string;
	tools: readonly VoiceTool[];
	/** What the voice is told, and what the backend is told. */
	prompt: string;
	instructions: string;
	/** The conversation so far, when connecting again. */
	history: { role: 'user' | 'assistant'; text: string }[];
	events: VoiceCodexEvents;
}

interface CodexError {
	message?: string;
	codexErrorInfo?: unknown;
}

/** What the user is told of an error of Codex; one not known is only 語音連線失敗. */
export function voiceReason(error: CodexError | null | undefined, unknown: string = VOICE_FAILED_TEXT): string {
	if (usageLimit(error ?? null)) return 'Codex 額度已用完';
	if (error?.codexErrorInfo === 'unauthorized') return 'Codex 登入已失效，請重新登入';
	return unknown;
}

export interface VoiceCodex {
	/** The voice's side of the connection, once it is open. Rejects with what the user is told. */
	answer: Promise<string>;
	/** Give the backend a sentence the voice did not hand on; its turn's ID. */
	turn(text: string): Promise<string>;
	/** Put this into the backend's conversation as the result of a call it made of `tool`: something
	 *  it reads, which nobody said. It starts no turn. */
	give(tool: string, output: string): Promise<void>;
	/** Let the voice know this. It says nothing to it. */
	tell(text: string): Promise<void>;
	/** Empty the backend's conversation; only between turns. */
	empty(): Promise<void>;
	interrupt(turnId: string): void;
	/** Have the voice say this. Nothing comes back when it does not. */
	say(text: string): Promise<void>;
	/** End it; `now` for a board that is stopping. Resolves once its processes are gone. */
	stop(now?: boolean): Promise<void>;
}

/** An error for the log: only its code, a plain word. Codex's sentences may repeat what was said. */
const codeOf = (code: unknown) => {
	const word = code && typeof code === 'object' ? Object.keys(code)[0] : code;
	return typeof word === 'number' || (typeof word === 'string' && /^\w{1,60}$/.test(word)) ? word : undefined;
};

export function startVoiceCodex(options: VoiceCodexOptions): VoiceCodex {
	const { events } = options;
	// Its own empty folder: no project's instructions are found from it.
	const folder = mkdtempSync(join(tmpdir(), 'lat-voice-'));
	const [command, ...args] = options.command;
	let child: ChildProcess | null = null;
	let over = false;
	/** Being hung up on purpose: only the answers to our own requests still count. */
	let stopping = false;
	let threadId = '';
	let lastId = 0;
	const waiting = new Map<number, { resolve(result: any): void; reject(error: Error): void }>();
	let opened: (sdp: string) => void;
	let refused: (error: Error) => void;
	const answer = new Promise<string>((resolve, reject) => {
		opened = resolve;
		refused = reject;
	});
	answer.catch(() => undefined);
	let gone: () => void;
	const exited = new Promise<void>((resolve) => (gone = resolve));

	const kill = () => {
		if (!child?.pid) return;
		try {
			process.kill(-child.pid, 'SIGKILL');
		} catch {
			// Already gone.
		}
	};
	const cleaned = () => {
		rmSync(folder, { recursive: true, force: true });
		gone();
	};
	/** The end nobody asked for. */
	const lost = (reason: string, cause: string, error?: CodexError | null) => {
		if (over || stopping) return;
		over = true;
		log('WARNING', 'board.voice', 'voice_call_lost', { cause, reason, code: codeOf(error?.codexErrorInfo) });
		kill();
		refused(new Error(reason));
		for (const request of waiting.values()) request.reject(new Error(reason));
		waiting.clear();
		events.lost(reason);
	};
	const write = (message: object) => child?.stdin?.write(JSON.stringify(message) + '\n');
	const request = (method: string, params: object) =>
		new Promise<any>((resolve, reject) => {
			if (over) return reject(new Error(VOICE_FAILED_TEXT));
			const id = ++lastId;
			const timer = setTimeout(() => {
				waiting.delete(id);
				reject(new Error('Codex 沒有回應'));
			}, REQUEST_MS);
			const settle = <T>(then: (value: T) => void) => (value: T) => {
				clearTimeout(timer);
				then(value);
			};
			waiting.set(id, { resolve: settle(resolve), reject: settle(reject) });
			write({ id, method, params });
		});

	/** Codex empties the conversation in a turn of its own, which is nobody's sentence: its ID, or '' until it starts. */
	let emptying: string | null = null;
	/** The last message of each running turn. */
	const replies = new Map<string, string>();
	async function serve(message: { id: number; method: string; params?: any }) {
		if (message.method !== 'item/tool/call') return void write({ id: message.id, error: { code: -32601, message: 'not supported' } });
		const { turnId, tool, arguments: given } = message.params;
		const result = await events
			.tool(turnId, tool, given && typeof given === 'object' ? given : {})
			.catch(() => ({ ok: false, reason: '看板出錯' }));
		if (!over) write({ id: message.id, result: { success: result.ok, contentItems: [{ type: 'inputText', text: JSON.stringify(result) }] } });
	}
	function read(line: string) {
		const message = JSON.parse(line);
		if (message.method === undefined) {
			const asked = waiting.get(message.id);
			waiting.delete(message.id);
			if (!asked) return;
			if (message.error) {
				log('WARNING', 'board.voice', 'voice_request_failed', { code: codeOf(message.error.code) });
				asked.reject(new Error(voiceReason(message.error)));
			} else asked.resolve(message.result ?? {});
			return;
		}
		if (stopping) return;
		if (message.id !== undefined) return void serve(message);
		const params = message.params ?? {};
		if (threadId && params.threadId && params.threadId !== threadId) return;
		switch (message.method) {
			case 'thread/realtime/sdp':
				return opened(params.sdp);
			case 'thread/realtime/transcript/delta':
				return events.delta(params.role, params.delta ?? '');
			case 'thread/realtime/transcript/done':
				return events.said(params.role, params.text ?? '');
			case 'thread/realtime/itemAdded': {
				const item = params.item;
				if (item?.type !== 'handoff_request') return;
				const spoken = (item.active_transcript ?? []).filter((entry: { role: string }) => entry.role === 'user').map((entry: { text: string }) => entry.text);
				return events.handoff(item.item_id ?? item.handoff_id, spoken.length ? spoken : [item.input_transcript ?? '']);
			}
			case 'turn/started':
				if (emptying === '') return void (emptying = params.turn.id);
				return events.turnStarted(params.turn.id);
			case 'thread/tokenUsage/updated':
				return events.used(params.tokenUsage?.last?.totalTokens ?? 0);
			case 'item/completed':
				if (params.item?.type === 'contextCompaction') return params.turnId === emptying ? undefined : events.emptied();
				if (params.item?.type === 'agentMessage') replies.set(params.turnId, params.item.text ?? '');
				return;
			case 'turn/completed': {
				const { id, status, error, items } = params.turn;
				if (id === emptying) {
					emptying = null;
					return events.emptied();
				}
				const reply = items?.findLast((item: { type: string }) => item.type === 'agentMessage')?.text ?? replies.get(id) ?? '';
				replies.delete(id);
				if (status === 'failed') log('WARNING', 'board.voice', 'voice_turn_failed', { code: codeOf(error?.codexErrorInfo) });
				return events.turnEnded(id, reply.trim(), status === 'completed' ? null : status === 'interrupted' ? '查看中斷' : voiceReason(error, '助理後端出錯，無法查看看板'));
			}
			case 'thread/realtime/error':
				return lost(voiceReason({ message: params.message }), 'realtime_error', { message: params.message });
			case 'thread/realtime/closed':
				return lost('語音連線中斷', 'realtime_closed', { codexErrorInfo: params.reason });
		}
	}

	async function open() {
		await request('initialize', { clientInfo: { name: 'lat-board-voice', title: 'LAT 看板語音助理', version: '1' }, capabilities: { experimentalApi: true } });
		write({ method: 'initialized' });
		// Each MCP server Codex is set up with would start, and hand the backend its tools. A list that
		// cannot be read ends the call: none may be left on unseen.
		const { config } = await request('config/read', { cwd: folder });
		const started = await request('thread/start', {
			ephemeral: true,
			cwd: folder,
			environments: [],
			sandbox: 'read-only',
			approvalPolicy: 'never',
			modelProvider: 'openai',
			model: options.model,
			// With a token budget the conversation is emptied at once; without, it is summed up first, which took 20 s (2026-12-30).
			config: { 'features.token_budget': { enabled: true, guidance_message: '' }, model_auto_compact_token_limit: CONTEXT_TOKENS, ...Object.fromEntries(Object.keys(config?.mcp_servers ?? {}).map((name) => [`mcp_servers.${name}.enabled`, false])) },
			baseInstructions: 'You are the backend of a voice assistant. You act only through the board tools given to you.',
			developerInstructions: options.instructions,
			dynamicTools: options.tools.map(({ name, description, inputSchema }) => ({ type: 'function', name, description, inputSchema }))
		});
		threadId = started.thread.id;
		await request('thread/realtime/start', {
			threadId,
			version: 'v3',
			outputModality: 'audio',
			clientManagedHandoffs: false,
			includeStartupContext: false,
			prompt: options.prompt,
			...(options.history.length ? { initialItems: options.history } : {}),
			transport: { type: 'webrtc', sdp: options.offer }
		});
	}

	try {
		child = spawn(command, args, { cwd: folder, env: ownEnv(), detached: true, stdio: ['pipe', 'pipe', 'ignore'] });
	} catch (error) {
		// Told after the caller has what this returns.
		queueMicrotask(() => {
			lost(VOICE_FAILED_TEXT, 'spawn', error as Error);
			cleaned();
		});
	}
	if (child) {
		child.on('error', (error) => {
			lost((error as NodeJS.ErrnoException).code === 'ENOENT' ? '找不到 Codex，無法開始通話' : VOICE_FAILED_TEXT, 'spawn', error);
			// One that never started closes nothing.
			if (!child!.pid) cleaned();
		});
		child.on('close', (code, signal) => {
			lost(VOICE_FAILED_TEXT, `exit ${code ?? signal}`);
			// What it started may outlive it.
			kill();
			cleaned();
		});
		child.stdin!.on('error', () => {
			// The exit says why.
		});
		createInterface({ input: child.stdout! }).on('line', (line) => {
			if (over) return;
			try {
				read(line);
			} catch {
				// Not logged with its text: a line may hold what was said.
				lost(VOICE_FAILED_TEXT, 'unreadable_line');
			}
		});
		open().catch((error: Error) => lost(error.message, 'start'));
	}

	return {
		answer,
		turn: async (text) => (await request('turn/start', { threadId, input: [{ type: 'text', text, text_elements: [] }] })).turn.id,
		give: async (tool, output) => {
			const call = { call_id: `call_${randomUUID().replaceAll('-', '')}` };
			await request('thread/inject_items', { threadId, items: [{ type: 'function_call', name: tool, arguments: '{}', ...call }, { type: 'function_call_output', output, ...call }] });
		},
		empty: async () => {
			emptying = '';
			await request('thread/compact/start', { threadId }).catch((error) => {
				emptying = null;
				throw error;
			});
		},
		interrupt: (turnId) => void request('turn/interrupt', { threadId, turnId }).catch(() => undefined),
		tell: async (text) => void (await request('thread/realtime/appendText', { threadId, text, role: 'developer' })),
		say: async (text) => void (await request('thread/realtime/appendSpeech', { threadId, text })),
		async stop(now = false) {
			if (!over && !now && threadId) {
				// Hung up properly first, within its time.
				const bye = request('thread/realtime/stop', { threadId }).catch(() => undefined);
				stopping = true;
				await Promise.race([bye, new Promise((resolve) => setTimeout(resolve, STOP_MS))]);
			}
			stopping = over = true;
			refused(new Error(VOICE_FAILED_TEXT));
			for (const entry of waiting.values()) entry.reject(new Error(VOICE_FAILED_TEXT));
			waiting.clear();
			kill();
			if (!now) await exited;
			else rmSync(folder, { recursive: true, force: true });
		}
	};
}
