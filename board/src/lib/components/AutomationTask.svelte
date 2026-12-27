<script lang="ts">
	import PreviewLock from './PreviewLock.svelte';
	// One task in the content column: its settings, the checklist and 刪除任務 folded behind
	// 詳細資料 (closed each time a task is opened), then every run kept, newest first, each with how
	// it was started, when, how it ended and why, the fixed checks one by one and the output it left.
	// 立即執行 (停止這次 while it runs), 暫停／恢復 and 編輯 sit at the top; missed periods above them,
	// with 立即執行 and 這期就算了. An agent run links to its agent's page:
	// the live screen while it runs, the conversation after. 刪除任務 asks first, and is off while a
	// run is unfinished.
	import { clock } from '#lib/board/clock.svelte.ts';
	import {
		clientName,
		effortName,
		exhausted,
		grantHours,
		isOpen,
		kindText,
		openAsk,
		reviewFailed,
		MISSED_NAMED,
		runReason,
		runLimitText,
		scheduleText,
		TRIGGER_TEXT,
		timeFormat,
		missedNames,
		workedText,
		type AutomationRun,
		type AutomationTaskView
	} from '#lib/board/automation.ts';
	import ChevronDown from '@lucide/svelte/icons/chevron-down';
	import Trash2 from '@lucide/svelte/icons/trash-2';
	import { deleteTask, dismissMissed, pauseTask, readOutput, runTask, stopTask } from '#lib/board/automation-actions.ts';
	import { testDevice } from '#lib/board/test-device.svelte.ts';
	import { SCOPE_KEYS, SCOPE_LABEL } from '#lib/board/unattended.ts';
	import AutomationAsk from './AutomationAsk.svelte';
	import AutomationAsks from './AutomationAsks.svelte';
	import AutomationReview from './AutomationReview.svelte';
	import AutomationFix from './AutomationFix.svelte';
	import AutomationState from './AutomationState.svelte';
	import FolderTrustWarning from './FolderTrustWarning.svelte';
	import TestDenied from './TestDenied.svelte';

	let {
		view,
		timeZone,
		onedit,
		onchanged,
		onopenagent,
		ondeleted
	}: {
		view: AutomationTaskView;
		timeZone: string;
		onedit: () => void;
		onchanged: () => void;
		onopenagent: (sessionId: string) => void;
		/** The task was deleted: back to the list. */
		ondeleted: () => void;
	} = $props();

	const task = $derived(view.task);
	const taskId = $derived(view.task.id);
	/** 詳細資料 is open. Not remembered: another task starts closed. */
	let details = $derived.by(() => {
		void taskId;
		return false;
	});
	const at = $derived(timeFormat(timeZone));
	const runningRun = $derived(view.runs.find(isOpen));
	const running = $derived(runningRun !== undefined);
	/** 刪除任務 was pressed and waits for 確定刪除. Dropped with the fold and with the task. */
	let confirmingDelete = $derived.by(() => {
		void taskId;
		return false;
	});
	function toggleDetails() {
		details = !details;
		confirmingDelete = false;
	}
	let deleting = $state(false);
	async function remove() {
		deleting = true;
		notice = null;
		const done = await deleteTask(task.id);
		deleting = false;
		if (!done.ok) {
			notice = done.message;
			confirmingDelete = false;
			onchanged();
			return;
		}
		ondeleted();
	}
	/** The run 停止這次 was pressed for: until its record ends, the button says it is stopping. */
	let stopping = $state<string | null>(null);
	async function stop(runId: string) {
		stopping = runId;
		let refused = false;
		await act(async () => {
			const done = await stopTask(task.id);
			refused = !done.ok;
			return done;
		});
		if (refused) stopping = null;
	}
	/** What the last button pressed here answered, when it was refused. */
	let notice = $state<string | null>(null);
	let busy = $state(false);

	async function act(step: () => Promise<{ ok: boolean; message?: string }>) {
		busy = true;
		notice = null;
		const done = await step();
		busy = false;
		if (!done.ok) notice = done.message ?? null;
		onchanged();
	}

	/** Each run's output once opened, read when its box is first opened. */
	let outputs = $state<Record<string, string>>({});
	async function openOutput(run: AutomationRun, event: Event) {
		if (!(event.currentTarget as HTMLDetailsElement).open || outputs[run.id] !== undefined) return;
		const read = await readOutput(task.id, run.id);
		outputs[run.id] = read.ok ? read.value : read.message;
	}

	const sameDay = (a: number, b: number) => at.day(a) === at.day(b);
	const openAgent = (sessionId: string, event: MouseEvent) => {
		event.preventDefault();
		onopenagent(sessionId);
	};
