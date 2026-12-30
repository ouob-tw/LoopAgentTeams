// Restarting an agent whose process has no hcom hooks, the one way to link it (`process-hooks.ts`):
// `hcom stop`, `/exit` typed in its input box, a wait for its pane to be back at its shell, then
// `hcom r <session>` in that same pane (`HOLD_TERMINAL`). Session, HCOM name and tab stay. Everything
// that can refuse does so before `/exit`, its status looked at again just before, and no new process
// starts unless the old one is seen gone, so there are never two. The permission mode is given
// explicitly, because `hcom r` repeats whatever arguments hcom holds after the stop, which is when
// they are read. A Claude session comes back in bypass permissions, whatever mode it was in (the
// user chose that, #740: Herdr's own restore leaves it out), and its screen is read afterwards to
// see that it did. A Codex session keeps its mode; one changed with `/permissions` since its last
// turn cannot be seen. Only by the user's press, one agent at a time, queued like a send.
import { CLAUDE_MODE_LABEL, codexMode, permissionFixedBy, readClaudeScreen } from '../board/permissions.ts';
import { markUnderWay } from './peer-records.ts';
import { AGENT_OWN_PANE_RELINK_REASON, type AgentAction } from '../board/agent-actions.ts';
import type { Agent } from '../board/types.ts';
import { attempt, endedPauseReason, pauseLink } from './agent-control.ts';
import { modelArgs as choiceArgs, type AgySwitchRun, type ModelChoice, type SwitchState } from '../board/models.ts';
import { stillRuns } from './untracked-stop.ts';
import { withLock } from './state-file.ts';
import { AGY_SKIP_UNGUARDED_REASON } from '../board/permissions.ts';
import { agyGuarded } from './agy-guard.ts';
import { agyPaneSettingsMatch } from './agy-models.ts';
import { agyOperation, recordAgyExit } from './agy-plan.ts';
import { agyAtInput, agyBeforeRestartExit, agyGone, agyHeld, agyRestartRefusal, agyWorkingFolder, checkAgyReplay, chosenAgyPlan, prepareAgyResume, reconcileAgyOperation } from './agy-resume.ts';
import { agyInputPending, reserveAgyInput, settleAgyInput } from './agy-input.ts';
import type { Board } from './board.ts';
import { EXIT_WAIT_MS, ONE_AGENT_NAME, POLL_MS, whyBusy, whyClaudeNotAtInput, whyNotEmpty } from './client-exit.ts';
import { isOwnPane } from './config.ts';
import { eventWaitRead, eventRecordNow } from './event-wait.ts';
import { readLaunchArgs, readTranscript } from './helper.ts';
import { hasHoldTerminal, listAgents, prepareNativeResume, resumeAgent, stopAgent, storedLaunchArgs } from './hcom.ts';
import { agentCommand, listHerdrAgents, paneProcess, readScreen, type PaneProcess } from './herdr.ts';
import { agyPauseForInput, clearOrdinaryPause, clearPause, isConnected, linkedAgain, pausing, readPauses, writePause } from './paused.ts';
import { bypassArgs, codexKeepArgs } from './permission.ts';
import { isClient, isIdleShell, judgeHooks, relinkable, relinking } from './process-hooks.ts';
import { promptPane, queued } from './send.ts';
import { check, resumeStoppedAgy } from './wake.ts';
import { AGY_OUTSIDE_HOME_REASON, insideHome } from './trust-gate.ts';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The arguments that give the mode the restart starts in, given the arguments hcom holds after the
 *  stop; or why a restart with those would not start in it. */
type KeepMode = (stored: string[]) => string[] | { refuse: string };

/** What brings a Claude session back in bypass permissions. Refuses while background subagents run,
 *  or while its screen cannot be read or has a dialog open, which `/exit` could answer. */
async function claudeBypass(board: Board, agent: Agent, read: { path: string }, info: PaneProcess): Promise<KeepMode | { refuse: string }> {
	const why = await whyClaudeNotAtInput(board, agent.herdr.pane, read.path, () => info.foreground.find((running) => isClient(running.argv, 'claude'))!.pid, '重新啟動');
	if (why) return { refuse: why };
	return bypassArgs;
}

