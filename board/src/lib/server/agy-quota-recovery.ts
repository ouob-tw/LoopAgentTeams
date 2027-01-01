import { createHash } from 'node:crypto';
import { readFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { agyFooterModel, agyInputFrame, agyQuotaDialog } from '../board/permissions.ts';
import type { Agent } from '../board/types.ts';
import { interruptAgent, relayToAgent } from './agent-control.ts';
import { agyTerminalInputSince, reserveAgyInput } from './agy-input.ts';
import { AGY_RETRY_MS, agyHasRecovered, agyRecoveryReset, limitingAgyWindows, readAgyRecoveryQuota, type AgyRecoveryWindow } from './agy-quota.ts';
import { findAgy } from './agy-resume.ts';
import type { Board } from './board.ts';
import { notEmptyNow } from './client-exit.ts';
import { runCommand } from './external.ts';
import { agyStatusInPane, readScreen } from './herdr.ts';
import { statusesSince } from './hcom.ts';
import { exceptionFields, log } from './log.ts';
import { withLock, writeJson } from './state-file.ts';
import { stillRuns, type ProcessRun } from './untracked-stop.ts';

const POLL_MS = 10_000;
const QUOTA_RECHECK_MS = 3 * 60_000;
const IDLE_MS = 60_000;
const SAFE_ID = /^[\w-]{1,128}$/;
const CHANGED = 'agy 的畫面或執行狀態已變更，沒有執行。';
const taipei = new Intl.DateTimeFormat('sv-SE', {
	timeZone: 'Asia/Taipei', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit'
});

type Incident = {
	phase: 'waiting' | 'esc' | 'idle' | 'manual' | 'continued';
	at: number;
	model: string | null;
	dialog: string | null;
	run: ProcessRun | null;
	pane?: string;
	limits?: AgyRecoveryWindow[];
	nextRead: number;
	baseline?: string;
	readyAt?: number;
};

function nextQuotaRead(now: number, limits: AgyRecoveryWindow[], readable: boolean): number {
	// Check individual resets as they fall due, including when two windows are depleted.
	const interval = readable ? QUOTA_RECHECK_MS : AGY_RETRY_MS;
	return Math.min(now + interval, ...limits.flatMap(({ resetsAt }) => resetsAt !== null && resetsAt > now ? [resetsAt] : []));
}

function digest(screen: string): string {
	// Quota and context counters in the last row may change without any conversation activity.
	return createHash('sha256').update(screen.trimEnd().split('\n').slice(0, -1).join('\n')).digest('hex');
}

function noticeTime(reset: number | null, resetText: string | undefined, now: number): string {
	if (reset !== null) return `預計恢復時間為 ${taipei.format(reset)}（台灣時間）。`;
	const local = /^(?:(today|tomorrow) at )?(\d{1,2}):(\d{2})\s*([AP]M)?$/i.exec(resetText ?? '');
	if (!local) return '目前查不到恢復時間。';
	const [, day, hours, minutes, period] = local;
	const hour = (period ? Number(hours) % 12 + (period.toUpperCase() === 'PM' ? 12 : 0) : Number(hours));
	if (hour > 23 || Number(minutes) > 59 || (period && (Number(hours) < 1 || Number(hours) > 12)))
		return '目前查不到恢復時間。';
	const [date] = taipei.format(now).split(' ');
	const at = Date.parse(`${date}T${String(hour).padStart(2, '0')}:${minutes}:00+08:00`);
	return `依視窗提示，預計 ${taipei.format(at + (day?.toLowerCase() === 'tomorrow' ? 86_400_000 : 0))} 恢復（台灣時間）。`;
}

/** One tick of the board's recovery loop. The read and input hooks are also usable with a stand-in. */
export function createAgyQuotaRecovery(board: Board, io = {
	screen: (pane: string) => readScreen(board.config, pane, 'detection'),
	usage: (command: string[]) => readAgyRecoveryQuota(command),
	find: (id: string) => findAgy(board, id, true),
	empty: async (pane: string) => !(await notEmptyNow(board, 'agy', pane)),
	status: (pane: string, id: string) => agyStatusInPane(board.config, pane, id),
	activity: (name: string, at: number) => statusesSince(board.config, name, at),
	interrupt: (id: string, check: (agent: Agent) => Promise<string | null>) => interruptAgent(board, id, check),
	send: (id: string, check: (agent: Agent) => Promise<string | null>) => relayToAgent(board, id, 'send', 'Continue', check),
	notice: async (agent: Agent, body: string) => {
		await runCommand(board.config.herdrCommand, ['notification', 'show', `agy：${agent.name}`, '--body', body, '--sound', 'request'],
			{ timeoutMs: board.config.herdrTimeoutMs });
	}
}) {
	const { config } = board;
	const dir = join(config.pausedDir, 'agy-quota');
	const read = (file: string): Incident | null => {
		try {
			return JSON.parse(readFileSync(file, 'utf8'));
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
			throw error;
		}
	};
	function save(file: string, before: Incident | null, after: Incident | null) {
		return withLock(dir, () => {
			if (JSON.stringify(before) !== JSON.stringify(read(file))) return false;
			if (after) writeJson(file, after);
			else if (before) unlinkSync(file);
			return true;
		});
	}

	function sameRun(incident: Incident, run: Awaited<ReturnType<typeof io.find>>, pane: string) {
		return 'pane' in run && run.pane === pane && run.pid === incident.run?.pid && run.ticks === incident.run?.ticks;
	}

	async function idle(agent: Agent, state: Incident, screen: string): Promise<boolean> {
		const id = agent.id!;
		const pane = agent.herdr.pane;
		const frame = agyInputFrame(screen);
		if (!frame || agyFooterModel(screen) !== state.model || agyQuotaDialog(screen) ||
			(state.baseline && digest(screen) !== state.baseline)) return false;
		// HCOM can already have delivered a message while still reporting the agent as listening.
		const preceding = screen.trimEnd().split('\n')[frame.first - 2]?.trim();
		if (preceding && /^[\u2801-\u28ff]\s+Running command(?:\.{3}|…)(?:\s|$)/.test(preceding)) return false;
		const status = await io.status(pane, id);
		if (status !== 'idle' && status !== 'done') return false;
		if (agent.hcomName && agent.hcom === 'linked') {
			const events = await io.activity(agent.hcomName, state.at);
			if (!events || events.some((event) => event.sessionId === id &&
				(event.status === 'active' || event.status === 'listening' && event.context !== 'start'))) return false;
		}
		return !agyTerminalInputSince(config, id, state.at) && await io.empty(pane);
	}

	async function act(agent: Agent, file: string, state: Incident, action: 'esc' | 'continued', before: string) {
		const id = agent.id;
		const pane = agent.herdr.pane;
		if (!id || !state.run || !sameRun(state, await io.find(id), pane)) return;
		const claim = reserveAgyInput(config, id, state.run, 'message', 'terminal');
		if ('refuse' in claim) return;
		try {
			const check = async (current: Agent) => {
				if (current.client !== 'agy' || current.herdr.pane !== pane || current.hcom !== agent.hcom ||
					current.hcomName !== agent.hcomName || !sameRun(state, await io.find(id), pane)) return CHANGED;
				if (action === 'continued' && !await idle(current, state, before)) return CHANGED;
				const fresh = await io.screen(pane);
				if ('reason' in fresh || !stillRuns(state.run!)) return CHANGED;
				if (action === 'esc') {
					const dialog = agyQuotaDialog(fresh.text);
					if (dialog?.kind !== 'known' || dialog.model !== state.model || dialog.resetText !== state.dialog) return CHANGED;
				} else if (agyQuotaDialog(fresh.text) || agyFooterModel(fresh.text) !== state.model || digest(fresh.text) !== state.baseline) {
					return CHANGED;
				}
				if (!save(file, state, { ...state, phase: action, at: config.now() })) return CHANGED;
				return action === 'continued' && !claim.sending() ? CHANGED : null;
			};
			if (action === 'esc') await io.interrupt(id, check);
			else await io.send(id, check);
		} finally { claim.release(); }
	}

	async function bind(agent: Agent, model: string, resetText: string): Promise<ProcessRun | null> {
		if (!agent.id) return null;
		const pane = agent.herdr.pane;
		const run = await io.find(agent.id);
		if (!('pane' in run) || run.pane !== pane) return null;
		const fresh = await io.screen(pane);
		const dialog = 'text' in fresh ? agyQuotaDialog(fresh.text) : null;
		return dialog?.kind === 'known' && dialog.model === model && dialog.resetText === resetText && stillRuns(run)
			? { pid: run.pid, ticks: run.ticks } : null;
	}

	async function inspect(agent: Agent, now: number, quota: () => ReturnType<typeof io.usage>) {
		const { id, herdr: { pane } } = agent;
		const key = id && SAFE_ID.test(id) ? id : `pane-${createHash('sha256').update(pane).digest('hex')}`;
		const file = join(dir, key + '.json');
		const state = read(file);
		const screen = await io.screen(pane);
		if ('reason' in screen) return;
		const dialog = agyQuotaDialog(screen.text);

		if (!dialog) {
			if (!state) return;
			if (state.phase !== 'esc' && state.phase !== 'idle') {
				save(file, state, null);
				return;
			}
			if (!id || !state.run || !stillRuns(state.run) || !await idle(agent, state, screen.text)) {
				save(file, state, null);
				return;
			}
			if (state.phase === 'esc') {
				save(file, state, { ...state, phase: 'idle', baseline: digest(screen.text), readyAt: now });
				return;
			}
			// On a LAT conversation the watcher can deliver unread HCOM during this minute.
			if (now >= (state.readyAt ?? state.at) + IDLE_MS) await act(agent, file, state, 'continued', screen.text);
			return;
		}

		if (state?.phase === 'esc') {
			if (save(file, state, { ...state, phase: 'manual' }))
				await io.notice(agent, '按 Esc 後額度視窗仍開著，請到終端機查看。');
			return;
		}
		if (state?.phase === 'manual') return;
		if (state?.phase === 'waiting') {
			if (dialog.kind !== 'known' || dialog.model !== state.model || dialog.resetText !== state.dialog ||
				(state.pane && state.pane !== pane) || (state.run && !stillRuns(state.run))) {
				save(file, state, { ...state, phase: 'manual' });
				return;
			}
			if (!state.run) {
				const run = await bind(agent, dialog.model, dialog.resetText);
				if (run) save(file, state, { ...state, run });
				// Refresh quota on schedule even while the holder lookup is unavailable.
				if (run) return;
			}
			// Earlier versions persisted only a reset. Establish a window baseline on the next read.
			if (!id || (state.limits && now < state.nextRead)) return;
			const fresh = (await quota())(dialog.model);
			const limits = state.limits ?? [];
			if (state.run && fresh && agyHasRecovered(limits, fresh)) {
				await act(agent, file, state, 'esc', screen.text);
			} else {
				const newlyLimited = fresh ? limitingAgyWindows(fresh) : [];
				const tracked = [...limits, ...newlyLimited.filter(({ window }) => !limits.some((limit) => limit.window === window))];
				const due = nextQuotaRead(now, newlyLimited.length ? newlyLimited : tracked, fresh !== null);
				save(file, state, { ...state, limits: tracked, nextRead: due });
			}
			return;
		}

		const model = dialog.kind === 'known' ? dialog.model : null;
		const fresh = model && config.agyCommand ? (await quota())(model) : null;
		const limits = fresh ? limitingAgyWindows(fresh) : [];
		const reset = agyRecoveryReset(limits);
		const resetText = dialog.kind === 'known' ? dialog.resetText : undefined;
		const holder = model && resetText ? await bind(agent, model, resetText) : null;
		const waiting: Incident = {
			phase: model && id && config.agyCommand ? 'waiting' : 'manual',
			at: now, model, dialog: resetText ?? null, run: holder, pane, limits, nextRead: nextQuotaRead(now, limits, !!fresh)
		};
		if (save(file, state, waiting))
			await io.notice(agent, 'agy 額度已用完。' + noticeTime(reset, resetText, now) +
				(waiting.phase === 'manual' ? '請到終端機查看。' : ''));
	}

	let running = false;
	return async () => {
		if (running || config.preview) return;
		running = true;
		try {
			const snapshot = await board.current();
			const { herdrError } = await board.sources();
			if (herdrError) return;
			const agents = snapshot.agents.filter((agent) => agent.inHerdr && agent.client === 'agy' && !agent.switch);
			const now = config.now();
			let usage: ReturnType<typeof io.usage> | undefined;
			const quota = () => usage ??= config.agyCommand ? io.usage(config.agyCommand) : Promise.resolve(() => null);
			for (const agent of agents) await inspect(agent, now, quota).catch((error) =>
				log('ERROR', 'board.agy-quota', 'recovery_failed', { agent_id: agent.id, ...exceptionFields(error) }));
		} finally { running = false; }
	};
}

export function watchAgyQuota(board: Board): () => void {
	if (board.config.preview) return () => {};
	const tick = createAgyQuotaRecovery(board);
	const run = () => void tick().catch((error) => log('ERROR', 'board.agy-quota', 'poll_failed', exceptionFields(error)));
	const timer = setInterval(run, POLL_MS);
	timer.unref();
	return () => clearInterval(timer);
}
