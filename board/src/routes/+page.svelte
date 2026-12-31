<script lang="ts">
	import PreviewBand from '#lib/components/PreviewBand.svelte';
	import { PREVIEW_MARK } from '#lib/board/preview.ts';
	// Wide: roster, inbox and content side by side, the roster foldable into a rail and both
	// column borders draggable. Narrow: the roster strip above the inbox, and one content screen
	// at a time once something is opened.
	import { copyNote } from '#lib/board/copy-note.svelte.ts';
	import { focusQuietly } from '#lib/board/quiet-focus.ts';
	import CopyNote from '#lib/components/CopyNote.svelte';
	import { askedTogether, askingNote, withAnswered } from '#lib/board/question-message.ts';
	import { issueTrackers } from '#lib/board/issue-trackers.svelte.ts';
	import { onMount, setContext, tick, untrack } from 'svelte';
	import { MediaQuery } from 'svelte/reactivity';
	import { afterNavigate, goto } from '$app/navigation';
	import { page } from '$app/state';
	import TriangleAlert from '@lucide/svelte/icons/triangle-alert';
	import PanelLeftClose from '@lucide/svelte/icons/panel-left-close';
	import Plus from '@lucide/svelte/icons/plus';
	import RefreshCw from '@lucide/svelte/icons/refresh-cw';
	import SettingsIcon from '@lucide/svelte/icons/settings';
	import type { InboxSort } from '#lib/board/inbox.ts';
	import { clock } from '#lib/board/clock.svelte.ts';
	import { LiveBoard } from '#lib/board/live.svelte.ts';
	import { answering } from '#lib/board/answering.svelte.ts';
	import { inboxView } from '#lib/board/inbox-view.ts';
	import { holdsUnsent } from '#lib/board/build-update.ts';
	import { AgentPages, depthIn, placeIn, samePlace, searchOf, tabIn, viewOf, withDepth, type Place } from '#lib/board/navigation.ts';
	import { Navigation } from '#lib/board/navigation.svelte.ts';
	import { nothingToShow, readLastScreen, sourcesRead, uncover, writeLastScreen } from '#lib/board/last-screen.ts';
	import { appearance } from '#lib/board/appearance.svelte.ts';
	import { voice } from '#lib/board/voice.svelte.ts';
	import { voiceCall } from '#lib/board/voice-call.svelte.ts';
	import { voiceStage } from '#lib/board/voice-stage.svelte.ts';
	import { folderName, lastSegment, shortName, workspaceFolders } from '#lib/board/agents.ts';
	import { launchLink, type LaunchCard } from '#lib/board/launch.ts';
	import { onLaunchPage, onTaskPage, onWorkspacePage, trustFrom, trustWaits } from '#lib/board/trust-confirm.ts';
	import { remember, remembered, type Column } from '#lib/board/prefs.ts';
	import { toasts } from '#lib/board/toasts.svelte.ts';
	import { FOCUS_GONE, FOCUS_WAIT_MS, focusIn, focusOf, pdFocusId, type PushFocus } from '#lib/board/push-focus.ts';
	import { onWorkerMessages } from '#lib/board/worker-messages.ts';
	import { RELINKING_TEXT } from '#lib/board/agent-actions.ts';
	import { agentControl, AGY_CONTROL_WAIT } from '#lib/board/agent-control.svelte.ts';
	import { everyController, type InboxItem, type KnownAgent } from '#lib/board/types.ts';
	import AgentInfo from '#lib/components/AgentInfo.svelte';
	import AgentList from '#lib/components/AgentList.svelte';
	import { agentClosing } from '#lib/board/agent-close.svelte.ts';
	import { askRows, type AskRow } from '#lib/board/ask-inbox.ts';
	import BoardAskCard from '#lib/components/BoardAskCard.svelte';
	import ClosedAgentInfo from '#lib/components/ClosedAgentInfo.svelte';
	import RecordedAgentInfo from '#lib/components/RecordedAgentInfo.svelte';
	import { recorded } from '#lib/board/recorded.svelte.ts';
	import ClosedAgents from '#lib/components/ClosedAgents.svelte';
	import CommandLine from '#lib/components/CommandLine.svelte';
	import type { LineClosed } from '#lib/board/closed-agents.ts';
	import ControllerPage from '#lib/components/ControllerPage.svelte';
	import Inbox from '#lib/components/Inbox.svelte';
	import { screenView } from '#lib/board/screen-view.svelte.ts';
	import { OPEN_TASK_CONTEXT } from '#lib/components/EventTaskLink.svelte';
	import { OPEN_ITEM_CONTEXT } from '#lib/components/VoicePanel.svelte';
	import { BACK_CONTEXT } from '#lib/board/back-context.ts';
	import ItemContent from '#lib/components/ItemContent.svelte';
	import NewController from '#lib/components/NewController.svelte';
	import PdPending from '#lib/components/PdPending.svelte';
	import TaskProposals from '#lib/components/TaskProposals.svelte';
	import FolderTrustConfirm from '#lib/components/FolderTrustConfirm.svelte';
	import { WIDE_QUERY } from '#lib/board/floating-box.svelte.ts';
	import { pdLooking } from '#lib/board/pd-look.svelte.ts';
	import { proposerPlace } from '#lib/board/proposer-look.ts';
	import type { PendingProposal } from '#lib/board/task-proposals.ts';
	import type { PdLook } from '#lib/board/transcript.ts';
	import { pdNotice, type PdRequest } from '#lib/board/pd.ts';
	import QuotaList from '#lib/components/QuotaList.svelte';
	import ResourceList from '#lib/components/ResourceList.svelte';
	import AutomationForm from '#lib/components/AutomationForm.svelte';
	import AutomationList from '#lib/components/AutomationList.svelte';
	import AutomationTask from '#lib/components/AutomationTask.svelte';
	import EventTask from '#lib/components/EventTask.svelte';
	import EventTaskList from '#lib/components/EventTaskList.svelte';
	import { isEventView } from '#lib/board/event-task-view.ts';
	import { EVENT_UNCHANGEABLE, isWaiting } from '#lib/board/event-tasks.ts';
	import AlertCard from '#lib/components/AlertCard.svelte';
	import AskAlertCard from '#lib/components/AskAlertCard.svelte';
	import type { AutomationAlert } from '#lib/board/alerts.ts';
	import Roster from '#lib/components/Roster.svelte';
	import RosterRail from '#lib/components/RosterRail.svelte';
	import Settings from '#lib/components/Settings.svelte';
	import { demoPages } from '#lib/board/demo-pages.svelte.ts';
	import DemoList from '#lib/components/DemoList.svelte';
	import ResidentList from '#lib/components/ResidentList.svelte';
	import ResidentLine from '#lib/components/ResidentLine.svelte';
	import ResidentPage from '#lib/components/ResidentPage.svelte';
	import { wantsYou } from '#lib/board/residents.ts';
	import DemoDetail from '#lib/components/DemoDetail.svelte';
	import UnattendedDrawer from '#lib/components/UnattendedDrawer.svelte';
	import Toasts from '#lib/components/Toasts.svelte';
	import DirectKept from '#lib/components/DirectKept.svelte';
	import DockKeys from '#lib/components/DockKeys.svelte';
	import { keyboardUp } from '#lib/board/keyboard.ts';
	import { pageUnderCovers } from '#lib/board/page-keys.ts';
	import FlaskConical from '@lucide/svelte/icons/flask-conical';
	import { testDevice } from '#lib/board/test-device.svelte.ts';
	import { TEST_DEVICE_RULE } from '#lib/board/test-device.ts';

	let { data } = $props();
	// svelte-ignore state_referenced_locally
	setContext(AGY_CONTROL_WAIT, data.agyControlWait);

	// Set before anything below reads it, on the server too (each render sets its own).
	// svelte-ignore state_referenced_locally
	testDevice.set(data.testDevice);

	// svelte-ignore state_referenced_locally
	const board = new LiveBoard(data.snapshot, data.pd, data.automation, data.alerts);
	// A new build waits while a question in the inbox has an answer begun (see build-update.ts).
	onMount(() => holdsUnsent(() => answering.holdsDraft(board.snapshot.inbox.map((item) => item.key))));
	// The notice times read the board's calendar day.
	$effect.pre(() => {
		clock.timeZone = board.snapshot.closed.timeZone;
	});
	onMount(() => clock.run());
	// On a wide screen the board is fixed to the window and only its blocks scroll. Anything that
	// sticks out past the window (a menu, a banner, a block grown by zoom) lets scrollIntoView move
	// the page itself, even with its overflow hidden: put it back. A phone scrolls as a whole by design.
	onMount(() => {
		const wide = matchMedia('(min-width: 761px)');
		const keepPut = () => {
			const page = document.scrollingElement;
			if (wide.matches && page && (page.scrollTop || page.scrollLeft)) page.scrollTo(0, 0);
		};
		addEventListener('scroll', keepPut, { passive: true });
		return () => removeEventListener('scroll', keepPut);
	});
	onMount(() => {
		const close = board.connect();
		// A reload of the page also re-reads every source, like the refresh button.
		void board.refresh();
		return close;
	});

	// A launch of a test device makes it the owner of the agent once that runs: each new snapshot
	// may bring one. Only the revision is followed: reload reads and replaces the view, which must
	// not start it again.
	$effect(() => {
		void board.snapshot.revision;
		untrack(() => {
			if (testDevice.view) void testDevice.reload();
		});
	});
	const testUntil = $derived(
		testDevice.view &&
			new Date(testDevice.view.expiresAt).toLocaleTimeString('zh-TW', { timeZone: clock.timeZone, hour: '2-digit', minute: '2-digit', hour12: false })
	);

	const SORT_KEY = 'lat-board-inbox-sort';
	let sort = $state<InboxSort>('time');
	onMount(() => {
		sort = remembered(SORT_KEY, ['time', 'project'], 'time');
	});
	let showArchive = $state(false);

	onMount(() => appearance.restore());
	onMount(() => voice.restore());
	let settings: Settings;
	// A demo page's 分享 button opens the board at the 示意頁 tab with that demo selected
	// (`/?demo-share=<name>`, navigation.ts reads it like `?demo=<name>`). The list of demos is read
	// at the start, for the tab's count, and again each time the tab or one of its demos is shown.
	onMount(() => void demoPages.load());
	const openDemo = (name: string) => navigation.go({ kind: 'demo', name }, true);

	/** Drag a column's right border. Only a real move changes the width, so a double click is free to reset it. */
	function drag(event: PointerEvent, column: Column) {
		if (event.button !== 0) return;
		const handle = event.currentTarget as HTMLElement;
		const pane = handle.previousElementSibling as HTMLElement;
		const startX = event.clientX;
		const startWidth = pane.getBoundingClientRect().width;
		let asked: number | undefined;
		const move = (moved: PointerEvent) => {
			asked = appearance.showWidth(column, startWidth + moved.clientX - startX);
		};
		const end = () => {
			handle.removeEventListener('pointermove', move);
			if (asked === undefined) return;
			// A narrow window caps the column below its upper limit; remember what is shown, not
			// a width that would only appear once the window is wider.
			appearance.setWidth(column, Math.min(asked, Math.floor(pane.getBoundingClientRect().width)));
		};
		handle.setPointerCapture(event.pointerId);
		handle.addEventListener('pointermove', move);
		handle.addEventListener('lostpointercapture', end, { once: true });
	}

	function setSort(next: InboxSort) {
		sort = next;
		showArchive = false;
		remember(SORT_KEY, next);
	}

	const controllers = $derived(board.snapshot.controllers);
	// Missing from a server from before #689.
	const launching = $derived(board.snapshot.launching ?? []);
	/** What waits for a folder-trust answer (#941), for the roster's and the lists' yellow marks. */
	const trustWaiting = $derived(trustWaits(board.trust));
	/** Questions the new-controller page shows that no roster launch card marks: 新建 is marked instead. */
	const trustUnmarked = $derived(
		trustFrom(board.trust, onLaunchPage).some(({ origin }) => origin.kind !== 'controller' || !launching.some((card) => card.id === origin.launchId))
	);
	const inbox = $derived(board.snapshot.inbox);
	const agents = $derived(board.snapshot.agents);
	/** The board asks as inbox rows: those not ended are in the inbox, the ended ones among the processed. */
	const askList = $derived(askRows(board.snapshot.asks, agents));
	const openAsks = $derived(askList.filter((row) => row.open));
	const endedAsks = $derived(askList.filter((row) => !row.open));
	const processedCount = $derived(board.snapshot.processedCount + endedAsks.length);
	const workspaces = $derived(board.snapshot.workspaces);
	const closed = $derived(board.snapshot.closed);
	/** Every pending/unread count and what the inbox lists, from one place (inbox-view.ts). */
	const inboxState = $derived(inboxView(inbox, controllers, answering));
	const listedInbox = $derived(inboxState.listed);
	const rosterControllers = $derived(inboxState.controllers);

	/** Items as they were when opened on this page, so going back shows one that has left the inbox since. */
	const kept = new Map<string, InboxItem>();
	/** Which agent page is shown, and the agents this page saw in Herdr (#869). */
	const agentPages = new AgentPages();
	$effect.pre(() => agentPages.see(agents));
	/** The processed items loaded, without a report marked unread since: it is back in the inbox. */
	const processed = $derived(
		typeof board.archive === 'object'
			? (board.archive?.items ?? []).filter((entry) => !inbox.some((listed) => listed.key === entry.key && listed.kind === 'report' && listed.readAt === null))
			: []
	);
	/** The answered questions of the controller whose conversation is shown. */
	const answered = $derived(board.answered.questions);
	const known = $derived([...inbox, ...processed, ...answered]);
	/** A conversation an automation run recorded (#857). */
	const recordedAt = (sessionId: string) => recorded.at(sessionId, board.automation.tasks);
	const viewAt = (place: Place) =>
		viewOf(place, { kept, items: known, controllers, agents, closed: closed.agents, asks: board.snapshot.asks, recorded: (id) => recordedAt(id) !== null, left: agentPages.left, workspaces });

	let detail: HTMLElement;
	/** The screen shown and the browser's history. The middle column's list is in the address too,
	 *  so the server draws the right one at first. The browser starts from the real address: under
	 *  shallow routing page.url stays at the last full load, so a remount (HMR) would otherwise
	 *  open a stale screen. The server has only page.url. */
	const navigation = new Navigation(
		{
			browser: {
				search: () => location.search,
				pathname: () => location.pathname,
				state: () => history.state,
				// An entry from before the board kept its own has it in page.state alone.
				depth: () => depthIn(history.state) ?? page.state.depth,
				replaceState: (state, url) => history.replaceState(state, '', url),
				back: (steps) => history.go(-steps),
				write: async (url, replace, depth) => {
					await goto(url, { shallow: true, replace, state: { depth }, persistState: true });
					history.replaceState(withDepth(history.state, depth), '');
				},
				scrollY: () => window.scrollY
			},
			last: {
				read: readLastScreen,
				write: writeLastScreen,
				gone: (place) => nothingToShow(place, viewAt(place), { tasks: board.automation.tasks, alerts: board.alerts.alerts }),
				sure: (place) => sourcesRead(place, { errors: board.snapshot.errors, controllers, broken: board.automation.broken })
			},
			viewAt,
			archive: board,
			showing(next) {
				if (next?.kind === 'item') {
					lost = null;
					locate(controllers.some((candidate) => candidate.id === next.item.controllerId));
				} else locate(false);
			},
			shown(next, scrollY) {
				detail.scrollTop = 0;
				askScreenShown = true;
				// On a phone the button that was just pressed is hidden now; keep the keyboard on screen.
				if (next !== null) detail.focus({ preventScroll: true });
				window.scrollTo(0, scrollY);
			}
		},
		{
			view: viewAt(typeof location !== 'undefined' ? placeIn(new URLSearchParams(location.search)) : placeIn(page.url.searchParams)),
			middle: tabIn(page.url.searchParams) ?? 'inbox'
		}
	);
	// The folded status card's "←" on a phone does what the top bar's does.
	setContext(BACK_CONTEXT, () => navigation.back());
	setContext(OPEN_TASK_CONTEXT, (id: string) => openTask(id));
	setContext(OPEN_ITEM_CONTEXT, (key: string) => {
		const item = inbox.find((entry) => entry.key === key);
		if (item) openItem(item);
		else navigation.go({ kind: 'item', key });
	});
	onMount(() => navigation.restoreMiddle());
	/** The item a notification opened this page at (`?focus=…&id=…`, static/pd-sw.js), read before
	 *  the address is rewritten. Shown, it leaves the address, so a reload does not open it again. */
	const launchFocus = typeof location !== 'undefined' ? focusIn(new URLSearchParams(location.search)) : null;
	onMount(() => {
		if (!launchFocus) return;
		const search = new URLSearchParams(location.search);
		if (search.has('focus')) {
			search.delete('focus');
			search.delete('id');
			history.replaceState(history.state, '', `${location.pathname}${search.size ? `?${search}` : ''}`);
		}
		want(launchFocus);
	});
	onMount(pageUnderCovers);
	/** Done once the first screen is in the history. */
	let entered = () => {};
	const firstShown = new Promise<void>((resolve) => (entered = resolve));
	afterNavigate(({ type }) => {
		if (type !== 'enter') return entered();
		navigation.enter();
		void navigation.settled().then(uncover).then(entered);
	});
	onMount(() => {
		const popped = (event: PopStateEvent) => navigation.popped(event.state);
		addEventListener('popstate', popped);
		return () => removeEventListener('popstate', popped);
	});
	/** The screen shown. A controller page whose controller has since left the roster (it deactivated
	 *  LAT) turns in place into its session's agent page while an agent of it exists (#868). */
	const view = $derived.by(() => {
		const shown = navigation.view;
		if (shown?.kind !== 'controller') return shown;
		const fallback = viewAt(shown);
		return fallback?.kind === 'agent' ? fallback : shown;
	});
	const demoName = $derived(view?.kind === 'demo' ? view.name : null);
	let demosShown = false;
	$effect(() => {
		const on = middle === 'demos' || demoName !== null;
		if (on && !demosShown) untrack(() => void demoPages.load());
		demosShown = on;
	});
	// An agent the page knows nothing of may be one an older automation run recorded (#857): ask the
	// board, and show its page once it says so.
	$effect(() => {
		if (view?.kind !== 'missing' || view.what !== 'agent') return;
		const place = navigation.addressed();
		if (place?.kind !== 'agent') return;
		untrack(() =>
			void recorded.lookUp(place.id).then((found) => {
				if (found && samePlace(place, navigation.addressed())) void navigation.restore(place);
			})
		);
	});
	const middle = $derived(navigation.middle);

	// The archive is fetched when its view is open, and again with every new snapshot: a report may
	// have moved into it. A fetch that failed is retried only with its button.
	$effect(() => {
		void board.snapshot;
		if (showArchive && untrack(() => board.archive) !== 'failed') void board.loadArchive();
	});

	/** The pd requests waiting, in the window's title too while there are any. */
	const pdWaiting = $derived(board.pd?.snapshot.ok ? board.pd.snapshot.requests.length : 0);
	const pdTrouble = $derived(board.pd ? pdNotice(board.pd.snapshot) : null);
	/** The 任務提案 waiting for the user's passkey: counted in the window's title with pd's. */
	const proposalsWaiting = $derived(board.proposals?.proposals.length ?? 0);
	$effect(() => {
		const waiting = pdWaiting + proposalsWaiting;
		document.title = (waiting ? `(${waiting}) ` : '') + (data.preview ? `${PREVIEW_MARK} · ` : '') + 'LAT 看板';
	});
	let taskProposals = $state<ReturnType<typeof TaskProposals>>();
	/** Whether the proposal window is open rather than folded to its badge. */
	let proposalsOpen = $state(true);
	let proposalsBanner = $state<HTMLElement>();
	let pdPending = $state<ReturnType<typeof PdPending>>();
	/** Whether the pd window is open rather than folded to its badge. */
	let pdOpen = $state(true);
	let pdBanner = $state<HTMLElement>();
	/** Who asked for a pd request, as the board knows them by HCOM name: a roster controller, else a
	 *  Herdr agent; both are opened at their conversation by the same session ID. */
	function pdCaller(item: PdRequest): { place: Place; id: string } | null {
		const name = item.callerInfo?.name ?? item.caller;
		const controller = controllers.find((candidate) => candidate.hcomName === name);
		if (controller) return { place: { kind: 'controller', id: controller.id }, id: controller.id };
		const id = agents.find((candidate) => candidate.hcomName === name && candidate.id)?.id;
		return id ? { place: { kind: 'agent', id }, id } : null;
	}
	/** Open a conversation and then ask it for a step: opening a screen, the open one too, starts it at
	 *  its top, which would undo a scroll to the step made before. */
	async function lookAt(place: Place, step: PdLook) {
		navigation.go(place);
		await navigation.settled();
		pdLooking.look(step);
	}
	/** 查看對話: the caller's conversation at the request's `pd run`, from when pd says it was made. A
	 *  phone folds the sheet, which would cover it. */
	function lookAtCaller(item: PdRequest) {
		const caller = pdCaller(item);
		if (!caller || !board.pd) return;
		void lookAt(caller.place, { id: caller.id, at: board.pd.at - item.waiting * 1000, command: item.command, unsure: !item.callerInfo?.verified });
		if (!matchMedia('(min-width: 761px)').matches) pdOpen = false;
	}
	const proposerAt = (proposal: PendingProposal) => proposerPlace(proposal.proposer, { controllers, agents, closed: closed.agents });
	/** A proposer's conversation at the step that sent the proposal; the proposal stays as it is.
	 *  A phone folds the sheet, as for pd's. */
	function lookAtProposer(proposal: PendingProposal) {
		const found = proposerAt(proposal);
		if (!found) return;
		void lookAt(found.place, { id: found.id, at: Date.parse(proposal.createdAt), command: null, unsure: found.unsure });
		if (!matchMedia(WIDE_QUERY).matches) proposalsOpen = false;
	}

	/** The item a notification is about, until the page has shown it or found it no longer waiting:
	 *  a page just opened (or one whose list is a moment behind the push) waits a few seconds for it
	 *  to arrive (`late` once that is over). */
	let wanted = $state.raw<{ focus: PushFocus; late: boolean } | null>(null);
	/** The demo share request a notification opened, marked in the 待辦 list. */
	let focusedShare = $state<string | null>(null);
	function want(focus: PushFocus) {
		const asked = { focus, late: false };
		wanted = asked;
		setTimeout(() => {
			if (wanted === asked) wanted = { focus, late: true };
		}, FOCUS_WAIT_MS);
		focusedShare = null;
		if (focus.kind !== 'demo-share') return;
		// The requests are on the 待辦 list itself, not under 已處理.
		showArchive = false;
		navigation.setMiddle('inbox');
		// A phone shows the list only with no content screen over it.
		if (phone.current && navigation.view !== null) navigation.go(null);
	}
	$effect(() => {
		const asked = wanted;
		if (!asked) return;
		const { kind, id } = asked.focus;
		const found =
			kind === 'task-proposal'
				? !!board.proposals?.proposals.some((proposal) => proposal.id === id)
				: kind === 'pd'
					? !!(board.pd?.snapshot.ok && board.pd.snapshot.requests.some((request) => pdFocusId(request) === id))
					: board.snapshot.demoShareRequests.some((share) => share.name === id);
		if (!found && !asked.late) return;
		wanted = null;
		const gone = () => toasts.show('failed', FOCUS_GONE[kind]);
		if (!found) {
			gone();
			return;
		}
		// The other window, which floats over the same place (and both over the 待辦 list), folds to
		// its badge so nothing covers the item.
		untrack(() => {
			if (kind !== 'pd') pdOpen = false;
			if (kind !== 'task-proposal') proposalsOpen = false;
			// A window may still list one decided here a moment ago, and not show it as waiting.
			if (kind === 'task-proposal') void taskProposals?.focus(id).then((shown) => shown || gone());
			else if (kind === 'pd') void pdPending?.focus(id).then((shown) => shown || gone());
			else void showShare(id);
		});
	});
	async function showShare(name: string) {
		focusedShare = name;
		await navigation.settled();
		await tick();
		document.querySelector(`[data-share-request="${CSS.escape(name)}"]`)?.scrollIntoView({ block: 'center' });
	}

	const openKey = $derived(view?.kind === 'item' ? view.item.key : null);
	const listed = $derived(known.some((item) => item.key === openKey));
	const item = $derived.by(() => {
		if (view?.kind !== 'item') return undefined;
		return known.find((candidate) => candidate.key === openKey) ?? view.item;
	});
	const controllerId = $derived(view?.kind === 'controller' ? view.id : item?.controllerId);
	/** The open agent of the Herdr 分頁; undefined once Herdr no longer lists it. */
	const agentId = $derived(view?.kind === 'agent' ? view.id : null);
	// What is said in a call is about the page open here.
	$effect(() => voiceCall.opens(controllerId ?? agentId));
	/** The item the agent's page has open, as the board's data has it now, so an answer or a read
	 *  shows on it too; as it was opened once the data no longer has it. */
	const agentItem = $derived.by(() => {
		const key = view?.kind === 'agent' ? view.item : undefined;
		return key === undefined ? null : (known.find((candidate) => candidate.key === key) ?? kept.get(key) ?? null);
	});
	/** The open agent's board asks, oldest first: still shown once it left Herdr's list, so a timed-out
	 *  one can be answered there and read Agent 已不在 after. */
	const agentAsks = $derived(agentId === null ? [] : board.snapshot.asks.filter((ask) => ask.sessionId === agentId));
	/** The controllers of the Herdr tab and the command line: the roster's, and the bound ones off it. */
	const herdrControllers = $derived(everyController(board.snapshot));
	/** The open agent's page: where it is found and what it shows (navigation.ts). Once 接回 brings a
	 *  closed one back to Herdr, its page is the agent's again. */
	const agentPage = $derived(
		agentId === null
			? null
			: agentPages.pageOf(agentId, {
					agents,
					agentControllers: herdrControllers,
					closed: closed.agents,
					asks: board.snapshot.asks,
					recorded: recordedAt,
					relinking: (id) => !!agentControl.relinking[id]
				})
	);
	/** The open agent while Herdr lists it. */
	const agent = $derived(agentPage?.source === 'live' || agentPage?.source === 'controller' ? agentPage.agent : undefined);
	/** The open agent as the controller it is, while Herdr lists it: its page is the controller's. */
	const agentController = $derived(agentPage?.source === 'controller' ? agentPage.controller : undefined);
	/** The closed agent's page shown: the 已關閉 section's, or one this page saw leave. */
	const shownClosed = $derived(agentPage?.source === 'closed' || agentPage?.source === 'left' ? agentPage.agent : undefined);
	/** The name shown for a closed agent without an HCOM name: its Herdr tab's title, as this page saw it. */
	const leftName = $derived(agentPage?.source === 'left' ? agentPage.agent.name : undefined);
	/** The workspace whose new-agent form is open; null when none is. */
	const newIn = $derived(view?.kind === 'new-agent' ? view.workspace : null);
	/** That form's workspace, with the folders its agents work in; undefined once Herdr no longer lists it. */
	const newTarget = $derived.by(() => {
		const workspace = workspaces.find((candidate) => candidate.id === newIn);
		if (!workspace) return undefined;
		const own = agents.filter((candidate) => candidate.inHerdr && candidate.herdr.workspace === workspace.id);
		return { workspace: workspace.id, label: workspace.label, folders: workspaceFolders(own) };
	});
	// A new object or unrelated activity must not reload the answered history.
	const answeredKey = $derived.by(() => {
		const id = controllerId ?? agentController?.id;
		return JSON.stringify([id, board.snapshot.inbox.filter((item) => item.kind === 'question' && item.controllerId === id)
			.map((item) => item.kind === 'question' ? [item.question.id, item.question.revision, item.question.status] : [])]);
	});
	$effect(() => {
		const [id] = JSON.parse(answeredKey);
		if (id) untrack(() => void board.loadAnswered(id));
	});

	/** The question whose asking message is not found in its conversation, or the conversation
	 *  cannot be read, at this opening: it is shown as if no message had asked it. */
	let lost = $state<string | null>(null);

	// Undefined for an archived report whose controller has left the roster.
	const controller = $derived(controllers.find((candidate) => candidate.id === controllerId));
	/** The agent Herdr runs the open controller's session in, for every page that shows the controller. */
	const controllerAgent = $derived(
		controllerId === undefined ? undefined : agents.find((candidate): candidate is KnownAgent => candidate.inHerdr && candidate.id === controllerId)
	);
	/** Whose content is open: shown in the fixed bar on a phone. */
	const owner = $derived(
		view?.kind === 'item' ? item : controller && { project: controller.project, hcomName: controller.hcomName }
	);

	/** The command line's height, kept clear at the end of a phone's page. */
	let dockHeight = $state(0);
	/** The folder box of a launch form has the focus: the command line keeps out of its way. */
	let folderFocused = $state(false);
	/** How far the on-screen keyboard reaches over the page; the phone's command line sits above it. */
	let keyboard = $state(0);
	/** Whether it is up at all, wherever the visible part of the page has moved to. */
	let keyboardShown = $state(false);
	/** A phone's command line, fixed above the keyboard, would cover a box being typed in elsewhere on
	 *  the page: while one has the focus with the keyboard up the line steps aside, and comes back when
	 *  the focus leaves the box or the keyboard goes down. */
	const phone = new MediaQuery('(max-width: 760px)', false);
	let typingElsewhere = $state(false);
	onMount(() => {
		// Read once the focus has settled: a focused element removed while the page updates moves the
		// focus away in the middle of that update, where no state may change.
		const follow = () =>
			queueMicrotask(() => {
				const at = document.activeElement;
				typingElsewhere = at instanceof HTMLElement && at.closest('.dock') === null && typesText(at);
			});
		document.addEventListener('focusin', follow);
		document.addEventListener('focusout', follow);
		return () => {
			document.removeEventListener('focusin', follow);
			document.removeEventListener('focusout', follow);
		};
	});
	/** Inputs a phone opens no keyboard for. */
	const NO_KEYBOARD = new Set(['button', 'checkbox', 'color', 'file', 'hidden', 'image', 'radio', 'range', 'reset', 'submit']);
	/** Whether the focus in this element brings up the on-screen keyboard. */
	function typesText(element: HTMLElement) {
		if (element instanceof HTMLInputElement) return !NO_KEYBOARD.has(element.type);
		return element instanceof HTMLTextAreaElement || element.isContentEditable;
	}
	onMount(() => {
		const viewport = window.visualViewport;
		if (!viewport) return;
		const place = () => {
			keyboard = Math.max(0, Math.round(window.innerHeight - viewport.height - viewport.offsetTop));
			keyboardShown = keyboardUp(window.innerHeight, viewport);
		};
		viewport.addEventListener('resize', place);
		viewport.addEventListener('scroll', place);
		place();
		return () => {
			viewport.removeEventListener('resize', place);
			viewport.removeEventListener('scroll', place);
		};
	});
	/** Set while an opened report, or a question's asking message, is being found in its
	 *  conversation: a copy of its card covers the content where it will be, so the page never
	 *  shows its top first. A question's copy is answered as its card is: both draw the same draft
	 *  and the same sending (answering.svelte.ts), so either goes on where the other was. */
	let locating = $state(false);
	/** What the asking message says above its tag line, when the card will show it: on the first of
	 *  the cards that message asked. */
	const noteAbove = $derived.by(() => {
		if (!locating || item?.kind !== 'question' || !item.askedIn) return '';
		const answered = board.answered.questions.filter((entry) => entry.controllerId === item.controllerId);
		return askedTogether(item, withAnswered(inbox, answered))[0]?.key === item.key ? askingNote(item.askedIn.message) : '';
	});
	/** The box showing that copy. */
	let copy = $state<HTMLElement | null>(null);
	let locateTimer: ReturnType<typeof setTimeout> | undefined;
	function locate(on: boolean) {
		clearTimeout(locateTimer);
		clearTimeout(pressTimer);
		locating = on;
		pressed = composing = placedMeanwhile = false;
		if (on) copyNote.open = false;
		if (on) locateTimer = setTimeout(expire, 8_000);
	}
	/** Taken away after a while anyway, so it can never stay; a question still to be answered is
	 *  kept, as there is no other card to answer it on yet. */
	function expire() {
		if (item?.kind === 'question' && item.unsent && listed && controller) locateTimer = setTimeout(expire, 8_000);
		else locate(false);
	}
	/** A press or an input method's composition under way in the copy, which would be lost with it:
	 *  the card takes its place right after. */
	let pressed = false;
	let composing = false;
	let placedMeanwhile = false;
	let pressTimer: ReturnType<typeof setTimeout> | undefined;
	function press() {
		pressed = true;
		clearTimeout(pressTimer);
		for (const type of ['pointerup', 'pointercancel']) addEventListener(type, release, { capture: true, once: true });
		// A press whose end is never told, as one on a text box's scrollbar, does not keep the copy.
		pressTimer = setTimeout(release, 1_000);
	}
	function release() {
		if (!pressed) return;
		clearTimeout(pressTimer);
		// After the click the press ends in.
		pressTimer = setTimeout(() => {
			pressed = false;
			if (placedMeanwhile) placed();
		});
	}
	function composed() {
		composing = false;
		setTimeout(() => placedMeanwhile && placed());
	}
	/** The card is in its place: the copy goes, the box or option focused in it stays focused, and
	 *  each text box's cursor stays where it was. */
	function placed() {
		if (!locating) return;
		if (pressed || composing) {
			placedMeanwhile = true;
			return;
		}
		const controlsIn = (root?: Element | null) => [...(root?.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>('input, textarea') ?? [])];
		const key = item?.key;
		// Each text box's selection, focused or not: spoken text goes in there, the focus on the mic.
		const was = controlsIn(copy).map((control) => ({
			focused: control === document.activeElement,
			// Set while spoken text went in: the focus brings up no phone's keyboard.
			quiet: control.inputMode === 'none',
			caret: control instanceof HTMLTextAreaElement ? ([control.selectionStart, control.selectionEnd, control.selectionDirection] as const) : null
		}));
		locate(false);
		if (key === undefined || item?.kind !== 'question') return;
		void tick().then(() => {
			const now = controlsIn(detail.querySelector(`[data-content="${CSS.escape(key)}"]`));
			for (const [at, { focused, quiet, caret }] of was.entries()) {
				const control = now[at];
				if (focused && control) (quiet ? focusQuietly(control) : control.focus.bind(control))({ preventScroll: true });
				if (caret && control instanceof HTMLTextAreaElement) control.setSelectionRange(...caret);
			}
		});
	}

	function openItem(next: InboxItem, fromList = false) {
		kept.set(next.key, next);
		navigation.go({ kind: 'item', key: next.key }, fromList);
		readOnClick(next);
	}
	/** An item opened from the page of a controller's agent stays on that page, shown in place. */
	function openInAgent(next: InboxItem) {
		if (agentId === null) return;
		kept.set(next.key, next);
		navigation.go({ kind: 'agent', id: agentId, item: next.key });
		readOnClick(next);
	}
	/** Clicking an unread inbox report reads it at once, so it leaves the inbox list right away; its
	 *  content stays open. Only the click does: a report marked unread while open stays unread. A
	 *  report seen for a while in a conversation is read too; see seen-reports.ts. */
	function readOnClick(next: InboxItem) {
		const listed = inbox.find((entry) => entry.key === next.key);
		// A test device leaves read marks to the user.
		if (listed?.kind === 'report' && listed.readAt === null && !listed.archived && !testDevice.view) {
			board.mark(listed.key, true).catch(() => toasts.readFailed('沒有標為已讀，請重新點開再試一次。'));
		}
	}
	/** The ask whose card the screen being opened scrolls to, and whether that screen is shown (it
	 *  starts at the top, so the card is scrolled to after). Dropped after a few seconds, so a card
	 *  that never comes does not pull a later visit. */
	let askToShow = $state<string | null>(null);
	let askScreenShown = $state(false);
	let askTimer: ReturnType<typeof setTimeout> | undefined;
	/** A permission ask of a controller opens the controller's page; every other ask opens its agent's. */
	function openAsk(row: AskRow) {
		const owner = row.ask.kind === 'permission' ? controllers.find((entry) => entry.id === row.ask.sessionId) : undefined;
		askToShow = row.ask.id;
		askScreenShown = false;
		clearTimeout(askTimer);
		askTimer = setTimeout(() => (askToShow = null), 5_000);
		navigation.go(owner ? { kind: 'controller', id: owner.id } : { kind: 'agent', id: row.ask.sessionId });
	}
	$effect(() => {
		if (askToShow === null || !askScreenShown) return;
		void board.snapshot.asks;
		const card = detail?.querySelector(`[data-ask="${CSS.escape(askToShow)}"]`);
		if (!card) return;
		// The page may be on its operation record, which hides the card: back to the conversation first.
		const reveal = card.closest('[hidden]') ? detail.querySelector<HTMLElement>('[data-tab="transcript"]') : null;
		reveal?.click();
		askToShow = null;
		void tick().then(() => card.scrollIntoView({ block: 'center' }));
	});
	const openController = (id: string) => navigation.go({ kind: 'controller', id });
	function scrollToTop() {
		detail.scrollTop = 0;
		window.scrollTo(0, 0);
	}
	/** The phone's top-bar title: from an item it opens the controller's page; on that page it only
	 *  scrolls back to the top, so there is no new history entry. */
	function tapTitle() {
		if (!controller) return;
		if (view?.kind !== 'controller') return openController(controller.id);
		scrollToTop();
	}
	const openLaunch = () => navigation.go({ kind: 'launch' });
	const openAgent = (id: string) => navigation.go({ kind: 'agent', id });
	let commandLine = $state<CommandLine>();
	let dockKeys = $state<DockKeys>();
	/** The 按鍵面板 holds the on-screen keyboard's place (DockKeys.svelte): the page ends where the dock's
	 *  top was then, worked out from the keyboard alone, which the dock's own height follows a frame late. */
	let dockHeld = $state(0);
	let heldDock = $state(0);
	/** Held on until the dock's measured height has caught up with the keyboard, or for a moment. */
	let pageHeld = $state(false);
	let heldTimer: ReturnType<typeof setTimeout> | undefined;
	$effect(() => {
		if (dockHeld <= 0) return;
		heldDock = untrack(() => dockHeight) + dockHeld;
		pageHeld = true;
	});
	$effect(() => {
		if (dockHeld > 0 || !pageHeld) return;
		if (Math.abs(dockHeight - (heldDock - keyboard)) <= 1) {
			pageHeld = false;
			return;
		}
		clearTimeout(heldTimer);
		heldTimer = setTimeout(() => (pageHeld = dockHeld > 0), 300);
		return () => clearTimeout(heldTimer);
	});
	/** How far the 終端分頁, kept at its least height, reaches under the dock: while the keyboard is up
	 *  there is not room for it all. */
	function screenShort() {
		const detail = document.querySelector<HTMLElement>('.page.screen-open .detail');
		return detail ? Math.max(0, detail.scrollHeight - detail.clientHeight) : 0;
	}
	const lineTarget = $derived(controller ?? agentController);
	const lineAgent = $derived(view?.kind === 'agent' && !agentController ? agent : undefined);
	const lineClosed = $derived.by((): LineClosed | undefined => {
		if (view?.kind !== 'agent' || !shownClosed) return undefined;
		const { id, client, folder, controller } = shownClosed;
		const line = { id, client, folder, controller, hcomName: shownClosed.hcomName ?? leftName ?? '' };
		return 'left' in shownClosed ? { ...line, listed: false } : { ...line, listed: true, eventWait: shownClosed.eventWait, resume: shownClosed.resume };
	});
	const lineAway = $derived(folderFocused || (phone.current && typingElsewhere && keyboard > 0));
	/** Where 直打's unsent text of this agent is shown. */
	function keptPage(id: string) {
		const found = agents.find((candidate) => candidate.id === id);
		const place = found || closed.agents.some((candidate) => candidate.id === id) ? ({ kind: 'agent', id } as const) : controllers.some((candidate) => candidate.id === id) ? ({ kind: 'controller', id } as const) : null;
		if (!place) return null;
		const hcomName = (found ?? closed.agents.find((candidate) => candidate.id === id) ?? controllers.find((candidate) => candidate.id === id))?.hcomName;
		return { name: hcomName ? `@${lastSegment(hcomName)}` : (found?.name ?? ''), href: searchOf(place), open: () => navigation.go(place) };
	}
	/** The roster's starting mark or card: the launched agent's own page once the board can find it
	 *  (listed in Herdr under the launch's HCOM name), until then the new-controller page. */
	function openLaunchCard(card: LaunchCard) {
		const link = launchLink({ ...card, controllerId: null }, [], controllers, agents);
		if (link?.kind === 'agent') openAgent(link.id);
		else openLaunch();
	}
	const openNewAgent = (workspace: string) => navigation.go({ kind: 'new-agent', workspace });

	/** The task the 自動化 page or edit form shows; undefined once it is gone, and for a new one. */
	const taskId = $derived(view?.kind === 'automation' || view?.kind === 'automation-edit' ? view.id : null);
	const taskView = $derived(taskId === null ? undefined : board.automation.tasks.find((candidate) => candidate.task.id === taskId));
	const openTask = (id: string) => navigation.go({ kind: 'automation', id }, true);
	/** 週期任務 and 事件任務 (#765): the two tabs the automation tasks are split between. */
	const periodicAutomation = $derived({ ...board.automation, tasks: board.automation.tasks.filter((candidate) => !isEventView(candidate)) });
	const eventTasks = $derived(board.automation.tasks.filter(isEventView));
	const eventsWaiting = $derived(eventTasks.filter((candidate) => isWaiting(candidate.event.state)).length);
	/** A task opened from the address, a push or the approval window shows beside its own tab, once
	 *  per task: a tab picked by hand while it is open stays. */
	let tabSetFor: string | null = null;
	$effect(() => {
		const shown = taskView;
		// Closed: the next task opened, the same one again too, shows beside its own tab.
		if (!shown) return void (tabSetFor = null);
		if (shown.task.id === tabSetFor) return;
		tabSetFor = shown.task.id;
		const own = isEventView(shown) ? 'events' : 'automation';
		untrack(() => {
			if ((middle === 'automation' || middle === 'events') && middle !== own) navigation.setMiddle(own);
		});
	});
	/** A saved task's page shows it as the board has it now, whatever the stream has brought so far. */
	async function taskSaved(id: string) {
		await board.reloadAutomation();
		navigation.go({ kind: 'automation', id });
	}

	const residentId = $derived(view?.kind === 'resident' ? view.id : null);
	const residentShown = $derived(board.residents.residents.find((candidate) => candidate.id === residentId));
	/** The shown one has a conversation page: its own message box takes the command line's place. */
	const residentTalking = $derived(residentShown && !residentShown.broken && residentShown.chats ? residentShown : undefined);
	const residentsWanting = $derived(board.residents.residents.filter(wantsYou).length);
	const openResident = (id: string) => navigation.go({ kind: 'resident', id }, true);

	/** The red cards: the open ones are on top of the inbox; a closed one still opens from a push. */
	const openAlerts = $derived(board.alerts.alerts.filter((alert) => alert.dismissedAt === undefined));
	const alertId = $derived(view?.kind === 'alert' ? view.id : null);
	const alertShown = $derived(alertId === null ? undefined : board.alerts.alerts.find((alert) => alert.id === alertId));
	const openAlert = (alert: AutomationAlert) => navigation.go({ kind: 'alert', id: alert.id }, true);
	// A notification clicked while a board tab is open (static/pd-sw.js): that tab shows the item it is
	// about, the red card, or the pd or 任務提案 window. Heard once the page's first screen is shown:
	// a click from before then waits, so its card goes on top of the list `enter` puts first, and its
	// window opens after the page's own start has folded one (pd's with only a notice).
	onMount(() => {
		let stop: (() => void) | undefined;
		let left = false;
		void firstShown.then(() => {
			if (left) return;
			stop = onWorkerMessages(['focus-item', 'alert-open', 'proposals-open', 'pd-open'], (message) => {
				if (message.type === 'proposals-open') return void taskProposals?.reveal();
				if (message.type === 'pd-open') return void pdPending?.reveal();
				const focus = message.type === 'focus-item' ? focusOf(message.focus) : null;
				if (focus) return want(focus);
				if (message.type !== 'alert-open' || typeof message.alert !== 'string') return;
				navigation.setMiddle('inbox');
				navigation.go({ kind: 'alert', id: message.alert }, true);
				void board.reloadAlerts();
			});
		});
		return () => {
			left = true;
			stop?.();
		};
	});

	const pending = $derived(inboxState.pending);
	const unread = $derived(inboxState.unread);

	// The middle column's tabs: one row when it fits, else one switch button and a menu.
	const middleTabs = [
		{ id: 'inbox', label: '待辦' },
		{ id: 'agents', label: 'Herdr' },
		{ id: 'residents', label: '常駐 Agent' },
		{ id: 'quota', label: '額度' },
		{ id: 'resource', label: '資源' },
		{ id: 'automation', label: '週期任務' },
		{ id: 'events', label: '事件任務' },
		{ id: 'demos', label: '示意頁' }
	] as const;
	const currentTab = $derived(middleTabs.find((tab) => tab.id === middle) ?? middleTabs[0]);
	let tabBar = $state<HTMLElement>();
	let tabRow = $state<HTMLElement>();
	let switchButton = $state<HTMLElement>();
	let tabsCollapsed = $state(false);
	let switchOpen = $state(false);
	/** Fewer tab buttons than this in view: one switch button and a menu. */
	const MIN_TABS_SHOWN = 3;
	/** Measured, not a breakpoint: the column can be dragged. The buttons keep their size and place
	 *  whichever form is shown (the row is only hidden), so the choice cannot flip back and forth. */
	function measureTabs() {
		if (!tabBar || !tabRow) return;
		const last = tabRow.children[MIN_TABS_SHOWN - 1] as HTMLElement | undefined;
		tabsCollapsed = last !== undefined && last.offsetLeft + last.offsetWidth > tabBar.clientWidth;
	}
	onMount(() => {
		if (!tabBar || !tabRow) return;
		const observer = new ResizeObserver(measureTabs);
		observer.observe(tabBar);
		observer.observe(tabRow);
		measureTabs();
		void document.fonts?.ready.then(measureTabs);
		return () => observer.disconnect();
	});
	// The counts of Herdr and 常駐 Agent widen their buttons, two of the first three.
	$effect(() => {
		void agents.length;
		void residentsWanting;
		void middle;
		untrack(() => tick().then(measureTabs));
	});
	$effect(() => {
		if (!tabsCollapsed) switchOpen = false;
	});
	/** On a narrow column the row scrolls sideways: the selected tab is moved fully into view, the
	 *  row no further than that (#765). */
	function showSelectedTab() {
		if (!tabRow || tabsCollapsed) return;
		const selected = tabRow.querySelector<HTMLElement>('[aria-pressed="true"]');
		if (!selected) return;
		const row = tabRow.getBoundingClientRect();
		const box = selected.getBoundingClientRect();
		if (box.right > row.right) tabRow.scrollLeft += Math.ceil(box.right - row.right);
		else if (box.left < row.left) tabRow.scrollLeft -= Math.ceil(row.left - box.left);
	}
	$effect(() => {
		void middle;
		void tabsCollapsed;
		void eventsWaiting;
		void residentsWanting;
		untrack(() => tick().then(showSelectedTab));
	});
	onMount(() => {
		if (!tabRow) return;
		const observer = new ResizeObserver(showSelectedTab);
		observer.observe(tabRow);
		void document.fonts?.ready.then(showSelectedTab);
		return () => observer.disconnect();
	});
	function pickTab(id: (typeof middleTabs)[number]['id']) {
		navigation.setMiddle(id);
		if (id === 'inbox') voice.tap();
		switchOpen = false;
		switchButton?.focus({ preventScroll: true });
	}
	$effect(() => {
		if (!switchOpen) return;
		const outside = (event: PointerEvent) => {
			if (event.target instanceof Node && !tabBar?.contains(event.target)) switchOpen = false;
		};
		const escape = (event: KeyboardEvent) => {
			if (event.key !== 'Escape' || event.defaultPrevented) return;
			event.preventDefault();
			switchOpen = false;
			switchButton?.focus({ preventScroll: true });
		};
		addEventListener('pointerdown', outside);
		addEventListener('keydown', escape);
		return () => {
			removeEventListener('pointerdown', outside);
			removeEventListener('keydown', escape);
		};
	});