/** What keeps a Codex session's mode: its latest turn's, given explicitly, and the profile its
 *  process runs with. A stored option that beats that explicit mode cannot be left out of `hcom r`. */
function codexKeep(board: Board, permission: unknown, info: PaneProcess): KeepMode | { refuse: string } {
	const known = permission && typeof permission === 'object' && 'approval' in permission ? (permission as Parameters<typeof codexMode>[0]) : null;
	const mode = known && codexMode(known);
	if (!mode) return { refuse: '讀不出它現在的權限模式（要它先做完一回合，而且是看板認得的三種之一），沒有重新啟動，以免權限被放寬。' };
	const argv = info.foreground.find((running) => isClient(running.argv, 'codex'))?.argv ?? [];
	const at = argv.findIndex((arg) => arg === '--profile' || arg === '-p');
	const profile = at >= 0 && argv[at + 1] ? ['--profile', argv[at + 1]] : [];
	return (stored) => {
		const fixedBy = mode === 'full-access' ? null : permissionFixedBy(stored);
		return fixedBy ? { refuse: `hcom 記著它舊的啟動參數 ${fixedBy}，重新啟動會蓋過它現在的權限模式，沒有重新啟動。` } : [...profile, ...codexKeepArgs(known, stored, board.config.hcomDir)];
	};
}

/** Why it may not be restarted now, or what the restart needs. */
async function prepare(board: Board, agent: Agent & { id: string }): Promise<{ refuse: string } | { keep: KeepMode; name: string | null; listed: boolean }> {
	const { config } = board;
	const pane = agent.herdr.pane;
	if (isOwnPane(config, pane)) return { refuse: AGENT_OWN_PANE_RELINK_REASON };
	if (!relinkable(agent.client)) return { refuse: `看板不會重新啟動 ${agent.client || '這個 client'}。` };
	const info = await paneProcess(config, pane);
	if ('reason' in info) return { refuse: `${info.reason}，沒有重新啟動。` };
	const hooks = judgeHooks(info, agent.client);
	if (hooks === 'hcom') return { refuse: '它已經經 hcom 啟動，不用重新啟動；要接回請用「恢復通訊」。' };
	if (hooks === 'unknown') return { refuse: '看不出它的程序有沒有經 hcom 啟動，沒有重新啟動。' };
	if (info.shellPid === null || info.groupId === info.shellPid) return { refuse: '它的窗格裡沒有 shell 可以留著，程序結束後窗格會一起關掉，沒有重新啟動。' };
	const busy = await whyBusy(board, agent.id, pane);
	if (busy) return { refuse: `${busy}，沒有重新啟動；等它停下再按。` };
	const list = await listAgents(config);
	if (!list.ok) return { refuse: `讀不到 hcom 的 Agent 清單，沒有重新啟動：${list.reason}` };
	const entry = list.agents.find((candidate) => candidate.sessionId === agent.id);
	const name = readPauses(config.pausedDir).get(agent.id)?.hcom_name ?? entry?.name ?? null;
	if (name !== null && !ONE_AGENT_NAME.test(name)) return { refuse: `HCOM 名稱 ${name} 會被 hcom 當成多個 Agent，沒有重新啟動。` };
	if (name !== null && list.agents.some((other) => other.name === name && other.sessionId !== agent.id && isConnected(other))) {
		return { refuse: `@${name} 這個名稱已經被另一個 session 用著，沒有重新啟動。` };
	}
	if (!(await hasHoldTerminal(config))) return { refuse: '這台的 hcom 沒有 herdr-reuse 這組開窗設定，重新啟動會離開原本的分頁，沒有重新啟動；設定方式見看板的 README。' };
	const read = await readTranscript(config, agent.client, agent.id);
	if (!read.ok) return { refuse: read.missing ? '它還沒有對話紀錄，重新啟動也接不回這段對話，沒有重新啟動。' : `讀不到它的對話紀錄，沒有重新啟動：${read.reason}` };
	const keep = agent.client === 'claude' ? await claudeBypass(board, agent, read, info) : codexKeep(board, read.page.usage?.permission, info);
	if ('refuse' in keep) return keep;
	// What hcom could repeat: its last stop's arguments, and a listed one's own, which a stop would
	// record. What would be refused is refused untouched; read again after the stop all the same.
	const stored = await storedLaunchArgs(config, agent.id);
	const own = entry ? await readLaunchArgs(config, agent.id) : { ok: true as const, args: [] };
	if (stored === null || !own.ok) return { refuse: '讀不到 hcom 記著的啟動參數，不確定重新啟動後權限會不會變，沒有重新啟動。' };
	const kept = keep([...stored, ...own.args]);
	if ('refuse' in kept) return { refuse: `${kept.refuse}它的程序沒有動。` };
	const draft = await whyNotEmpty(board, agent.client, pane);
	if (draft) return { refuse: `${draft}，沒有重新啟動。它的程序和連線都沒有動；清空輸入框再按。` };
	return { keep, name, listed: entry !== undefined };
}