</script>

<div class="task" data-task={task.id}>
	<header>
		<div class="title">
			<h2>{task.name}</h2>
			<AutomationState state={view.state} />
		</div>
		<button type="button" class="more" aria-expanded={details} onclick={toggleDetails}>
			詳細資料<span class="chevron" class:open={details}><ChevronDown size="1em" /></span>
		</button>
	</header>
	{#if task.maxRuns !== undefined}
		<p class="hint">{runLimitText(task)}{#if exhausted(task)} · 下次：次數已用完{/if}</p>
	{/if}
	{#if task.source}
		<!-- An agent's 任務提案 the user approved with the board's passkey: where the task came from. -->
		<p class="source" data-source>由 {task.source.proposer.name} 提出、{at.full(Date.parse(task.source.approvedAt))} 以 passkey 核准</p>
	{/if}
	{#if view.missed.length}
		<section class="missed" data-missed={view.missed.length}>
			<b>{task.name}：{view.missed.length === 1 ? '本期錯過' : `錯過 ${view.missed.length} 期`}</b>
			<p>
				{#each missedNames(view.missed) as name, index (index)}{index ? '、' : ''}<span class="window">{name}</span>{/each}{view.missed.length > MISSED_NAMED ? ` 等共 ${view.missed.length} 期` : ''}
				看板都沒開，所以沒跑。不會自動補跑。
			</p>
			<PreviewLock>
			<div class="actions">
				<button type="button" class="primary" disabled={busy || running} onclick={() => act(() => runTask(task.id))}>立即執行</button>
				<button type="button" disabled={busy} onclick={() => act(() => dismissMissed(task.id))}>這期就算了</button>
			</div>
			</PreviewLock>
		</section>
	{/if}
	{#if view.folderUntrusted && task.agent}
		<FolderTrustWarning client={task.agent.client} folder={task.agent.folder} />
	{/if}
	<PreviewLock>
	<div class="actions">
		{#if running}
			<button type="button" class="danger" disabled={busy || stopping === runningRun!.id} onclick={() => stop(runningRun!.id)}>{stopping === runningRun!.id ? '停止中…' : '停止這次'}</button>
		{:else if !view.missed.length}
			<button type="button" class="primary" disabled={busy} onclick={() => act(() => runTask(task.id))}>立即執行</button>
		{/if}
		<button type="button" disabled={busy} onclick={() => act(() => pauseTask(task.id, !task.paused))}>{task.paused ? '恢復' : '暫停'}</button>
		{#if !running || task.maxRuns !== undefined || runningRun?.runCharge}
			<button type="button" onclick={onedit}>編輯</button>
		{/if}
	</div>
	</PreviewLock>
	{#if notice}
		<p class="notice" role="alert">{notice}</p>
	{/if}

	{#if details}
		<dl class="kv">
			<dt>種類</dt>
			<dd>
				{#if task.kind === 'agent' && task.agent}
					Agent · {clientName(task.agent.client)} {task.agent.model || '預設模型'} · 強度{effortName(task.agent.effort)}
				{:else}
					{kindText(task.kind)}
				{/if}
			</dd>
			<dt>排程</dt>
			<dd>{scheduleText(task.schedule, task.time)}{task.schedule.type === 'hourly' ? '' : '，成功後本期不再跑'}</dd>
			<!-- An every-N-days task names the day its blocks count from (#692). -->
			{#if task.schedule.type === 'daily' && task.schedule.startDate}
				<dt>起算日</dt>
				<dd data-start-date>{task.schedule.startDate}</dd>
			{/if}
			{#if task.command}
				<dt>指令</dt>
				<dd class="mono">{task.command.command}</dd>
				<dt>資料夾</dt>
				<dd class="mono">{task.command.folder}</dd>
				<dt>固定檢查</dt>
				<dd>
					{#if task.command.checks.length}
						<ul class="plain">
							{#each task.command.checks as check, index (index)}
								<li>{check.type === 'file' ? `檔案存在：${check.path}` : `輸出含「${check.text}」`}</li>
							{/each}
						</ul>
					{:else}
						沒有
					{/if}
				</dd>
			{:else if task.agent}
				<dt>資料夾</dt>
				<dd class="mono">{task.agent.folder}</dd>
				<dt>任務說明檔</dt>
				<dd class="mono">{task.agent.brief}{#if task.source?.brief && task.source.brief.path === task.agent.brief}<span class="approved-copy">（核准時的版本）</span>{/if}</dd>
				<dt>回報方式</dt>
				<dd data-report>{task.agent.report === 'demo' ? 'DEMO 網頁' : '口頭'}</dd>
				{#if task.agent.unattended}
					{@const grant = task.agent.unattended}
					<dt>無人模式</dt>
					<dd data-unattended>
						<p class="grant-line">開 LAT 主控，目標：{grant.goal}</p>
						<p class="grant-line">做完條件：</p>
						<ul class="plain">
							{#each grant.done as line, index (index)}<li>・{line}</li>{/each}
						</ul>
						參謀可以替你決定：{SCOPE_KEYS.filter((key) => grant.scope[key]).map((key) => SCOPE_LABEL[key]).join('、') || '都不代決'}；額度用完或跑滿 {grantHours(task.limitMinutes)} 小時就停。
					</dd>
				{/if}
			{/if}
			<dt>跑完後請 Agent 檢查</dt>
			<dd>{task.review.enabled ? `開，用 ${clientName(task.review.client)} ${task.review.model || '預設模型'} · 強度${effortName(task.review.effort)}` : '關'}</dd>
			<dt>最久跑多久</dt>
			<dd>{task.limitMinutes} 分鐘</dd>
			{#if !exhausted(task)}
				<dt>下次</dt>
				<dd>{view.nextAt === null ? (task.paused ? '暫停中不會自動跑' : '—') : `${at.full(view.nextAt)}${view.nextAt <= clock.now ? '（已到時間）' : ''}`}</dd>
			{/if}
		</dl>

		{#if task.review.checklist.length}
			<h3>驗收清單</h3>
			<ul class="checklist">
				{#each task.review.checklist as line, index (index)}<li>{line}</li>{/each}
			</ul>
		{/if}

		<PreviewLock>
		<section class="delete" data-delete>
			{#if confirmingDelete && !running}
				<div class="confirm" role="group" aria-label="確認刪除任務">
					<p><b>要刪除「{task.name}」嗎？</b>它的設定和全部執行紀錄會一起移除，不能復原。</p>
					<div class="actions">
						<button type="button" class="remove" disabled={deleting || testDevice.view !== null} onclick={remove}>{deleting ? '刪除中…' : '確定刪除'}</button>
						<button type="button" disabled={deleting} onclick={() => (confirmingDelete = false)}>取消</button>
					</div>
				</div>
			{:else}
				<button type="button" class="ask-delete" disabled={running || busy || testDevice.view !== null} onclick={() => (confirmingDelete = true)}><Trash2 size="1.1em" aria-hidden="true" />刪除任務</button>
				{#if running}
					<p class="hint">這次還沒跑完，等它結束或按「停止這次」之後才能刪除。</p>
				{/if}
				<TestDenied />
			{/if}
		</section>
		</PreviewLock>
	{/if}

	<h3>執行紀錄</h3>
	{#if view.runs.length === 0}
		<p class="hint">還沒跑過。</p>
	{/if}
	{#each view.runs as run (run.id)}
		{@const live = run.status === 'running'}
		{@const checking = run.review?.status === 'checking'}
		{@const checkBad = reviewFailed(run)}
		{@const waiting = openAsk(run)}
		<section class="run" class:ask={waiting !== undefined} class:bad={checkBad || (!live && run.status !== 'success' && run.status !== 'skipped')} class:skip={run.status === 'skipped'} class:live={live || checking} data-run={run.id} data-status={run.status}>
			<div class="when">
				<b>{at.full(run.startedAt)}{run.endedAt === undefined || run.status === 'skipped' || run.trigger === 'carried' ? '' : ` → ${sameDay(run.startedAt, run.endedAt) ? at.clock(run.endedAt) : at.full(run.endedAt)}`}</b>
				<AutomationState {run} />
				<span class="trigger">{TRIGGER_TEXT[run.trigger]}</span>
			</div>
			{#if live}
				<p>{workedText(run, clock.now)}，上限 {task.limitMinutes} 分鐘</p>
			{:else}
				<p class="reason">{runReason(run)}</p>
			{/if}
			{#if run.asks?.length}
				<AutomationAsks asks={run.asks} waiting={waiting !== undefined} {timeZone} />
			{/if}
			{#if waiting}
				<AutomationAsk taskId={task.id} {run} ask={waiting} limitMinutes={task.limitMinutes} {timeZone} {onopenagent} {onchanged} />
			{/if}
			{#each run.accountSwitches ?? [] as note, index (index)}
				<p class="hint">換帳號：{note}</p>
			{/each}
			{#each run.quotaNotes ?? [] as note, index (index)}
				<p class="hint">{note}</p>
			{/each}
			{#if run.closeError}
				<p class="notice">{run.closeError}</p>
			{/if}
			{#if (live && run.agyWaitingForTerminal) || (run.fix?.status === 'fixing' && run.fix.agyWaitingForTerminal)}
				<p class="notice">Antigravity 等你到終端機確認。</p>
			{/if}
			{#if task.kind === 'agent' && run.trigger !== 'carried' && run.status !== 'skipped' && run.status !== 'config-error'}
				{#if run.sessionId}
					<a class="agent-link" href={`?agent=${encodeURIComponent(run.sessionId)}`} onclick={(event) => openAgent(run.sessionId!, event)}>{live ? '打開 Agent 看即時畫面' : run.review ? '打開這次的 Agent 看對話' : '打開 Agent 看對話'} ›</a>
				{/if}
				{#if live}
					<p class="hint">{run.agentName ? `它和一般 Agent 一樣出現在 Herdr 分頁（@${run.agentName}），做完會自動關掉。` : 'Agent 正在開啟…'}</p>
				{/if}
			{/if}
			{#if run.checks?.length}
				<ul class="checks">
					{#each run.checks as check, index (index)}
						<li class:failed={!check.ok}><b aria-label={check.ok ? '通過' : '沒過'}>{check.ok ? '✓' : '✕'}</b><span>{check.label}{check.detail ? `：${check.detail}` : ''}</span></li>
					{/each}
				</ul>
			{/if}
			{#if run.fix && run.review}
				<!-- Sent back to its agent after a failed check (#690): first check, the agent's reply, the final check. -->
				<ol class="rounds">
					<li><AutomationReview review={run.firstReview ?? run.review} round={1} now={clock.now} limitMinutes={task.limitMinutes} {onopenagent} /></li>
					<li><AutomationFix fix={run.fix} sessionId={run.fix.sessionId ?? run.sessionId} now={clock.now} {onopenagent} /></li>
					{#if run.firstReview}
						<li><AutomationReview review={run.review} round={2} now={clock.now} limitMinutes={task.limitMinutes} {onopenagent} /></li>
					{/if}
				</ol>
			{:else if run.review}
				<AutomationReview review={run.review} precheck={run.precheck !== undefined} now={clock.now} limitMinutes={task.limitMinutes} onopenagent={onopenagent} />
			{/if}
			{#if run.output}
				<details ontoggle={(event) => openOutput(run, event)}>
					<summary>看指令輸出{run.outputTruncated ? '（只留最後一段）' : ''}</summary>
					<p class="where">存在看板設定資料夾的 <span class="mono">automation/{run.output}</span></p>
					<pre>{outputs[run.id] ?? '讀取中…'}</pre>
				</details>
			{/if}
		</section>
	{/each}
</div>

<style>
	.task {
		display: flex;
		flex-direction: column;
		line-height: 1.6;
		gap: 0.5rem;
		min-width: 0;
		max-width: 46rem;
	}
	/* 詳細資料 never takes a line of its own: the name wraps beside it. */
	header {
		display: flex;
		align-items: baseline;
		gap: 0.6rem;
	}
	/* The state follows the name's last word, on its line when there is room. */
	.title {
		flex: 1;
		min-width: 0;
	}
	h2 {
		display: inline;
		margin: 0 0.6rem 0 0;
		font-size: max(1.15rem, var(--min-font, 0px));
		overflow-wrap: anywhere;
	}
	h3 {
		margin: 0.4rem 0 0;
		font-size: inherit;
	}
	/* As 詳細資料 on a controller's header, at this page's 16px floor; the 44px tap area takes
	   little extra room. */
	.more {
		flex: none;
		display: inline-flex;
		align-items: center;
		gap: 0.2rem;
		min-height: 44px;
		margin: -0.5rem 0;
		padding: 0;
		border: 0;
		background: none;
		font-size: max(1rem, var(--min-font, 0px));
		color: var(--accent);
		white-space: nowrap;
	}
	.chevron {
		display: inline-flex;
		transition: transform 0.15s;
	}
	.chevron.open {
		transform: rotate(180deg);
	}
	@media (prefers-reduced-motion: reduce) {
		.chevron {
			transition: none;
		}
	}
	.actions {
		display: flex;
		flex-wrap: wrap;
		gap: 0.5rem;
	}
	.actions button {
		min-height: 48px;
	}
	.actions button.primary,
	.actions button.danger {
		font-weight: 700;
	}
	.actions button.danger:not(:disabled) {
		color: var(--danger);
		border-color: var(--danger);
	}
	.delete {
		display: flex;
		flex-direction: column;
		align-items: flex-start;
		gap: 0.3rem;
	}
	.ask-delete {
		display: inline-flex;
		align-items: center;
		gap: 0.4rem;
		min-height: 44px;
	}
	/* Off reads as off in every theme: grey and dashed, the reason under it. */
	.ask-delete:disabled {
		color: var(--muted);
		border-style: dashed;
	}
	.confirm {
		display: flex;
		flex-direction: column;
		gap: 0.5rem;
		padding: 0.6rem 0.8rem;
		border: 2px solid var(--danger);
		border-radius: var(--radius);
		background: var(--surface);
		overflow-wrap: anywhere;
	}
	.confirm p {
		margin: 0;
	}
	.actions button.remove {
		font-weight: 700;
		background: var(--danger);
		border-color: var(--danger);
		color: var(--bg);
	}
	.agent-link {
		align-self: flex-start;
		min-height: 44px;
		display: inline-flex;
		align-items: center;
		color: var(--accent);
		font-weight: 700;
	}
	.source {
		margin: 0;
		color: var(--muted);
		overflow-wrap: anywhere;
	}
	.approved-copy {
		font-family: var(--sans);
		color: var(--muted);
	}
	.notice {
		margin: 0;
		color: var(--danger);
		font-weight: 700;
	}
	.hint,
	.where {
		margin: 0;
		color: var(--muted);
		overflow-wrap: anywhere;
	}
	.kv {
		display: grid;
		grid-template-columns: auto 1fr;
		gap: 0.2rem 1rem;
		margin: 0.2rem 0;
	}
	.kv dt {
		color: var(--muted);
	}
	.kv dd {
		margin: 0;
		min-width: 0;
		overflow-wrap: anywhere;
	}
	.mono,
	pre {
		font-family: var(--mono);
	}
	.plain {
		margin: 0;
		padding: 0;
		list-style: none;
	}
	.checklist {
		margin: 0;
		padding-left: 1.3rem;
	}
	.run {
		display: flex;
		flex-direction: column;
		gap: 0.2rem;
		padding: 0.5rem 0.8rem;
		border: 1px solid var(--line);
		border-left: 5px solid var(--ok);
		border-radius: var(--radius);
		background: var(--surface);
		min-width: 0;
	}
	.run.bad {
		border-left-color: var(--danger);
	}
	.run.live {
		border-left-color: var(--accent);
	}
	.run.live.ask {
		border-left-color: var(--ask-fill);
	}
	.run.skip {
		border-left-color: var(--line);
	}
	.missed {
		display: flex;
		flex-direction: column;
		gap: 0.3rem;
		padding: 0.5rem 0.8rem;
		border: 2px solid var(--warn);
		border-radius: var(--radius);
		background: var(--surface);
		overflow-wrap: anywhere;
	}
	.missed p {
		margin: 0;
	}
	.window {
		white-space: nowrap;
	}
	.run p {
		margin: 0;
	}
	.when {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 0.2rem 0.6rem;
	}
	.trigger {
		padding: 0 0.6rem;
		border-radius: var(--radius-pill);
		background: color-mix(in srgb, var(--text) 10%, var(--bg));
		white-space: nowrap;
	}
	/* The check, the agent's reply and the final check as numbered steps joined by a line. */
	.rounds {
		margin: 0.3rem 0 0;
		padding: 0;
		list-style: none;
		counter-reset: round;
		display: flex;
		flex-direction: column;
		min-width: 0;
	}
	.rounds li {
		position: relative;
		padding: 0 0 0.6rem 2.2rem;
		min-width: 0;
		counter-increment: round;
	}
	.rounds li::before {
		content: counter(round);
		position: absolute;
		left: 0;
		top: 0.1rem;
		width: 1.6rem;
		height: 1.6rem;
		border: 2px solid var(--line);
		border-radius: 50%;
		display: flex;
		align-items: center;
		justify-content: center;
		font-weight: 700;
		box-sizing: border-box;
	}
	.rounds li:not(:last-child)::after {
		content: '';
		position: absolute;
		left: calc(0.8rem - 1px);
		top: 1.8rem;
		bottom: 0.1rem;
		border-left: 2px solid var(--line);
	}
	.rounds li:last-child {
		padding-bottom: 0;
	}
	.checks {
		margin: 0;
		padding: 0;
		list-style: none;
	}
	.checks li {
		display: flex;
		gap: 0.5rem;
		overflow-wrap: anywhere;
	}
	.checks b {
		flex: none;
		width: 1.2rem;
	}
	.checks li.failed {
		color: var(--danger);
	}
	summary {
		min-height: 44px;
		display: flex;
		align-items: center;
		color: var(--accent);
		cursor: pointer;
	}
	pre {
		margin: 0.3rem 0 0;
		padding: 0.5rem;
		max-height: 24rem;
		overflow: auto;
		white-space: pre-wrap;
		overflow-wrap: anywhere;
		background: var(--bg);
		border: 1px solid var(--line);
		border-radius: var(--radius);
		font-size: max(0.85rem, var(--min-font, 0px));
	}
	@media (max-width: 600px) {
		.kv {
			grid-template-columns: 1fr;
		}
		.kv dt {
			margin-top: 0.3rem;
		}
	}
	.grant-line {
		margin: 0;
	}
</style>
