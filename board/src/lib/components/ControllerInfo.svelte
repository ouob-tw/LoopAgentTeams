<script lang="ts">
	import { restartActivityText } from '#lib/board/models.ts';
	// A controller's information page, made of blocks: its header, a close for an idle or running one
	// (its conversation still open in Herdr, as on the Herdr 分頁) with a running one's HCOM pause or
	// resume beside, a bar for each question waiting for an answer, then its conversation, the voice
	// assistant (the whole board's, the same on every page), its Herdr pane's screen, its reports not
	// yet archived, its work ledger and what was sent to it and its project's pre-authorization, one
	// tab at a time. Its model and effort, and messages and wakes, go through the command line at the
	// bottom of the screen.
	// Opened for a report, the conversation shows that report where it is in the history; opened
	// for a question, the question where the message that asked it is. Any message that asked
	// questions still in the inbox, or answered ones, shows their cards in its place.
	// Opened from the Herdr tab, the page is also the agent's: its close, and what was done to it
	// as a last tab. Its permission requests on the board show in its conversation, where they were asked.
	import { pdLooking } from '#lib/board/pd-look.svelte.ts';
	import { untrack, type Snippet } from 'svelte';
	import type { BoardAsk } from '#lib/board/board-asks.ts';
	import { agentControl } from '#lib/board/agent-control.svelte.ts';
	import { toasts } from '#lib/board/toasts.svelte.ts';
	import { testDevice } from '#lib/board/test-device.svelte.ts';
	import { agentWarnings, lastSegment } from '#lib/board/agents.ts';
	import { reviewTabCount } from '#lib/board/review.ts';
	import { sortByTime } from '#lib/board/inbox.ts';
	import { messaging } from '#lib/board/messaging.svelte.ts';
	import { withAnswered } from '#lib/board/question-message.ts';
	import { answering } from '#lib/board/answering.svelte.ts';
	import { barCount } from '#lib/board/inbox-view.ts';
	import { EVENT_WAIT_REASON } from '#lib/board/event-tasks.ts';
	import { STATUS_LABEL, takesAnswers, type Controller, type InboxItem, type InboxQuestion, type InboxReport, type KnownAgent } from '#lib/board/types.ts';
	import type { Translation } from '#lib/board/translate.ts';
	import type { PlacedTarget } from '#lib/board/transcript.ts';
	import type { Usage } from '#lib/board/usage.ts';
	import { agentClosing } from '#lib/board/agent-close.svelte.ts';
	import AgentClose from './AgentClose.svelte';
	import AgentLog from './AgentLog.svelte';
	import ControllerHeader from './ControllerHeader.svelte';
	import ControllerPreauth from './ControllerPreauth.svelte';
	import DelegatedCards from './DelegatedCards.svelte';
	import LedgerTab from './LedgerTab.svelte';
	import PendingQuestions from './PendingQuestions.svelte';
	import RecordTabs from './RecordTabs.svelte';
	import ReviewPanel from './ReviewPanel.svelte';
	import ScreenBar from './ScreenBar.svelte';
	import ScreenPanel from './ScreenPanel.svelte';
	import { agyTerminalLabel } from '#lib/board/permissions.ts';
	import { SCREEN_CLOSED_TEXT, SCREEN_NOT_LISTED_TEXT } from '#lib/board/screen.ts';
	import SentLog from './SentLog.svelte';
	import type { SentLook } from '#lib/board/sent-jump.ts';
	import Transcript from './Transcript.svelte';
	import VoiceHead from './VoiceHead.svelte';
	import VoicePanel from './VoicePanel.svelte';
	import UnattendedShortcut from './UnattendedShortcut.svelte';

	let {
		controller,
		agent,
		idleAgent,
		tabMoves = 0,
		items,
		answered = [],
		onopen,
		target,
		opens = 0,
		onplaced,
		onunplaced,
		card,
		copy,
		questionCards,
		reportCard,
		onseen,
		asks = []
	}: {
		controller: Controller;
		/** The controller as the Herdr tab lists it, when opened from there. */
		agent?: KnownAgent;
		/** The agent Herdr runs an idle controller's session in, on every page that shows it;
		 *  undefined when it lists none. */
		idleAgent?: KnownAgent;
		/** Changes when the server announces a Herdr tab move. */
		tabMoves?: number;
		/** This controller's inbox items, with its read reports not yet archived. */
		items: InboxItem[];
		/** This controller's answered questions: their cards are shown in the conversation only. */
		answered?: InboxQuestion[];
		onopen: (item: InboxItem) => void;
		/** The report or question this page was opened at, shown where it is in the history. */
		target?: PlacedTarget;
		/** Changes with every opening of the target, the same one again too. */
		opens?: number;
		/** Called once the target is scrolled to, or shown above the conversation instead. */
		onplaced?: () => void;
		/** Called when the target's text is not found in the conversation, or it cannot be read. */
		onunplaced?: () => void;
		card?: Snippet<[Translation | null]>;
		/** A box over the page with a copy of the target's card until it is placed; see Transcript. */
		copy?: HTMLElement | null;
		/** The cards of the questions one message asked, the last named on top; see Transcript. */
		questionCards?: Snippet<[InboxQuestion[], Snippet | undefined]>;
		/** A DONE report's card, in place of its text; see Transcript. */
		reportCard?: Snippet<[InboxReport, Translation | null]>;
		/** An unread report seen long enough in the conversation; see Transcript. */
		onseen?: (key: string) => void;
		/** Its board asks, oldest first: its permission requests (its menu questions are refused). */
		asks?: BoardAsk[];
	} = $props();

	const sorted = $derived(sortByTime(items));
	const questions = $derived(sorted.filter((item): item is InboxQuestion => item.kind === 'question'));
	const reports = $derived(sorted.filter((item): item is InboxReport => item.kind === 'report'));

	/** The agent whose Herdr pane the 終端分頁 shows; none for one closed for its event task, whose
	 *  old pane Herdr may list a while longer. */
	const paneAgent = $derived(controller.eventWait ? undefined : (agent ?? idleAgent));
	const terminal = $derived(paneAgent?.agyTerminal);

	/** As the conversation's live feed last told; shown only while the client runs. */
	let usage = $state<Usage | null>(null);
	const shown = $derived(usage && controller.running ? usage : null);

	type Tab = 'transcript' | 'voice' | 'review' | 'screen' | 'ledger' | 'sent' | 'preauth' | 'log';
	let tab = $state<Tab>('transcript');
	/** On a 終端分頁 with a screen, the status card, its buttons and its questions fold into one line. */
	const folded = $derived(tab === 'screen' && !!paneAgent?.inHerdr);
	let unfolded = $state(false);
	/** Delivered by its binding, or with no place of LAT's own any more: on the roster by its reports alone, or its client gone. */
	const closableHere = $derived(
		!agent && !idleAgent && !controller.eventWait && (controller.session_status === 'inactive' || (controller.session_status === undefined && !controller.herdr))
	);
	let confirmInactive = $state<string | null>(null);
	const closingInactive = $derived(agentClosing.closing(controller.id));
	async function closeInactiveController() {
		const { id, hcomName } = controller;
		await agentClosing.during(id, async () => {
			const result = await agentControl.close(id);
			confirmInactive = null;
			if (!result.ok) toasts.show('failed', result.reason ?? '關閉主控失敗');
			else toasts.show('ok', result.reason || `已關閉 ${hcomName}。`);
		});
	}
	$effect(() => {
		if (!folded) unfolded = false;
	});
	const pendingCount = $derived(barCount(questions, answering));
	const warnings = $derived([
		...(controller.error ? ['出錯'] : []),
		// As many as the 待決 bars: a question whose answer is sent counts only when something went wrong.
		...(pendingCount ? [`${pendingCount} 題待決`] : []),
		...(paneAgent ? agentWarnings(paneAgent) : [])
	]);
	/** The tab shows while the latest round has a review: a grant's, or any advisor settlement (#984); its count is what still needs the user (reviewTabCount). */
	const reviewSummary = $derived(controller.unattended.state === 'error' ? null : (controller.unattended.review ?? null));
	const tabs = $derived([
		{ id: 'transcript', label: '對話紀錄', count: null },
		{ id: 'voice', label: '語音', count: null },
		// A failed read keeps the tab, so a slow poll never throws the user off it.
		// The reports of the last 7 days sit under the review (D123), so they bring the tab too.
		...(reviewSummary?.state === 'ok' || reviewSummary?.state === 'error' || reports.length ? [{ id: 'review', label: '回顧', count: (reviewTabCount(controller, !takesAnswers(controller)) ?? 0) + reports.length } as const] : []),
		{ id: 'screen', label: '終端', count: null },
		{ id: 'ledger', label: '工作總表', count: controller.ledger.state === 'ok' ? controller.ledger.tickets.length : null },
		{ id: 'sent', label: '送出紀錄', count: messaging.sent[controller.id]?.length ?? null },
		{ id: 'preauth', label: '預先授權', count: null },
		...(agent ? [{ id: 'log', label: '操作紀錄', count: agentControl.logCount(agent.id) } as const] : [])
	] as const satisfies readonly { id: Tab; label: string; count: number | null }[]);
	$effect(() => {
		if (!tabs.some((entry) => entry.id === tab)) tab = 'transcript';
	});
	// Opening the target, the same one again too, shows it in the conversation. Only by its key:
	// the board's data refreshing hands over the same target as a new object, which must not pull
	// the user off the tab they chose.
	const targetKey = $derived(target?.key);
	$effect.pre(() => {
		void opens;
		if (targetKey) tab = 'transcript';
	});

	// A sent-log entry's 查看對話: the conversation tab, scrolled to the text it typed in. Another
	// controller's page looks for nothing.
	let sentLook = $state<SentLook | null>(null);
	// The ID as a value: each list the board reads hands over a new `controller`, for the same one too.
	const controllerId = $derived(controller.id);
	$effect.pre(() => {
		void controllerId;
		sentLook = null;
	});
	// A step to look for in this conversation (pd's or a task proposal's) shows its tab.
	$effect.pre(() => {
		if (pdLooking.target?.id === controller.id) tab = 'transcript';
	});
	function jump(look: SentLook) {
		sentLook = look;
		tab = 'transcript';
	}

	// Read when its tab opens, not with the page, and again at each opening: the file changes elsewhere.
	let preauth = $state<ControllerPreauth>();
	$effect(() => {
		if (tab !== 'preauth' || !preauth) return;
		untrack(() => void preauth!.opened());
	});