/** True once the client is gone from its pane's foreground and a shell waits there, the pane's own
 *  or one nested in it (hcom's launcher leaves a `bash -l`), which `herdr pane run` types into all
 *  the same; otherwise why not. */
async function waitForExit(board: Board, pane: string, client: string): Promise<true | string> {
	const until = Date.now() + EXIT_WAIT_MS;
	let why = '';
	for (;;) {
		const info = await paneProcess(board.config, pane);
		if ('reason' in info) why = info.reason;
		else if (info.foreground.some((running) => isClient(running.argv, client))) why = '它的程序還在';
		else if (info.foreground.length && info.foreground.every((running) => isIdleShell(running.argv))) return true;
		else why = `它已經結束，但窗格前景是 ${info.foreground.map((running) => running.argv[0]).join('、') || '不明的程序'}，不是等著輸入的 shell`;
		if (Date.now() >= until) return why;
		await sleep(POLL_MS);
	}
}

/** Its name once hcom has the session on its link and Herdr runs it in this pane; otherwise why not. */
async function waitForLink(board: Board, sessionId: string, pane: string): Promise<{ name: string } | { why: string }> {
	const { config } = board;
	const seconds = Math.round(config.unpauseWaitMs / 1000);
	const until = Date.now() + config.unpauseWaitMs;
	let why = '';
	for (;;) {
		const [hcom, herdr] = await Promise.all([listAgents(config), listHerdrAgents(config)]);
		const linked = hcom.ok ? linkedAgain(hcom.agents, sessionId) : undefined;
		const running = herdr.ok ? herdr.agents.find((agent) => agent.sessionId === sessionId) : undefined;
		if (linked && running?.pane === pane) return { name: linked.name };
		if (linked && running) why = `它跑到另一個窗格（${running.pane}），不在原本的窗格`;
		else if (!hcom.ok) why = `讀不到 hcom 的清單，無法確認是否接回：${hcom.reason}`;
		else why = `${seconds} 秒內它沒有連上 HCOM`;
		if (Date.now() >= until) return { why };
		await sleep(POLL_MS);
	}
}

/** Null once its screen shows bypass permissions within the wait for a resume; otherwise why not,
 *  from its last read. */
async function whyNotBypass(board: Board, pane: string): Promise<string | null> {
	const until = Date.now() + board.config.unpauseWaitMs;
	for (;;) {
		const screen = await readScreen(board.config, pane, 'detection');
		const shown = 'reason' in screen ? { mode: null, reason: screen.reason } : readClaudeScreen(screen.text);
		if (shown.mode === 'bypassPermissions') return null;
		// The old process's footer may still be in view: another mode is the answer only at the end.
		if (Date.now() >= until) {
			return shown.mode !== null
				? `畫面上是 ${CLAUDE_MODE_LABEL[shown.mode]}，不是 bypass permissions（可能是設定檔關掉了 bypass permissions）`
				: `讀不出它畫面上的權限模式：${shown.reason.replace(/，沒有按鍵$/, '')}`;
		}
		await sleep(POLL_MS);
	}
}