</script>

{#snippet names(owner: { project: string; hcomName: string })}
	{@const closing = agentClosing.closing(controller?.id ?? null)}
	<strong class:closing-name={closing}>{owner.project}</strong>
	<span class="handle" class:closing-name={closing} title="@{owner.hcomName}">@{lastSegment(owner.hcomName)}</span>
{/snippet}

<!-- A tab's number: Herdr's agents, and the event tasks waiting for their event (none: no mark). -->
{#snippet tabCount(id: (typeof middleTabs)[number]['id'])}
	{#if id === 'agents'}<small>{agents.length}</small>{:else if id === 'demos' && demoPages.sharedCount}<small>{demoPages.sharedCount}<span class="sr-only"> 頁已分享</span></small>{:else if id === 'events' && eventsWaiting}<small class="waiting">{eventsWaiting}<span class="sr-only"> 個等待中</span></small>{:else if id === 'residents' && residentsWanting}<small class="waiting">{residentsWanting}<span class="sr-only"> 個需要你</span></small>{/if}
{/snippet}

{#snippet refresh()}
	{@const offline = board.link === 'offline'}
	<button
		class="tool icon"
		class:spinning={board.refreshing}
		class:offline
		onclick={() => board.refresh()}
		onanimationiteration={(event) => event.target instanceof SVGElement && board.turnEnded()}
		disabled={board.refreshing}
		aria-label={board.refreshing ? '讀取中' : offline ? '連線中斷，重新整理' : '重新整理'}
		title={offline ? '連線中斷，正在重新連線。按一下立即重新讀取所有資料' : '立即重新讀取所有資料'}
	>
		<RefreshCw size="1.1em" />
	</button>
{/snippet}

{#snippet newController(short = false)}
	<button
		class="tool"
		class:icon={short}
		class:current={view?.kind === 'launch'}
		class:trust-wait={trustUnmarked}
		data-trust-wait={trustUnmarked ? '' : undefined}
		onclick={openLaunch}
		aria-label={short ? (trustUnmarked ? '新建主控：有資料夾等你確認' : '新建主控') : trustUnmarked ? '新建：有資料夾等你確認' : undefined}
		title={trustUnmarked ? '有資料夾等你確認，點進去回答' : '選 client、資料夾與第一句話，在 Herdr 開一個新的主控'}
	>
		<Plus size="1.1em" />{short ? '' : '新建'}
	</button>
{/snippet}

{#snippet openSettings()}
	<button class="tool icon" onclick={() => settings.open()} aria-label="設定" title="設定">
		<SettingsIcon size="1.1em" />
	</button>
{/snippet}

{#snippet resize(column: Column)}
	<!-- Pointer only: the widths are a convenience, and every column stays usable at its default. -->
	<div
		class="resize"
		data-column={column}
		role="separator"
		aria-orientation="vertical"
		title="拖曳調整寬度，連按兩下還原"
		onpointerdown={(event) => drag(event, column)}
		ondblclick={() => appearance.resetWidth(column)}
	></div>
{/snippet}

<div class="page" class:previewing={data.preview !== null} class:testing={testDevice.view !== null} class:screen-open={screenView.agentId !== null} class:screen-phone={screenView.phone} class:screen-direct={screenView.direct} class:voice-open={voiceStage.on} style:--dock-h="{dockHeight}px" style:--dock-held={pageHeld ? `${Math.max(0, heldDock - keyboard)}px` : null} style:--keyboard="{keyboard}px">
	{#if testDevice.view}
		<div class="test-band" data-covers="top" role="status" title={TEST_DEVICE_RULE}>
			<span class="test-pill"><FlaskConical size="1.05em" aria-hidden="true" /><strong>測試裝置</strong><span class="test-label">{testDevice.view.label}</span><span class="test-until">{testUntil} 到期</span></span>
		</div>
	{/if}
	<!-- After the test device's band, so both stay in sight. -->
	{#if data.preview}<PreviewBand />{/if}
	<div class="shell" class:viewing={view !== null}>
		<nav class="roster">
			<div class="folded">
				<RosterRail
					controllers={rosterControllers}
					{launching}
					trusting={trustWaiting.launches}
					currentId={view?.kind === 'controller' ? view.id : null}
					onopen={openController}
					onlaunch={openLaunchCard}
					onexpand={() => appearance.setFolded(false)}
				>
					{#snippet tools()}
						{@render newController(true)}
						{@render refresh()}
						{@render openSettings()}
					{/snippet}
				</RosterRail>
			</div>
			<div class="unfolded">
				<header class="summary">
					<span class="counts">
						<button
							class="tool icon fold"
							onclick={() => appearance.setFolded(true)}
							aria-label="收起主控名冊"
							title="收起主控名冊"
						>
							<PanelLeftClose size="1.1em" />
						</button>
						<span class="stats">
							<span class="stat"><b>{pending}</b> 待決</span>
							<span class="stat"><b>{unread}</b> 未讀</span>
						</span>
					</span>
					<span class="tools">
						{@render newController()}
						{@render refresh()}
						{@render openSettings()}
					</span>
				</header>
				<Roster controllers={rosterControllers} {launching} trusting={trustWaiting.launches} currentId={view?.kind === 'controller' ? view.id : null} onopen={openController} onlaunch={openLaunchCard} />
			</div>
		</nav>
		{@render resize('roster')}

		<section class="inbox">
			<!-- A window over the column (a sheet on a phone) while a pd request waits; its badge at the top of the column once folded. -->
			<PdPending
				bind:this={pdPending}
				bind:open={pdOpen}
				pd={board.pd}
				onaway={() => (pdBanner ?? detail).focus({ preventScroll: true })}
				lookable={(item) => pdCaller(item) !== null}
				onlook={lookAtCaller}
			/>
			<!-- The 任務提案 window: the same place and sheet as pd's, a step lower when both are open. -->
			<TaskProposals
				bind:this={taskProposals}
				bind:open={proposalsOpen}
				lookable={proposerAt}
				onlook={lookAtProposer}
				proposals={board.proposals}
				onaway={() => (proposalsBanner ?? detail).focus({ preventScroll: true })}
				onopentask={(id) => {
					navigation.setMiddle('automation');
					openTask(id);
					if (!matchMedia(WIDE_QUERY).matches) proposalsOpen = false;
				}}
			/>
			<!-- Drawn as tabs; a pair of pressed buttons to assistive technology, like the inbox's own
			     views, as the list they switch has no panel of its own around it. When the row does not
			     fit the column it stays in the page, out of sight and out of the accessibility tree, only
			     to be measured (and clicked by tests); one switch button with a menu takes its place. -->
			<div class="middle-bar" bind:this={tabBar}>
				<div class="middle-tabs" class:collapsed={tabsCollapsed} role="group" aria-label="清單" bind:this={tabRow}>
					{#each middleTabs as tab (tab.id)}
						<button type="button" data-middle={tab.id} aria-pressed={middle === tab.id} onclick={() => (navigation.setMiddle(tab.id), tab.id === 'inbox' && voice.tap())}
							>{tab.label}{@render tabCount(tab.id)}</button
						>
					{/each}
				</div>
				{#if tabsCollapsed}
					<button
						type="button"
						class="middle-switch"
						bind:this={switchButton}
						aria-expanded={switchOpen}
						aria-controls="middle-menu"
						onclick={() => (switchOpen = !switchOpen)}
						><span class="name">{currentTab.label}</span>{@render tabCount(currentTab.id)}<span class="caret" aria-hidden="true">▾</span></button
					>
					{#if switchOpen}
						<div class="middle-menu" id="middle-menu" role="group" aria-label="清單">
							{#each middleTabs as tab (tab.id)}
								<button type="button" data-pick={tab.id} aria-current={middle === tab.id ? 'true' : undefined} onclick={() => pickTab(tab.id)}
									><span class="check" aria-hidden="true">{middle === tab.id ? '✓' : ''}</span><span class="name">{tab.label}</span>{@render tabCount(tab.id)}</button
								>
							{/each}
						</div>
					{/if}
				{/if}
			</div>
			{#if middle === 'quota'}
				<QuotaList quota={board.quota} />
			{:else if middle === 'resource'}
				<ResourceList onopen={openAgent} />
			{:else if middle === 'demos'}
				<DemoList currentName={demoName} timeZone={clock.timeZone} now={clock.now} onopen={openDemo} />
			{:else if middle === 'automation'}
				<AutomationList automation={periodicAutomation} trusting={trustWaiting.tasks} currentId={taskId} onopen={openTask} onnew={() => navigation.go({ kind: 'automation-edit', id: null }, true)} />
			{:else if middle === 'events'}
				<EventTaskList tasks={eventTasks} trusting={trustWaiting.tasks} timeZone={board.automation.timeZone} currentId={taskId} onopen={openTask} />
			{:else if middle === 'residents'}
				<ResidentList residents={board.residents} timeZone={clock.timeZone} currentId={residentId} onopen={openResident} />
			{:else if middle === 'agents'}
				<AgentList {agents} {controllers} {workspaces} trusting={trustWaiting.workspaces} currentId={agentId} {newIn} onopen={openAgent} onnew={openNewAgent} />
				<ClosedAgents {closed} currentId={agentId} onopen={openAgent} />
			{:else}
				{#if board.pd && !board.pd.snapshot.ok}
					<p class="pd-off">pd 待核准：{board.pd.snapshot.reason}</p>
				{/if}
				<Inbox
					items={listedInbox}
					asks={openAsks}
					alerts={openAlerts}
					shareRequests={board.snapshot.demoShareRequests}
					{focusedShare}
					currentAlert={alertId}
					onalert={openAlert}
					{endedAsks}
					{controllers}
					{sort}
					{showArchive}
					archive={board.archive}
					earlier={board.archiveEarlier}
					onearlier={() => void board.loadEarlier()}
					onretry={() => void board.loadArchive()}
					{processedCount}
					currentKey={openKey}
					onsort={setSort}
					onarchive={() => {
						showArchive = true;
						void board.loadArchive();
					}}
					onopen={(item) => openItem(item, true)}
					onask={openAsk}
					oncontroller={openController}
				/>
			{/if}
		</section>
		{@render resize('inbox')}

		<section class="detail" bind:this={detail} tabindex="-1">
			{#if view === null}
				<p class="empty">
					{middle === 'agents' ? '從 Herdr 清單選一個 Agent，看它的對話紀錄。' : middle === 'automation' || middle === 'events' ? '從清單選一個任務看內容。' : middle === 'residents' ? '從清單選一個常駐 Agent 看內容。' : middle === 'demos' ? '從清單選一個示意頁，看預覽與分享設定。' : '從待辦選一則，或點主控名稱看它的資訊。'}
				</p>
			{:else}
				<div class="topbar" data-covers="top">
					<button onclick={() => navigation.back()} aria-label="返回">←</button>
					{#if agent}
						<button class="whose" title="{agent.folder} {agent.name}" onclick={scrollToTop}>
							<strong class:closing-name={agentClosing.closing(agent.id)}>{folderName(agent.folder)}</strong>
							<span class="handle" class:closing-name={agentClosing.closing(agent.id)}>{agent.hcomName ? `@${shortName(agent)}` : agent.name}</span>
						</button>
					{:else if shownClosed}
						<button class="whose" title="{shownClosed.folder} {shownClosed.hcomName ? `@${shownClosed.hcomName}` : (leftName ?? '')}" onclick={scrollToTop}>
							<strong>{folderName(shownClosed.folder)}</strong>
							<span class="handle">{shownClosed.hcomName ? `@${lastSegment(shownClosed.hcomName)}` : (leftName ?? '')}</span>
						</button>
					{:else if view.kind === 'demo'}
						<button class="whose" onclick={scrollToTop}>
							<strong>{demoPages.pages?.find((each) => each.name === view.name)?.title ?? view.name}</strong>
						</button>
					{:else if view.kind === 'alert'}
						<button class="whose" onclick={scrollToTop}>
							<strong>{alertShown?.taskName ?? '自動化紅卡'}</strong>
						</button>
					{:else if view.kind === 'resident'}
						<button class="whose" onclick={scrollToTop}>
							<strong>{residentShown?.name ?? '常駐 Agent'}</strong>
						</button>
					{:else if view.kind === 'automation' || view.kind === 'automation-edit'}
						<button class="whose" onclick={scrollToTop}>
							<strong>{view.kind === 'automation-edit' && !(taskView && isEventView(taskView)) ? (view.id === null ? '新增任務' : '編輯任務') : (taskView?.task.name ?? '自動化任務')}</strong>
						</button>
					{:else if owner}
						<!-- Tappable while the controller is on the roster; an archived item of one that left is not. -->
						{#if controller}
							<button class="whose" title="{owner.project} @{owner.hcomName}" onclick={tapTitle}>
								{@render names(owner)}
							</button>
						{:else}
							<span class="whose" title="{owner.project} @{owner.hcomName}">
								{@render names(owner)}
							</span>
						{/if}
					{/if}
					{#if voiceStage.on && voiceStage.waiting}
						<button type="button" class="voice-waiting" onclick={voiceStage.waiting.open}><TriangleAlert size="1.1em" aria-hidden="true" />{voiceStage.waiting.text}</button>
					{/if}
					<span class="tools">
						{@render refresh()}
						{@render openSettings()}
					</span>
					<!-- A phone hides the middle column, and the pd badge with it, behind a content screen: while
					     the pd window is folded this strip under the bar says requests wait and opens it. -->
					{#if (pdWaiting || pdTrouble) && !pdOpen}
						<button type="button" class="pd-banner" data-covers="top" bind:this={pdBanner} onclick={() => void pdPending?.reveal()}
							>{pdTrouble ?? 'pd 待核准'}{#if pdWaiting}{' '}<span class="count">{pdWaiting}</span>{/if}<span class="see">查看 ›</span></button
						>
					{/if}
					{#if proposalsWaiting && !proposalsOpen}
						<button
							type="button"
							class="pd-banner proposals-banner"
							data-covers="top"
							class:second={(pdWaiting || pdTrouble) && !pdOpen}
							bind:this={proposalsBanner}
							onclick={() => void taskProposals?.reveal()}>任務提案待核准 <span class="count">{proposalsWaiting}</span><span class="see">查看 ›</span></button
						>
					{/if}
				</div>

				{#if view.kind === 'missing'}
					{#if view.what === 'controller'}
						<p class="empty">這個主控已不存在。</p>
					{:else if view.what === 'agent'}
						<p class="empty">這個 Agent 已不在 Herdr 的清單上。</p>
					{:else if view.what === 'workspace'}
						<p class="empty">Herdr 裡已經沒有這個工作區。</p>
					{:else if board.archive === 'failed' || (board.archiveEarlier === 'failed' && board.earlierFrom)}
						<p class="empty">待辦裡沒有這一則，已處理的項目也讀不出來；可以重新整理再試一次。</p>
					{:else if !navigation.seeking}
						<p class="empty">這一則已不存在。</p>
					{/if}
				{:else if view.kind === 'demo'}
					{#key view.name}
						<DemoDetail name={view.name} timeZone={clock.timeZone} now={clock.now} />
					{/key}
				{:else if view.kind === 'agent'}
					{#if agentPage?.source === 'controller'}
						<ControllerPage {board} controller={agentPage.controller} agent={agentPage.agent} {agentItem} opens={navigation.opens} {known} {openKey} {listed} onopen={openInAgent} oncontroller={openController} />
					{:else if agentPage?.source === 'live'}
						<AgentInfo agent={agentPage.agent} asks={agentAsks} />
					{:else}
						<div class="left-herdr">
							{#if shownClosed}
								<!-- One component for both, so the conversation stays put when the section lists it. -->
								<ClosedAgentInfo agent={shownClosed} timeZone={closed.timeZone} controllers={herdrControllers} />
							{:else if agentPage?.source === 'recorded'}
								{#key agentPage.session.sessionId}
									<RecordedAgentInfo session={agentPage.session} />
								{/key}
							{:else}
								<p class="empty">{agentControl.relinking[view.id] ? RELINKING_TEXT : '這個 Agent 已不在 Herdr 的清單上：它已關閉。'}</p>
							{/if}
							{#each agentAsks.toReversed() as ask (ask.id)}
								<BoardAskCard {ask} />
							{/each}
						</div>
					{/if}
				{:else if view.kind === 'resident'}
					{#if residentShown}
						{#key residentShown.id}
							<ResidentPage view={residentShown} timeZone={clock.timeZone} onchanged={(residents) => { if (residents.revision > board.residents.revision) board.residents = residents; }} />
						{/key}
					{:else}
						<p class="empty">{board.residents.revision === 0 ? '讀取中…' : '這個常駐 Agent 已不存在。'}</p>
					{/if}
				{:else if view.kind === 'automation'}
					{#if taskView}<FolderTrustConfirm waiting={trustFrom(board.trust, onTaskPage(taskView.task.id))} />{/if}
					{#if taskView && isEventView(taskView)}
						<!-- Another task is a new page: nothing pressed on the last one carries over. -->
						{#key taskView.task.id}
							<EventTask view={taskView} timeZone={board.automation.timeZone} onchanged={() => void board.reloadAutomation()} onopenagent={openAgent} ondeleted={() => navigation.go(null)} />
						{/key}
					{:else if taskView}
						<AutomationTask view={taskView} timeZone={board.automation.timeZone} onedit={() => navigation.go({ kind: 'automation-edit', id: taskView.task.id })} onchanged={() => void board.reloadAutomation()} onopenagent={openAgent} ondeleted={() => navigation.go(null)} />
					{:else}
						<p class="empty">這個任務已不存在。</p>
					{/if}
				{:else if view.kind === 'alert'}
					{#if alertShown?.kind === 'ask'}
						<AskAlertCard
							alert={alertShown}
							task={board.automation.tasks.find((candidate) => candidate.task.id === alertShown.taskId)}
							timeZone={board.automation.timeZone}
							onsettings={(id) => (navigation.setMiddle('automation'), navigation.go({ kind: 'automation', id }, true))}
							onchanged={() => void Promise.all([board.reloadAlerts(), board.reloadAutomation()])}
							onopenagent={openAgent}
						/>
					{:else if alertShown}
						<AlertCard
							alert={alertShown}
							task={board.automation.tasks.find((candidate) => candidate.task.id === alertShown.taskId)}
							timeZone={board.automation.timeZone}
							onsettings={(id) => (navigation.setMiddle('automation'), navigation.go({ kind: 'automation', id }, true))}
							onchanged={() => void Promise.all([board.reloadAlerts(), board.reloadAutomation()])}
							onopenagent={openAgent}
						/>
					{:else}
						<p class="empty">這張紅卡已不存在。</p>
					{/if}
				{:else if view.kind === 'automation-edit'}
					{#if taskView && isEventView(taskView)}
						<!-- An address typed or kept from before: an event task has no form (#758). -->
						<p class="empty" data-event-unchangeable>{EVENT_UNCHANGEABLE}</p>
					{:else if view.id === null || taskView}
						{#key view.id}
							<AutomationForm task={taskView?.task ?? null} onsaved={taskSaved} oncancel={() => navigation.back()} />
						{/key}
					{:else}
						<p class="empty">這個任務已不存在。</p>
					{/if}
				{:else if view.kind === 'launch'}
					<FolderTrustConfirm waiting={trustFrom(board.trust, onLaunchPage)} />
					<NewController {controllers} {agents} {workspaces} stamp={board.snapshot.generatedAt} onopen={openController} onagent={openAgent} onfolderfocus={(focused) => (folderFocused = focused)} />
				{:else if view.kind === 'new-agent'}
					{#if newTarget}
						<FolderTrustConfirm waiting={trustFrom(board.trust, onWorkspacePage(newTarget.workspace))} />
						<NewController {controllers} {agents} {workspaces} stamp={board.snapshot.generatedAt} onopen={openController} onagent={openAgent} onfolderfocus={(focused) => (folderFocused = focused)} target={newTarget} />
					{:else}
						<p class="empty">Herdr 裡已經沒有這個工作區。</p>
					{/if}
				{:else if view.kind === 'controller'}
					{#if controller}
						<ControllerPage {board} {controller} idleAgent={controllerAgent} {known} {openKey} {listed} onopen={openItem} oncontroller={openController} />
					{:else}
						<p class="empty">這個主控已經不在名冊上：它已停用 LAT 或已關閉，回報也都封存了。</p>
					{/if}
				{:else if item && controller}
					<ControllerPage
						{board}
						{controller}
						idleAgent={controllerAgent}
						{known}
						{openKey}
						{listed}
						onopen={openItem}
						oncontroller={openController}
						{item}
						opens={navigation.opens}
						{copy}
						onplaced={placed}
						bind:lost
					/>
				{:else if item}
					<!-- An archived item of a controller that has left the roster. -->
					{#if item.kind === 'question' && (!item.askedIn || item.key === lost)}
						<p class="empty">找不到提出這題的原訊息。</p>
					{/if}
					{#key item.key}
						<ItemContent
							{item}
							{listed}
							recorded={board.snapshot.recordedKeys.includes(item.key)}
							readOnReturn={board.snapshot.readOnReturnKeys.includes(item.key)}
							onunread={(key) => board.mark(key, false)}
						/>
					{/key}
					<p class="context">{item.project} · <span title="@{item.hcomName}">@{lastSegment(item.hcomName)}</span>（已不在名冊上）</p>
				{/if}
			{/if}
		</section>
		{#if locating && item}
			<!-- Where the item's card will be once its conversation is scrolled to it. It scrolls
			     to be read meanwhile, and the card is placed where it is read. A question can be
			     answered here already; a report's copy is only read. -->
			{@const answerable = item.kind === 'question'}
			{#snippet noteOnCopy()}<CopyNote note={noteAbove} tracker={issueTrackers.get(item.workspace)} />{/snippet}
			<div class="placeholder" data-covered aria-hidden={answerable ? undefined : 'true'} bind:this={copy}>
				<!-- svelte-ignore a11y_no_static_element_interactions -->
				<div inert={!answerable} onpointerdown={press} oncompositionstart={() => (composing = true)} oncompositionend={composed}>
					{#key item.key}
						<ItemContent {item} {listed} recorded={board.snapshot.recordedKeys.includes(item.key)} readOnReturn={board.snapshot.readOnReturnKeys.includes(item.key)} handle={item.hcomName} note={noteAbove ? noteOnCopy : undefined} onunread={async () => {}} />
					{/key}
				</div>
			</div>
		{/if}

		<!-- Above 760px the command line is the grid's bottom row under the inbox and the content, the
		     roster running the full height beside it; on a phone it is fixed to the bottom, above the
		     on-screen keyboard. The notices float just above it, however tall its box has grown. -->
		<div class="dock" data-covers="bottom" bind:clientHeight={dockHeight}>
			<Toasts
				standing={board.snapshot.errors.map((error) => ({ kind: 'failed' as const, text: `⚠ ${error}` }))}
			/>
			<DirectKept
				pageId={lineAgent?.id ?? lineClosed?.id ?? lineTarget?.id}
				pageOf={keptPage}
				adding={(text) => commandLine?.adding(text) ?? { reason: '輸入列還沒準備好' }}
				onadd={(text) => {
					if (!commandLine?.addUnsent(text)) return false;
					// Where the user sees it.
					dockKeys?.showBar();
					return true;
				}}
				away={lineAway}
			/>
			<!-- A controller's page on the Herdr tab is written to as on its information page. -->
			<DockKeys bind:this={dockKeys} {keyboardShown} {keyboard} bind:held={dockHeld} {screenShort}>
				<CommandLine
					bind:this={commandLine}
					controllers={herdrControllers}
					target={lineTarget}
					agent={lineAgent}
					closed={lineClosed}
					agents={board.snapshot.agents}
					adopt={agentController?.id}
					away={lineAway || residentTalking !== undefined || voiceStage.on}
				/>
			</DockKeys>
			{#if residentTalking}<ResidentLine view={residentTalking} away={lineAway} />{/if}
		</div>
	</div>
</div>

<Settings bind:this={settings} ondemos={() => navigation.setMiddle('demos')} onusagestyle={(style) => void board.setUsageStyle(style)} ontranslatemode={(mode) => void board.setTranslateMode(mode)} />
<UnattendedDrawer controllers={herdrControllers} />

<style>
	.dock {
		position: relative;
		grid-area: 2 / 2 / 3 / 4;
		min-width: 0;
	}
	.page {
		display: flex;
		flex-direction: column;
		height: 100dvh;
	}
	/* A test device: a band across the top and a frame round the whole window, on every screen. */
	.test-band {
		--band-h: 1.9rem;
		position: sticky;
		top: 0;
		z-index: 40;
		flex: none;
		display: flex;
		align-items: center;
		justify-content: center;
		gap: 0.45rem;
		height: var(--band-h);
		padding: 0 0.75rem;
		background: repeating-linear-gradient(-45deg, var(--warn) 0 14px, color-mix(in srgb, var(--warn) 78%, var(--bg)) 14px 28px);
		color: var(--bg);
		font-size: max(0.85rem, var(--min-font, 0px));
		white-space: nowrap;
		overflow: hidden;
	}
	.test-pill {
		display: flex;
		align-items: center;
		gap: 0.45rem;
		min-width: 0;
		padding: 0.05rem 0.7rem;
		border-radius: var(--radius-pill);
		background: var(--warn);
	}
	.test-band .test-label {
		overflow: hidden;
		text-overflow: ellipsis;
	}
	.test-band .test-until {
		flex: none;
	}
	.testing::after {
		content: '';
		position: fixed;
		inset: 0;
		z-index: 1000;
		border: 3px solid var(--warn);
		pointer-events: none;
	}
	.shell {
		/* `--roster-w` and `--inbox-w` are this device's dragged widths, set on the root element.
		   The vw caps keep the content column usable in a narrower window. */
		--col-roster: min(var(--roster-w, 272px), 30vw);
		--col-inbox: min(var(--inbox-w, 400px), 42vw);
		position: relative;
		flex: 1;
		display: grid;
		grid-template-columns: var(--col-roster) var(--col-inbox) 1fr;
		grid-template-rows: minmax(0, 1fr) auto;
		min-height: 0;
	}
	.roster {
		grid-area: 1 / 1 / 3 / 2;
	}
	.inbox {
		grid-area: 1 / 2;
	}
	.detail {
		grid-area: 1 / 3;
	}
	.folded {
		display: none;
	}
	/* The handles lie over the column borders, outside the columns' own scrolling. */
	.resize {
		position: absolute;
		top: 0;
		bottom: 0;
		left: var(--col-roster);
		z-index: 6;
		width: 9px;
		margin-left: -5px;
		cursor: col-resize;
		touch-action: none;
	}
	/* The roster's border runs the full height; the inbox's stops at the command line. */
	.resize[data-column='inbox'] {
		bottom: var(--dock-h, 0px);
		left: calc(var(--col-roster) + var(--col-inbox));
		/* At 0 it moves just right of the roster's handle instead of covering it. */
		margin-left: clamp(-5px, calc(4px - var(--col-inbox) * 9), 4px);
	}
	.resize:hover,
	.resize:active {
		background: var(--accent);
	}
	.roster,
	.inbox,
	.detail {
		min-width: 0;
		overflow-y: auto;
		padding: 1rem;
	}
	.roster,
	.inbox {
		border-right: 1px solid var(--line);
	}
	.inbox {
		/* Gone with the column at 0, so the line does not stick out over the conversation. */
		border-right-width: min(1px, var(--col-inbox, 1px));
	}
	.inbox {
		display: flex;
		flex-direction: column;
		gap: 0.35rem;
	}
	/* The pd window floats over the middle column at first, from its top to the command line, and is
	   never narrower than its smallest width; once dragged or resized it carries its own place. It
	   stays clear of the roster's and the command line's pop-ups and of the toasts. */
	.inbox > :global(.pd),
	.inbox > :global(.tp) {
		position: fixed;
		top: 0.5rem;
		bottom: calc(var(--dock-h, 0px) + 0.5rem);
		left: calc(var(--col-roster) + 0.5rem);
		width: max(360px, calc(var(--col-inbox) - 1rem));
		z-index: 25;
	}
	/* Both open: the proposal window a step lower and to the right, so pd's heading still shows. */
	.inbox:has(> :global(.pd)) > :global(.tp) {
		top: 3.5rem;
		left: calc(var(--col-roster) + 1.5rem);
		z-index: 26;
	}
	@media (min-width: 761px) {
		.testing .inbox > :global(.pd),
		.testing .inbox > :global(.tp),
		.previewing .inbox > :global(.pd),
		.previewing .inbox > :global(.tp) {
			top: 2.4rem;
		}
		.testing.previewing .inbox > :global(.pd),
		.testing.previewing .inbox > :global(.tp) {
			top: 4.4rem;
		}
	}
	.pd-off {
		margin: 0 0 0.4rem;
		font-size: max(0.8rem, var(--min-font, 0px));
		color: var(--muted);
	}
	/* The middle column's lists, as tabs like those of an information page. */
	.middle-bar {
		position: relative;
		flex: none;
		margin-bottom: 0.4rem;
	}
	/* Three or more buttons in view keep the row; past the column's edge it scrolls sideways. */
	.middle-tabs {
		display: flex;
		overflow-x: auto;
		scrollbar-width: none;
		gap: 0.2rem;
		border-bottom: 1px solid var(--line);
	}
	/* Too wide for the column: kept only to be measured, never seen or reached. */
	.middle-tabs.collapsed {
		position: absolute;
		top: 0;
		left: 0;
		right: 0;
		height: 0;
		overflow: hidden;
		visibility: hidden;
		pointer-events: none;
	}
	.middle-tabs button {
		display: inline-flex;
		flex: none;
		align-items: center;
		white-space: nowrap;
		gap: 0.35rem;
		margin-bottom: -1px;
		min-height: 2.75rem;
		padding: 0.4rem 0.8rem;
		border: 0;
		border-bottom: 2px solid transparent;
		border-radius: 0;
		background: none;
		font-size: max(1rem, var(--min-font, 0px));
		color: var(--muted);
	}
	/* An underline, not the filled look of other pressed buttons. */
	.middle-tabs button[aria-pressed='true'] {
		background: none;
		border-color: transparent;
		border-bottom-color: var(--accent);
		color: var(--text);
		font-weight: 700;
	}
	:global(:root[data-theme='light']) .middle-tabs button[aria-pressed='true'] {
		border-bottom-color: var(--text);
	}
	/* The one button in place of the row: the current tab, its count, a caret. */
	.middle-switch {
		display: flex;
		align-items: center;
		gap: 0.35rem;
		width: 100%;
		min-height: 2.75rem;
		padding: 0.4rem 0.8rem;
		border: 0;
		border-bottom: 2px solid var(--accent);
		border-radius: 0;
		background: none;
		font-size: max(1rem, var(--min-font, 0px));
		font-weight: 700;
		color: var(--text);
		text-align: left;
	}
	:global(:root[data-theme='light']) .middle-switch {
		border-bottom-color: var(--text);
	}
	.middle-switch .name {
		min-width: 0;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.middle-switch .caret {
		margin-left: auto;
		color: var(--muted);
	}
	.middle-switch[aria-expanded='true'] .caret {
		transform: rotate(180deg);
	}
	.middle-menu {
		position: absolute;
		top: 100%;
		left: 0;
		right: 0;
		z-index: 20;
		display: flex;
		flex-direction: column;
		margin-top: 0.2rem;
		padding: 0.2rem;
		border: 1px solid var(--line);
		border-radius: var(--radius);
		background: var(--surface);
		box-shadow: 0 6px 18px rgb(0 0 0 / 0.3);
	}
	.middle-menu button {
		display: flex;
		align-items: center;
		gap: 0.5rem;
		min-height: 2.75rem;
		padding: 0.4rem 0.6rem;
		border: 0;
		border-radius: calc(var(--radius) - 2px);
		background: none;
		font-size: max(1rem, var(--min-font, 0px));
		color: var(--text);
		text-align: left;
	}
	.middle-menu button[aria-current='true'] {
		background: color-mix(in srgb, var(--text) 10%, var(--bg));
		color: var(--text);
		font-weight: 700;
	}
	.middle-menu .check {
		flex: none;
		width: 1em;
		color: var(--accent);
	}
	:global(:root[data-theme='light']) .middle-menu .check {
		color: var(--text);
	}
	.middle-tabs small,
	.middle-switch small,
	.middle-menu small {
		padding: 0 0.4rem;
		border-radius: var(--radius-pill);
		background: color-mix(in srgb, var(--text) 10%, var(--bg));
		font-size: max(1rem, var(--min-font, 0px));
		font-weight: 400;
	}
	/* Read out with the number, not seen. */
	.sr-only {
		position: absolute;
		top: 0;
		left: 0;
		width: 1px;
		height: 1px;
		overflow: hidden;
		clip-path: inset(50%);
		white-space: nowrap;
	}
	/* Event tasks waiting: a filled mark, seen from any tab. */
	.middle-tabs small.waiting,
	.middle-switch small.waiting,
	.middle-menu small.waiting {
		/* Holds its read-out words, so they never reach past the row. */
		position: relative;
		background: var(--warn);
		color: var(--bg);
		font-weight: 700;
	}
	.summary {
		display: flex;
		flex-wrap: wrap;
		justify-content: space-between;
		align-items: center;
		gap: 0.4rem 0.5rem;
		margin-bottom: 0.8rem;
		font-size: max(0.8rem, var(--min-font, 0px));
		color: var(--muted);
	}
	/* The fold control leads the first line, before the counts; the tools take the second. */
	.counts {
		display: flex;
		align-items: center;
		gap: 0.9rem;
	}
	.summary .tools {
		flex-basis: 100%;
		justify-content: flex-start;
	}
	/* Each number stays with its word: a narrow column wraps between the pairs, never inside one. */
	.stats {
		display: flex;
		flex-wrap: wrap;
		gap: 0 0.8rem;
	}
	.stat {
		white-space: nowrap;
	}
	.summary b {
		font-family: var(--mono);
		font-size: max(1rem, var(--min-font, 0px));
		color: var(--text);
	}
	.tools {
		display: flex;
		flex: none;
		gap: 0.3rem;
		margin-left: auto;
	}
	/* Every tool of the roster and the top bar: as tall as it is wide when it is only an icon, and
	   that tall with words too, sized from the smallest text size so they grow together. */
	.tool {
		display: inline-flex;
		align-items: center;
		justify-content: center;
		gap: 0.3em;
		box-sizing: border-box;
		height: 2em;
		min-width: 2em;
		padding: 0 0.55em;
		font-size: max(0.8rem, var(--min-font, 0px));
		line-height: 1;
		color: var(--text);
		white-space: nowrap;
	}
	.tool.current {
		background: var(--selected-bg);
		color: var(--selected-text);
	}
	.tool.icon {
		width: 2em;
		padding: 0;
	}
	/* A folder-trust question waits on the new-controller page with no roster card to mark it (#941). */
	.tool.trust-wait {
		border: 2px solid var(--warn);
		color: var(--warn);
	}
	/* The link is down. On e-ink the light theme's dark red reads as black, so it adds a thick frame;
	   a disabled button there is grey, but this one is only disabled while it turns. */
	.tool.offline,
	:global(:root[data-theme='light']) .tool.offline:disabled {
		color: var(--danger);
	}
	:global(:root[data-theme='light']) .tool.offline,
	:global(:root[data-theme='light']) .tool.offline:disabled {
		border: 2px solid var(--danger);
	}
	/* Not dimmed like other disabled buttons: the turning has to be seen. */
	.tool.spinning:disabled {
		opacity: 1;
	}
	.spinning :global(svg) {
		animation: spin 1s linear infinite;
	}
	@keyframes spin {
		to {
			transform: rotate(360deg);
		}
	}
	@media (prefers-reduced-motion: reduce) {
		.spinning :global(svg) {
			animation: none;
		}
	}
	.detail {
		display: flex;
		flex-direction: column;
		gap: 1rem;
		padding: 1.5rem;
	}
	.detail:focus {
		outline: none;
	}
	/* The conversation's column keeps its scrollbar's place: while a new conversation reads, the one
	   "讀取中…" line is shorter than the window and the scrollbar would go, then come back. A 終端
	   分頁 (screen-open) takes the column's full width, so it keeps none. */
	.page:not(.screen-open) .detail {
		scrollbar-gutter: stable;
	}
	/* The reserved gutter takes the right padding's room, so the column keeps the width it had (the seven tabs fit at 1280). */
	@media (min-width: 761px) {
		.page:not(.screen-open) .detail {
			padding-right: 0.25rem;
		}
	}
	/* A 終端分頁 shown: its panel takes all the column's height down to the command line and all its
	   width. A status card opened above it scrolls the column, the panel keeping a usable height. */
	.screen-open .detail {
		--edge-x: 0.5rem;
		--edge-top: 0.35rem;
		gap: var(--edge-top);
		padding: 0.5rem var(--edge-x) 0;
	}
	/* Direct operation on a computer: the open 終端 tab takes the accent colour, as the line along the screen's top does. */
	.screen-direct :global(.tabs button[data-tab='screen'][aria-selected='true']) {
		color: var(--accent);
	}
	.screen-open .detail > :global(*) {
		max-width: none;
	}
	.screen-open .detail > :global(.tabpanel:not([hidden])) {
		display: flex;
		flex: 1 0 0;
		flex-direction: column;
		min-height: 12rem;
	}
	/* The 語音 tab with a call on (#1136): only the title and the tabs stay above the conversation,
	   which takes all the column's height down to the call's row, in the command line's place. */
	.voice-open .detail {
		gap: 0.35rem;
		padding-bottom: 0;
	}
	.voice-open .detail > :global(:not(.topbar, .voice-head, .tabbar, .tabpanel, .left-herdr)),
	.voice-open .left-herdr > :global(:not(.voice-head, .tabbar, .tabpanel)) {
		display: none;
	}
	.voice-open .detail > .left-herdr {
		display: flex;
		flex: 1 0 0;
		min-height: 12rem;
		gap: 0.35rem;
	}
	.voice-open .detail > :global(.tabpanel:not([hidden])),
	.voice-open .left-herdr > :global(.tabpanel:not([hidden])) {
		display: flex;
		flex: 1 0 0;
		flex-direction: column;
		min-height: 12rem;
	}
	/* The notices stay clear of the call's row. */
	.voice-open .dock :global(.toasts) {
		bottom: calc(100% + 6rem);
	}
	/* Over the content column only, laid out like it: the card sits where the transcript's
	   scroll puts the real one, a scroll margin below the column's top. A scrollbar gutter like
	   the column's keeps the card as wide. */
	.placeholder {
		/* Out of the grid's flow, which would otherwise move the columns. */
		position: absolute;
		top: 0;
		right: 0;
		/* The measured height is whole pixels; the extra one keeps clear of the line's top border. */
		bottom: calc(var(--dock-h, 0px) + 1px);
		left: calc(var(--col-roster) + var(--col-inbox));
		z-index: 4;
		min-width: 0;
		/* The gutter is kept as the column keeps it, so the card is as wide with an overlay scrollbar too. */
		overflow-y: auto;
		scrollbar-gutter: stable;
		/* Scrolling it to its end does not scroll the page under it. */
		overscroll-behavior: contain;
		/* The column's own sides: its padding, with the right one cut to the scrollbar gutter's. */
		padding: 1rem 0.25rem 1rem 0.9rem;
		background: var(--bg);
	}
	.placeholder > div {
		max-width: 46rem;
	}
	/* A report's copy is scrolled through, never clicked: its buttons do nothing. */
	.placeholder > div[inert] {
		pointer-events: none;
	}
	.detail > :global(*) {
		flex: none;
		width: 100%;
		max-width: 46rem;
	}
	.empty {
		margin: 0;
		color: var(--muted);
	}
	.left-herdr {
		display: flex;
		flex-direction: column;
		gap: 0.8rem;
	}
	@media (min-width: 761px) {
		/* Tighter gaps between the three columns. */
		.roster,
		.inbox {
			padding: 0.6rem;
		}
		/* The middle column can be dragged down to nothing: its side padding shrinks with it and
		   what no longer fits is cut off, so it never spills over the conversation. */
		.inbox {
			padding-inline: min(0.6rem, calc(var(--col-inbox) / 4));
			overflow-x: hidden;
		}
		.detail {
			padding: 0.9rem;
		}
	}
	.context {
		margin: 0;
		font-size: max(0.85rem, var(--min-font, 0px));
		color: var(--muted);
		overflow-wrap: anywhere;
	}
	.topbar {
		display: none;
		position: sticky;
		top: var(--preview-h, 0px);
		z-index: 5;
		align-items: center;
		gap: 0.7rem;
		margin: -1rem -1rem 0;
		padding: 0.6rem 1rem;
		background: var(--bg);
		border-bottom: 1px solid var(--line);
	}
	/* What waits, while the 語音 tab has a call on; the bar shows on a phone only. */
	.voice-waiting {
		display: inline-flex;
		flex: none;
		align-items: center;
		gap: 0.3rem;
		min-height: 44px;
		padding: 0 0.5rem;
		border-color: var(--warn);
		font-size: max(1rem, var(--min-font, 0px));
		font-weight: 700;
		white-space: nowrap;
	}
	.voice-waiting :global(svg) {
		color: var(--warn);
	}
	/* The strip under a phone's bar while pd requests wait folded: it hangs from the sticky bar so it
	   stays with it, and the bar keeps room for it below so it covers nothing. Shown on a phone only. */
	.page {
		--pd-banner-h: max(44px, calc(2.75 * max(1rem, var(--min-font, 0px))));
	}
	.pd-banner {
		display: none;
		position: absolute;
		top: 100%;
		left: 0;
		right: 0;
		height: var(--pd-banner-h);
		align-items: center;
		gap: 0.45rem;
		padding: 0 1rem;
		border: 0;
		border-bottom: 1px solid var(--line);
		border-radius: 0;
		background: color-mix(in srgb, var(--warn) 9%, var(--bg));
		font-size: max(1rem, var(--min-font, 0px));
		font-weight: 700;
		text-align: left;
	}
	.pd-banner::before {
		content: '';
		flex: none;
		width: 0.5rem;
		height: 0.5rem;
		border-radius: 50%;
		background: var(--warn);
	}
	.pd-banner .count {
		min-width: 1.4em;
		padding: 0 0.4em;
		border-radius: var(--radius-pill);
		background: var(--warn);
		color: var(--bg);
		font-family: var(--mono);
		font-size: max(1rem, var(--min-font, 0px));
		line-height: 1.5;
		text-align: center;
	}
	.pd-banner .see {
		margin-left: auto;
		font-weight: 400;
		color: var(--muted);
	}
	/* Under pd's strip when both are folded. */
	.pd-banner.second {
		top: calc(100% + var(--pd-banner-h));
	}
	:global(:root[data-theme='light']) .pd-banner {
		background: var(--bg);
		border-bottom-width: 2px;
	}
	/* Two lines like a roster tag, project on top, so both names keep the width the buttons leave. */
	.whose {
		display: flex;
		flex-direction: column;
		min-width: 0;
		overflow: hidden;
		line-height: 1.25;
	}
	button.whose {
		align-items: flex-start;
		justify-content: center;
		min-height: 44px;
		min-width: 44px;
		padding: 0;
		border: 0;
		background: none;
		color: inherit;
		font: inherit;
		line-height: 1.25;
		text-align: left;
		cursor: pointer;
	}
	.topbar strong {
		max-width: 100%;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.handle {
		max-width: 100%;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
		font-family: var(--mono);
		font-size: max(0.8rem, var(--min-font, 0px));
		color: var(--muted);
	}

	/* The folded roster exists only in the wide layout; a phone always shows the tag strip. */
	@media (min-width: 761px) {
		:global(:root[data-roster='folded']) .shell {
			--col-roster: 2.75rem;
		}
		/* A vertical scrollbar narrows the rail; it never scrolls sideways. The column has the
		   rail's colour, so the scrollbar's transparent track and the marks scrolled past the
		   first screen show it rather than the page's darker one. */
		:global(:root[data-roster='folded']) .roster {
			overflow-x: hidden;
			display: flex;
			padding: 0;
			background: var(--surface);
		}
		/* The rail fills the column. */
		:global(:root[data-roster='folded']) .folded {
			display: flex;
			flex: 1;
		}
		:global(:root[data-roster='folded']) .unfolded,
		:global(:root[data-roster='folded']) .resize[data-column='roster'] {
			display: none;
		}
	}

	@media (max-width: 760px) {
		.page {
			display: block;
			height: auto;
			/* The end of every screen stays clear of the fixed command line. */
			padding-bottom: var(--dock-held, var(--dock-h, 0px));
		}
		.dock {
			position: fixed;
			right: 0;
			bottom: var(--keyboard, 0px);
			left: 0;
			z-index: 30;
			/* Only what it shows takes touches: the floating button's row lets the page through. */
			pointer-events: none;
		}
		/* With 直打's unsent text it is never taller than what the keyboard leaves: that text scrolls.
		   Where the command line alone does not fit, the text yields: kept at the bottom, the command line
		   stays where it is without the text, and what does not fit goes out above the screen. */
		.dock:has(:global(.kept)) {
			display: flex;
			flex-direction: column;
			justify-content: flex-end;
			max-height: calc(100dvh - var(--keyboard, 0px));
		}
		.dock:has(:global(.kept)) > :global(.dock-keys) {
			flex: none;
		}
		.shell {
			display: block;
		}
		/* A phone has no folded roster, so nothing for the fold control to switch. `.tool.fold`
		   outweighs `.tool.icon`, which would otherwise show it again. */
		.resize,
		.tool.fold {
			display: none;
		}
		.counts {
			gap: 0;
		}
		/* The counts and the tools share one line while it is wide enough, then the tools wrap. */
		.summary .tools {
			flex-basis: auto;
		}
		.roster,
		.inbox,
		.detail {
			overflow-y: visible;
		}
		.roster,
		.inbox {
			border-right: 0;
		}
		.roster {
			padding-bottom: 0;
		}
		/* Cards sit 3px from the screen edges; plain text keeps the cards' own inner indent. */
		.roster,
		.inbox {
			padding-left: 3px;
			padding-right: 3px;
		}
		.summary,
		.inbox > :global(:not(.row, .nest, .pd, .pd-badge)),
		.detail > :global(:not(article, .topbar)) {
			padding-left: 0.6rem;
			padding-right: 0.6rem;
		}
		/* Cards inside those sections (question bars, report rows, history and sent-log entries)
		   take the indent back, so they too sit 3px from the edges. */
		.detail > :global(.questions) > :global(.question),
		.detail > :global(.tabpanel) > :global(.row),
		.detail > :global(.tabpanel) > :global(section) > :global(ol) > :global(li:not(.tools)) {
			margin-left: -0.6rem;
			margin-right: -0.6rem;
		}
		.detail {
			display: none;
			padding: 1rem 3px;
		}
		.viewing .roster,
		.viewing .inbox {
			display: none;
		}
		/* A narrow window with a classic scrollbar: the page scrolls, not the column, so the page keeps the place (a phone's overlay bar takes none). */
		:global(html:has(.page:not(.screen-open) .viewing)) {
			scrollbar-gutter: stable;
		}
		.viewing .detail {
			display: flex;
		}
		/* A 終端分頁 shown: the page is as tall as what shows above the on-screen keyboard, so the panel
		   ends at the command line and the page itself does not scroll. */
		.page.screen-open {
			display: flex;
			flex-direction: column;
			height: calc(100dvh - var(--keyboard, 0px));
		}
		/* The command line put away leaves only its round button, floating over the box's lower right corner:
		   the box runs down to the bottom of the screen. */
		.screen-open:has(.dock :global(.reopen)) {
			padding-bottom: 0;
		}
		.screen-open .shell {
			display: flex;
			flex: 1;
			flex-direction: column;
			min-height: 0;
		}
		.screen-open .detail {
			flex: 1;
			min-height: 0;
			overflow-y: auto;
			--edge-x: 3px;
			padding: 0 var(--edge-x);
		}
		/* A sticky bar keeps below the padding of a column that scrolls: none there, so none to reach over. */
		.screen-open .topbar {
			margin-top: 0;
		}
		/* A phone's 終端分頁 with its status card folded: the bar goes, the folded card's "←" goes back in
		   its place and the panel takes the height. Without that card (not on Herdr's list) the bar stays. */
		.screen-phone:has(:global(.screen-bar)) .topbar {
			display: none;
		}
		.screen-phone:has(:global(.screen-bar)) .detail {
			padding-top: calc(3px + env(safe-area-inset-top, 0px));
		}
		.screen-open .detail > :global(.tabpanel:not([hidden])) {
			padding: 0;
		}
		/* The 語音 tab with a call on: the page is as tall as what shows above the on-screen keyboard,
		   and only the conversation scrolls, so the call's row stays at its bottom. */
		.page.voice-open {
			display: flex;
			flex-direction: column;
			height: calc(100dvh - var(--keyboard, 0px));
			padding-bottom: 0;
		}
		.voice-open .shell {
			display: flex;
			flex: 1;
			flex-direction: column;
			min-height: 0;
		}
		.voice-open .detail {
			flex: 1;
			min-height: 0;
			overflow-y: auto;
			padding: 0 3px;
		}
		/* Its column is its own scroller and already starts below the banners: no offset for them. */
		.page.voice-open .topbar {
			top: 0;
			margin-top: 0;
		}
		/* Below the bar, which stays on top. */
		.placeholder {
			position: fixed;
			inset: 0;
			overflow-y: auto;
			scrollbar-gutter: auto;
			/* Its end clear of the command line, like the page's. */
			padding: calc(5rem + var(--preview-h, 0px) + var(--pd-banners-h, 0px)) calc(3px + 0.6rem) var(--dock-h, 0px);
		}
		.pd-banner {
			display: flex;
		}
		/* A sheet over whatever screen is shown, full width above the command line. */
		.inbox > :global(.pd),
		.inbox > :global(.tp),
		.inbox:has(> :global(.pd)) > :global(.tp) {
			top: auto;
			left: 0;
			right: 0;
			width: auto;
			bottom: var(--dock-h, 0px);
			max-height: calc(100dvh - var(--dock-h, 0px) - 4rem);
			border-radius: calc(var(--radius) + 4px) calc(var(--radius) + 4px) 0 0;
		}
		/* A content screen hides the middle column: its box goes, so the sheet in it still shows. */
		.viewing .inbox:has(> :global(:is(.pd, .tp))) {
			display: contents;
		}
		.viewing .inbox:has(> :global(:is(.pd, .tp))) > :global(:not(.pd, .tp)) {
			display: none;
		}
		/* The height of the strips shown: the bar keeps that much room below, and what is opened in a
		   conversation, and the copy of its card before, starts that much lower. */
		.page:has(.pd-banner) {
			--pd-banners-h: var(--pd-banner-h);
		}
		.page:has(.pd-banner.second) {
			--pd-banners-h: calc(2 * var(--pd-banner-h));
		}
		.topbar:has(.pd-banner) {
			margin-bottom: var(--pd-banners-h);
		}
		/* Under the test device's band, which stays on top. */
		.testing .topbar {
			top: calc(1.9rem + var(--preview-h, 0px));
		}
		.topbar {
			display: flex;
			margin: -1rem -3px 0;
			/* The bar spans the screen and keeps its natural width rules. */
			width: auto;
			max-width: none;
		}
	}
</style>