</script>

{#snippet before()}
	<UnattendedShortcut controllerId={controller.id} view={controller.unattended} />
{/snippet}

<VoiceHead
	title={controller.project}
	handle="@{lastSegment(controller.hcomName)}"
	closing={agentClosing.closing(controller.id)}
	waiting={pendingCount ? `${pendingCount} 題待決` : asks.length ? '等你回答' : null}
	onopen={() => (pendingCount ? onopen(questions[0]) : (tab = 'transcript'))}
/>
{#if folded}
	<ScreenBar status={controller.restartActivity ? 'working' : terminal === 'waiting' ? 'waiting' : terminal === 'unknown' ? 'unknown' : controller.status} text={restartActivityText(controller.restartActivity) ?? agyTerminalLabel(terminal) ?? STATUS_LABEL[controller.status]} name={lastSegment(controller.hcomName)} closing={agentClosing.closing(controller.id)} {warnings} bind:unfolded />
{/if}
{#if !folded || unfolded}
<ControllerHeader {controller} {tabMoves} usage={shown} {terminal} />

<!-- An ended controller (idle, or at work again with LAT off): no pane of LAT's own. Opened from the
     Herdr tab, the agent's own close below stands for this one. A delivered one Herdr does not list
     has its close here: the board looks for its client itself (#1008). -->
{#if controller.restartActivity && !agent}
	<p role="status">{restartActivityText(controller.restartActivity)}</p>
{:else if closableHere && !controller.restartActivity}
	<section class="controls" aria-label="操作">
		{#if confirmInactive === controller.id}
			<button type="button" class="danger" data-action="confirm-close" aria-busy={closingInactive} disabled={closingInactive} onclick={closeInactiveController}>{closingInactive ? '關閉中…' : '確認關閉'}</button>
			<button type="button" disabled={closingInactive} onclick={() => (confirmInactive = null)}>取消</button>
		{:else}
			<button type="button" data-action="close" disabled={testDevice.locks(controller.id)} onclick={() => (confirmInactive = controller.id)}>關閉</button>
		{/if}
	</section>
{:else if !controller.herdr && controller.status !== 'closed' && !agent}
	{#if idleAgent}
		<AgentClose agent={idleAgent} label="關閉" {before} />
	{:else}
		<p class="note">Herdr 的清單上找不到它的分頁，無法從這裡關閉。</p>
	{/if}
{:else if controller.herdr && !agent && idleAgent}
	<!-- A running controller: closed as on the Herdr tab, its HCOM link paused or resumed beside. -->
	<AgentClose agent={idleAgent} {before} />
{/if}

<!-- Another controller opened in the same place starts with no room left by this one's bars. -->
{#key controller.id}<PendingQuestions status={controller.status} answerable={takesAnswers(controller)} {questions} {onopen} />{/key}
<DelegatedCards {controller} />

{#if agent}
	<AgentClose {agent} {before} />
{/if}
{/if}

<RecordTabs {tabs} bind:tab ariaLabel="主控的紀錄" translateTab="transcript">
	{#snippet panel(id)}
		{#if id === 'transcript'}
			<Transcript {controller} folder={controller.workspace} {asks} {reports} questions={withAnswered(questions, answered)} {questionCards} {reportCard} {target} {opens} {onplaced} {onunplaced} {card} {copy} {sentLook} {onseen} onsentdone={() => (sentLook = null)} bind:usage />
		{:else if id === 'voice'}
			<VoicePanel active={tab === 'voice'} />
		{:else if id === 'review'}
			{#key controller.id}<ReviewPanel {controller} {questions} {reports} {onopen} />{/key}
		{:else if id === 'screen'}
			<ScreenPanel agentId={paneAgent?.id ?? controller.id} active={tab === 'screen'} unavailable={paneAgent?.inHerdr ? null : controller.eventWait ? EVENT_WAIT_REASON : controller.status === 'closed' ? SCREEN_CLOSED_TEXT : SCREEN_NOT_LISTED_TEXT} />
		{:else if id === 'ledger'}
			<LedgerTab {controller} active={tab === 'ledger'} />
		{:else if id === 'sent'}
			<SentLog {controller} onjump={jump} />
		{:else if id === 'preauth'}
			{#key controller.id}<ControllerPreauth bind:this={preauth} controller={controller.id} unattended={controller.unattended} />{/key}
		{:else if agent}
			<AgentLog {agent} />
		{/if}
	{/snippet}
</RecordTabs>

<style>
	.note {
		margin: 0;
		font-size: max(0.85rem, var(--min-font, 0px));
		color: var(--muted);
	}
</style>