/** An argument as typed into a shell. */
const quoted = (arg: string) => (/^[\w@%+=:,./-]+$/.test(arg) ? arg : `'${arg.replaceAll("'", `'\\''`)}'`);

/** agy has its own hooks and its permission limits must survive an exit and resume. */
export type AgySwitchRestart = {
	id: string;
	choice: ModelChoice;
	models: readonly string[];
	run?: AgySwitchRun;
	reserve(run: AgySwitchRun): void;
	stage(state: SwitchState): void;
};

export async function relinkAgy(board: Board, agent: Pick<Agent, 'hcom' | 'hcomName'>, sessionId: string, switching?: AgySwitchRestart): Promise<{ route: AgentAction['route']; reason: string | null; pane?: string; text?: string; alreadySet?: true }> {
	const { config } = board;
	const refuse = (reason: string) => ({ route: null, reason } as const);
	const otherBoard = () => board.peerBusy(sessionId, agent.hcomName, true);
	const opening = await reconcileAgyOperation(board, sessionId, undefined, switching?.id);
	const blocked = otherBoard() ?? opening?.refuse ?? (await agyHeld(board, sessionId, switching?.id));
	if (blocked) return refuse(blocked);
	if (await eventWaitRead(board, sessionId)) return refuse('這段對話正在等待事件，沒有重新啟動。');
	const recorded = switching?.run;
	if (recorded) {
		if (!stillRuns(recorded) && !(await agyGone(board, sessionId, recorded))) return { route: 'hcom', reason: await resumeAfterAgyExit(board, sessionId, recorded, switching) };
		if (agyInputPending(config, sessionId, recorded, 'exit')) return refuse('停止結果不明，請先到 Herdr 查看原本的 agy。');
	}
	const listedAt = Date.now();
	const old = await agyAtInput(board, sessionId);
	if ('refuse' in old) return refuse(`${old.refuse}，沒有重新啟動。`);
	if (recorded && (old.pid !== recorded.pid || old.ticks !== recorded.ticks || (old.name !== null && old.name !== recorded.name)))
		return refuse('原本的 agy 程序或通訊名稱已變更，請到 Herdr 查看。');
	if (!switching && old.name !== null) return refuse('它已連上 HCOM。暫停通訊後才能重新啟動並接回。');
	if (switching && !recorded && (!old.name || old.name !== agent.hcomName || isOwnPane(config, old.pane)))
		return refuse('無法確認原本的 agy 連線或窗格，沒有切換。');
	let pause = await agyPauseForInput(config, sessionId, old);
	if (config.preview && agent.hcom === 'paused' && !pause)
		return refuse('無法確認暫停紀錄，沒有重新啟動。請重新整理後再試。');
	if (!config.preview && pause?.agy_process && !settleAgyInput(config, sessionId, pause.agy_process, 'pause', pause.hcom_name, listedAt))
		return refuse('暫停通訊仍在進行或結果不明。請先查看它的通訊狀態。');
	const reconnecting = () => pause && agyInputPending(config, sessionId, old, 'unpause', String(Date.parse(pause.paused_at)));
	const reconnectUnknown = '恢復通訊仍在進行或結果不明。請先到 Herdr 查看。';
	if (reconnecting()) return refuse(reconnectUnknown);
	const folder = agyWorkingFolder(old);
	if (!folder) return refuse('讀不到 agy 的工作資料夾，沒有重新啟動。');
	if (!insideHome(folder, config.trustFiles.home)) return refuse(AGY_OUTSIDE_HOME_REASON);
	const previous = await check(board, sessionId, 'agy', pause?.hcom_name ?? agent.hcomName, false, undefined, switching?.id).catch((error: Error) => ({ refuse: `讀不到前一次接回紀錄：${error.message}` }));
	if ('refuse' in previous) return refuse('abandon' in previous && previous.abandon ? '前一次接回的結果不明，請先到 Herdr 查看。' : previous.refuse);
	if (previous.agent && !switching) return refuse('HCOM 仍有這段對話的連線或啟動紀錄，請先到 Herdr 查看。');
	const transcript = await readTranscript(config, 'agy', sessionId);
	if (!transcript.ok) return refuse(transcript.missing ? '它還沒有可接回的對話紀錄，沒有重新啟動。' : `讀不到對話紀錄，沒有重新啟動：${transcript.reason}`);
	const before = await prepareAgyResume(board, sessionId, old);
	if ('refuse' in before) return refuse(before.refuse);
	if (recorded && (recorded.mode !== before.mode || recorded.skip !== before.skip || recorded.sandbox !== before.sandbox || recorded.settings !== before.settings))
		return refuse('這段對話的權限已變更，請到終端機確認後再繼續。');
	const planned = chosenAgyPlan(before, switching?.choice);
	if (planned.skip && !agyGuarded(config.agyHooksFile)) return refuse(`${AGY_SKIP_UNGUARDED_REASON}。`);
	const args = recorded?.modelArgs ?? before.args.filter((arg) => /^--(?:model|effort)=/.test(arg));
	const extraArgs = switching ? [...args, ...choiceArgs('agy', switching.choice)] : args;
	// Approvals still to be turned off always need the restart, whatever model the screen shows.
	if (switching && !recorded && planned.skip === before.skip) {
		if (switching.choice.permission) return { route: null, reason: null, alreadySet: true };
		const effective = await checkAgyReplay(config, before, [...before.args, ...extraArgs], switching.choice);
		if (!('refuse' in effective)) {
			const ready = await agyAtInput(board, sessionId, { expected: old, requireListening: true });
			if (!('refuse' in ready)) {
				// A redraw can hide part of the footer for one read.
				for (let read = 0; read < 2; read++) {
					const shown = await readScreen(config, ready.pane, 'detection');
					if (!stillRuns(ready)) break;
					if ('text' in shown && agyPaneSettingsMatch(config, shown.text, effective, switching.models))
						return { route: null, reason: null, alreadySet: true };
				}
			}
		}
	}
	let announced: ReturnType<typeof markUnderWay>;
	try {
		announced = withLock(config.pausedDir, () => {
			const blocked = agyOperation(config, sessionId, { switchId: switching?.id });
			if (blocked) throw new Error(blocked.refuse);
			if (switching && !recorded) switching.reserve({
				pid: old.pid, ticks: old.ticks, pane: old.pane, workspace: old.workspace, folder,
				name: old.name ?? agent.hcomName ?? '', modelArgs: before.args.filter((arg) => /^--(?:model|effort)=/.test(arg)), mode: before.mode, skip: before.skip, sandbox: before.sandbox, settings: before.settings
			});
			return markUnderWay(config, sessionId, 'restart', true);
		});
	} catch (error) {
		return refuse(`沒有重新啟動：${(error as Error).message}`);
	}
	let claim: ReturnType<typeof reserveAgyInput> | undefined;
	let keepClaim = false;
	relinking.add(sessionId);
	try {
		if (switching && old.name) {
			if (agyInputPending(config, sessionId, old, 'pause', old.name))
				return refuse('暫停通訊結果不明，請先到 Herdr 查看。');
			const stopped = await pauseLink(board, sessionId, {
				id: sessionId, client: 'agy', hcom: 'linked', hcomName: old.name, noHooks: false, herdr: { pane: old.pane }
			}, {
				markId: announced.id,
				switchId: switching.id,
				beforeSend(run) {
					if (run.pid !== old.pid || run.ticks !== old.ticks) return '它的程序已變更，沒有切換。';
					const reason = agyRestartRefusal(config, before, run, folder);
					if (!reason) switching.stage('agy-disconnecting');
					return reason;
				}
			});
			if (stopped.reason) return refuse(stopped.reason);
			switching.stage('agy-disconnected');
			pause = await agyPauseForInput(config, sessionId, old);
		}
		const ready = await agyAtInput(board, sessionId, { expected: { ...old, name: null } });
		if ('refuse' in ready) return refuse(`${ready.refuse}，沒有重新啟動。`);
		if (ready.pid !== old.pid || ready.ticks !== old.ticks || ready.name !== null) return refuse('它的程序或通訊狀態已變更，請查看後再試。');
		const peer = otherBoard();
		if (peer) return refuse(peer);
		if (eventRecordNow(board, sessionId)) return refuse('這段對話正在等待事件，沒有重新啟動。');
		const input = reserveAgyInput(config, sessionId, ready, 'exit');
		if ('refuse' in input) return refuse(input.refuse);
		claim = input;
		if (reconnecting()) return refuse(reconnectUnknown);
		const { pane, workspace } = ready;
		let sendingExit = false;
		const exit = await promptPane(board, sessionId, 'agy', pane, '/exit', async () => {
			const preflight = await agyBeforeRestartExit(board, sessionId, ready, extraArgs, switching?.choice);
			if (preflight) return preflight;
			const current = await agyAtInput(board, sessionId, { expected: ready, beforeExit: true });
			if ('refuse' in current) return current.refuse;
			const refused = agyRestartRefusal(config, before, current, folder);
			if (refused) return refused;
			if (eventRecordNow(board, sessionId)) return '這段對話正在等待事件。';
			const peer = otherBoard();
			if (peer) return peer;
			try {
				recordAgyExit(config, sessionId, pause?.hcom_name ?? agent.hcomName ?? '', folder, { pid: current.pid, ticks: current.ticks });
				switching?.stage('stop-unknown');
			} catch {
				return '看板寫不進接回紀錄，請檢查紀錄目錄再試。';
			}
			sendingExit = input.sending();
			return sendingExit ? null : '看板寫不進操作紀錄。';
		}, { switching: switching && { id: switching.id, markId: announced.id } });
		const byHerdr = (reason: string) => ({ route: 'herdr' as const, reason, pane, text: '/exit' });
		if (!exit.ok && !exit.timedOut && exit.code !== null && (!switching || !sendingExit || exit.code === 'agent_blocked')) {
			switching?.stage('stop-failed');
			return byHerdr(`沒有送出關閉指令：${exit.reason}`);
		}
		keepClaim = true;
		const gone = await agyGone(board, sessionId, ready);
		if (gone) {
			claim.unknown();
			return byHerdr(`關閉結果不明，沒有啟動新的 agy。${gone}`);
		}
		keepClaim = false;
		try {
			recordAgyExit(config, sessionId, pause?.hcom_name ?? agent.hcomName ?? '', folder);
		} catch {
			return byHerdr(`原本的 agy 已結束，對話仍在。看板寫不進接回紀錄，請在原資料夾的終端機執行 command agy --conversation ${sessionId}，並使用原本的權限設定。`);
		}
		// Publish a way back before retiring the pause, even if the launch below never happens.
		try {
			if (pause) clearOrdinaryPause(config.pausedDir, sessionId, pause);
		} catch {
			return byHerdr('原本的 agy 已結束，接回紀錄已儲存，但清不掉暫停紀錄。請檢查看板是否能寫入暫停紀錄目錄，再重新整理。');
		}
		const ended = (reason: string) => `原本的 agy 已結束，對話仍在。${reason.replace(/。$/, '')}。`;
		const closed = (reason: string) => ended(reason) + '排除原因後，等「已關閉」顯示這段對話再按「接回」。';
		const after = await prepareAgyResume(board, sessionId);
		if ('refuse' in after) return byHerdr(closed(after.refuse));
		if (after.mode !== before.mode || after.skip !== before.skip || after.sandbox !== before.sandbox || after.settings !== before.settings)
			return byHerdr(closed('最後的權限紀錄有變更，請先在 Herdr 確認。'));
		const competing = otherBoard();
		if (competing) return byHerdr(ended(competing));
		if (eventRecordNow(board, sessionId)) return byHerdr('原本的 agy 已結束，這段對話正在等待事件。');
		switching?.stage('stopped');
		const resumed = await resumeStoppedAgy(board, chosenAgyPlan(after, switching?.choice), folder, workspace, pause?.hcom_name ?? (switching ? agent.hcomName : '') ?? '', extraArgs, announced.id, switching);
		if (switching && resumed.outcome === 'started') switching.stage('done');
		const reason = resumed.outcome === 'started' ? null : resumed.outcome === 'pending'
			? '原本的 agy 已結束，對話仍在。重新啟動結果不明，請先到 Herdr 查看。'
			: closed(resumed.error ?? '重新啟動失敗。');
		return { route: 'hcom', reason, pane, text: '/exit' };
	} finally {
		if (!keepClaim && claim && 'release' in claim) claim.release();
		relinking.delete(sessionId);
		announced();
		void board.refresh();
	}
}

async function resumeAfterAgyExit(board: Board, sessionId: string, run: AgySwitchRun, switching: AgySwitchRestart): Promise<string | null> {
	const { config } = board;
	let mark: ReturnType<typeof markUnderWay> | undefined;
	try {
		mark = withLock(config.pausedDir, () => {
			const blocked = agyOperation(config, sessionId, { switchId: switching.id });
			if (blocked) throw new Error(blocked.refuse);
			return markUnderWay(config, sessionId, 'restart', true);
		});
		switching.stage('stopped');
		const plan = await prepareAgyResume(board, sessionId);
		if ('refuse' in plan) return plan.refuse;
		if (plan.mode !== run.mode || plan.skip !== run.skip || plan.sandbox !== run.sandbox || plan.settings !== run.settings)
			return '最後的權限紀錄有變更，請先到終端機確認。';
		recordAgyExit(config, sessionId, run.name, run.folder);
		const resumed = await resumeStoppedAgy(board, chosenAgyPlan(plan, switching.choice), run.folder, run.workspace, run.name, [...(run.modelArgs ?? []), ...choiceArgs('agy', switching.choice)], mark.id, switching);
		if (resumed.outcome !== 'started') return resumed.error ?? '接回結果不明，請到 Herdr 查看。';
		switching.stage('done');
		return null;
	} finally {
		mark?.();
		void board.refresh();
	}
}

/** Restart the agent so it links (see the top of this file). */
export function relinkAgent(board: Board, agentId: string, permissionClient?: 'claude') {
	return queued(agentId, () => board.withRestartActivity(agentId, permissionClient ? 'switch' : 'relink', () =>
		attempt(board, agentId, 'relink', null, async (agent): Promise<{ route: AgentAction['route']; reason: string | null; text?: string }> => {
			if (agent.client === 'agy') return (await endedPauseReason(board, agentId, agent.client)) ?? relinkAgy(board, agent, agentId);
			const { config } = board;
			const otherBoard = () => board.peerBusy(agentId, agent.hcomName);
			const there = otherBoard();
			if (there) return { route: null, reason: there };
			const ready = await prepare(board, agent as Agent & { id: string });
			if ('refuse' in ready) return { route: null, reason: ready.refuse };
			// Again with nothing awaited before the stop: the other board may have begun meanwhile.
			const since = otherBoard();
			if (since) return { route: null, reason: since };
			const pane = agent.herdr.pane;
			let announced: () => void;
			try {
				announced = markUnderWay(config, agentId, 'restart');
			} catch (error) {
				return { route: null, reason: `寫不進送出紀錄，沒有重新啟動：${(error as Error).message}` };
			}
			/** Whether a client `hcom r` started may still come up: the announcement then runs out by itself. */
			let mayCome = false;
			relinking.add(agentId);
			try {
				// A registered name must leave hcom's list for `hcom r` to take it back.
				const stopped = ready.listed && ready.name !== null;
				if (stopped) {
					// As a pause does: the record is the only way back to the name once hcom's list no longer has it.
					const recorded = readPauses(config.pausedDir).has(agentId);
					if (!recorded) {
						try {
							writePause(config.pausedDir, { session_id: agentId, hcom_name: ready.name!, client: agent.client, pane, paused_at: new Date().toISOString() });
						} catch (error) {
							return { route: null, reason: `暫停紀錄寫不進去，沒有重新啟動：${(error as Error).message}` };
						}
					}
					pausing.add(agentId);
					const stop = await stopAgent(config, ready.name!).finally(() => pausing.delete(agentId));
					if (stop.failure && !recorded) {
						try {
							clearPause(config.pausedDir, agentId);
						} catch {
							// Still on its link, so a later read removes it.
						}
					}
					if (stop.failure) return { route: 'hcom', reason: `hcom stop ${stop.timedOut ? stop.failure : `失敗：${stop.failure}`}，它的程序沒有動，沒有重新啟動。` };
				}
				const route = stopped ? 'hcom' : null;
				const untouched = stopped ? '它的程序沒有動，但已經從 hcom 清單上停掉，一樣收不到訊息。' : '它的程序沒有動。';
				const stored = await storedLaunchArgs(config, agentId);
				if (stored === null) return { route, reason: `讀不到 hcom 記著的啟動參數，不確定重新啟動後權限會不會變，沒有重新啟動。${untouched}` };
				const extraArgs = ready.keep(stored);
				if ('refuse' in extraArgs) return { route, reason: `${extraArgs.refuse}${untouched}` };
				// Everything above took time: a turn may have started since the first look.
				const [busy, draft] = await Promise.all([whyBusy(board, agentId, pane), whyNotEmpty(board, agent.client, pane)]);
				if (busy) return { route, reason: `${busy}，沒有重新啟動；等它停下再按。${untouched}` };
				if (draft) return { route, reason: `${draft}，沒有重新啟動；清空輸入框再按。${untouched}` };
				const busyThere = otherBoard();
				if (busyThere) return { route, reason: `${busyThere}${untouched}` };
				const text = `hcom r ${agentId} ${extraArgs.map(quoted).join(' ')}`.trim();
				const wayBack = `對話沒有遺失，可以在那個窗格執行 ${text} 接回。`;
				const exit = await agentCommand(config, ['prompt', pane, '/exit']);
				if (!exit.ok) {
					const told = exit.timedOut ? `Herdr 的傳話指令${exit.reason}，/exit 可能已經送進去` : `Herdr 沒有送出 /exit：${exit.reason}`;
					return { route: 'herdr', reason: `${told}。沒有啟動新程序；請到 Herdr 看它的畫面。`, text: '/exit' };
				}
				const gone = await waitForExit(board, pane, agent.client);
				if (gone !== true) return { route: 'herdr', reason: `送出 /exit 後等了 ${EXIT_WAIT_MS / 1000} 秒，窗格還不能開新程序（${gone}），沒有啟動新程序；/exit 可能還排著，請到 Herdr 看它的畫面。`, text: '/exit' };
				const native = await prepareNativeResume(config, agent.client, agentId, extraArgs);
				// The wait for its exit was long: nothing is awaited between this look and `hcom r`.
				const begun = otherBoard();
				if (begun) return { route: 'herdr', reason: `${begun}舊程序已結束，沒有啟動新程序。${wayBack}`, text };
				mayCome = true;
				const resumed = await resumeAgent(config, { client: agent.client, sessionId: agentId, herdrWorkspace: agent.herdr.workspace, prompt: '', extraArgs, intoPane: pane, native });
				if (resumed.outcome === 'failed') mayCome = false;
				if (resumed.outcome === 'failed') return { route: 'hcom', reason: `舊程序已結束，但新程序沒有啟動：${resumed.reason}。${wayBack}`, text };
				const back = await waitForLink(board, agentId, pane);
				mayCome = 'why' in back;
				if ('why' in back) return { route: 'hcom', reason: `舊程序已結束，也執行了 hcom r，但${back.why}，沒有當成已接回；請到 Herdr 看它的畫面，它要是已經結束：${wayBack}`, text };
				if (ready.name !== null && back.name !== ready.name) return { route: 'hcom', reason: `它重新啟動了，但接回時的名稱是 @${back.name}，不是原本的 @${ready.name}。`, text };
				try {
					clearOrdinaryPause(config.pausedDir, agentId);
				} catch {
					// On its link, so a later read removes it.
				}
				const notBypass = agent.client === 'claude' ? await whyNotBypass(board, pane) : null;
				if (notBypass) return { route: 'hcom', reason: `它重新啟動並接回 HCOM 了，但${notBypass}。`, text };
				return { route: 'hcom', reason: null, text };
			} finally {
				relinking.delete(agentId);
				if (!mayCome) announced();
				// However it ended, the page shows where it stands now.
				await board.refresh();
			}
		}, permissionClient ? undefined : () => endedPauseReason(board, agentId, 'agy'), permissionClient)
	));
}
