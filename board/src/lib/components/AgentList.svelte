<script lang="ts">
	import { restartActivityText } from '#lib/board/models.ts';
	// The Herdr tab: every Herdr workspace, with or without agents, and every agent Herdr lists in
	// it, in Herdr's own order. Each workspace heading has a ＋ that opens a new agent there. Each row
	// shows its Herdr tab and hcom name, status, client, project folder and whether hcom reaches it; LAT controllers
	// are marked, and so are agents with a model switch left unfinished, listed even when Herdr no
	// longer lists them. A card's handle drags its Herdr tab to another place in the same workspace;
	// its context menu (a long press on a touch screen) renames the tab on the card itself, or closes
	// the agent at once, without the agent page's confirmation. Hovering
	// a card explains it, a controller's with the duty it recorded; its menu shows the duty too.
	// A workspace heading's handle drags the workspace to another place among Herdr's workspaces; its
	// context menu (a long press on a touch screen) closes the workspace, after a confirmation that
	// says how many agents and tabs go with it. The workspace the board runs in is not offered.
	import GripVertical from '@lucide/svelte/icons/grip-vertical';
	import Lock from '@lucide/svelte/icons/lock';
	import { testDevice } from '#lib/board/test-device.svelte.ts';
	import { TEST_DEVICE_DENIED, TEST_DEVICE_NOT_OWNED } from '#lib/board/test-device.ts';
	import Plus from '@lucide/svelte/icons/plus';
	import { WORKSPACE_OWN_REASON, workspaceCloseConfirmText, type WorkspaceContents } from '#lib/board/agent-actions.ts';
	import { agentClosing } from '#lib/board/agent-close.svelte.ts';
	import { agentControl } from '#lib/board/agent-control.svelte.ts';
	import { AGENT_MARK, agentGroups, folderName, inOrder, moveBeside, sameOrder, tabDrop } from '#lib/board/agents.ts';
	import { Explainer } from '#lib/board/explain.svelte.ts';
	import { toasts } from '#lib/board/toasts.svelte.ts';
	import { AGENT_HCOM_LABEL, AGENT_STATUS_LABEL, type Agent, type Controller, type HerdrWorkspace } from '#lib/board/types.ts';
	import { AGY_TERMINAL_WAIT, AGY_TERMINAL_UNKNOWN } from '#lib/board/permissions.ts';
	import { ASKING_STATUS_TEXT } from '#lib/board/board-asks.ts';
	import AgentCardName from './AgentCardName.svelte';
	import DutyText from './DutyText.svelte';
	import ExplainTip from './ExplainTip.svelte';
	import HcomBadge from './HcomBadge.svelte';
	import { TRUST_WAIT_TAG } from '#lib/board/trust-confirm.ts';
	import StatusMark from './StatusMark.svelte';

	let {
		agents,
		controllers,
		workspaces,
		trusting = new Set(),
		currentId,
		newIn,
		onopen,
		onnew
	}: {
		agents: Agent[];
		/** The roster's controllers, for the duty of a card that is one. */
		controllers: Controller[];
		workspaces: HerdrWorkspace[];
		/** Workspaces whose new-agent form has a launch waiting for a folder-trust answer (#941). */
		trusting?: Set<string>;
		currentId: string | null;
		/** The workspace whose new-agent form is open; null when none is. */
		newIn: string | null;
		onopen: (id: string) => void;
		onnew: (workspace: string) => void;
	} = $props();

	/** A card's key: its Herdr pane, since one session can be open in two panes; its session when
	 *  it is listed only from its switch and has no pane. */
	const keyOf = (agent: Agent) => (agent.inHerdr || !agent.id ? agent.herdr.pane : agent.id);
	/** The order a drop shows until Herdr's list agrees or the move fails, so a dropped card or
	 *  workspace stays where it was let go: a workspace's cards by key, and the workspaces.
	 *  Kept raw, so a drop can tell its own order from a later drop's. */
	let shownCards = $state.raw<Record<string, string[]>>({});
	let shownWorkspaces = $state.raw<string[] | null>(null);
	/** Drop a workspace's shown order: only if it is still `shown`, or whichever it is when null. */
	const forgetCards = (workspace: string, shown: string[] | null) => {
		if (!shownCards[workspace] || (shown && shownCards[workspace] !== shown)) return;
		const { [workspace]: _, ...rest } = shownCards;
		shownCards = rest;
	};
	const listedGroups = $derived(agentGroups(agents, workspaces));
	const groups = $derived.by(() => {
		const shown = shownWorkspaces ? inOrder(listedGroups, (group) => group.workspace, shownWorkspaces) : listedGroups;
		return shown.map((group) => (shownCards[group.workspace] ? { ...group, agents: inOrder(group.agents, keyOf, shownCards[group.workspace]) } : group));
	});
	// Herdr's list has caught up with a drop: it is shown as Herdr has it from then on.
	$effect(() => {
		for (const group of listedGroups) {
			const shown = shownCards[group.workspace];
			if (shown && sameOrder(shown, group.agents.map(keyOf))) forgetCards(group.workspace, shown);
		}
		if (shownWorkspaces && sameOrder(shownWorkspaces, listedGroups.map((group) => group.workspace))) shownWorkspaces = null;
	});
	/** How long a done move's order is kept for a list that does not catch up, such as one another move changed meanwhile. */
	const SHOWN_KEEP_MS = 10_000;
	const dutyOf = (agent: Agent) => (agent.controller ? (controllers.find((controller) => controller.id === agent.id)?.duty ?? null) : null);

	/** A touch's long press opens the card's menu instead, so only hovering and focus explain a card. */
	const explainer = new Explainer<string>(() => {});
	const explained = $derived(agents.find((agent) => keyOf(agent) === explainer.tip?.key));
	/** What makes a card explain itself, in place of the browser's own tooltip. */
	const explaining = (agent: Agent) => ({
		'aria-describedby': explainer.tip?.key === keyOf(agent) ? 'agent-tip' : undefined,
		onpointerenter: (event: PointerEvent & { currentTarget: HTMLElement }) => explainer.hover(event, keyOf(agent)),
		onpointerleave: explainer.leave,
		onfocus: (event: FocusEvent & { currentTarget: HTMLElement }) => explainer.focus(event, keyOf(agent)),
		onblur: explainer.dismiss
	});

	/** How long a touch is held before the card's menu opens, and how far it may wander meanwhile. */
	const LONG_PRESS_MS = 450;
	const PRESS_SLOP_PX = 8;
	/** How far past its workspace a dragged card may go before it is outside it. */
	const DRAG_SLOP_PX = 8;
	const DRAG_SIDE_SLOP_PX = 40;
	/** A dragged card within this far of the list's top or bottom edge scrolls it, faster the nearer. */
	const SCROLL_EDGE_PX = 48;
	const SCROLL_MAX_PX = 24;
	const SCROLL_TICK_MS = 16;

	/** Cards whose tab is being moved or renamed. */
	let busy = $state<Record<string, true>>({});
	/** The card being dragged: where it started, where the pointer is, and where it would land. */
	let drag = $state<{
		key: string;
		startY: number;
		x: number;
		y: number;
		/** How far the card is moved from its place: with the pointer and the list's scrolling, but never past the list's own ends, which it would otherwise grow. */
		offset: number;
		/** The card under the pointer and where its tab would go; null over the card's own tab. */
		over: { key: string; tab: string; after: boolean } | null;
		refused: boolean;
	} | null>(null);
	/** Where the dragged card's workspace and its cards were when the drag started, and what scrolls
	 *  the list, from how far it was scrolled then. */
	let dragFrame: {
		cards: Agent[];
		index: number;
		bottoms: number[];
		box: DOMRect;
		scroller: Element;
		scrolled: number;
		/** How far up and down the dragged card may move before it would reach past the scroller's content. */
		reach: { up: number; down: number };
		/** The pointer's last place, which a scroll under it moves the drop target for. */
		x: number;
		y: number;
	} | null = null;
	/** The workspace being dragged by its heading, and the workspace it would land next to. */
	let groupDrag = $state<{ workspace: string; startY: number; offset: number; over: { workspace: string; after: boolean } | null } | null>(null);
	/** Where Herdr's workspaces were when that drag started, and what scrolls the list. */
	let groupFrame: {
		ids: string[];
		index: number;
		bottoms: number[];
		scroller: Element;
		scrolled: number;
		reach: { up: number; down: number };
		y: number;
	} | null = null;
	/** The workspace whose move is under way. */
	let movingGroup = $state<string | null>(null);
	let scrolling: ReturnType<typeof setTimeout> | null = null;
	/** The card or workspace heading whose menu is open, and where. A workspace's menu shows what
	 *  closing it takes with it once that is read (null meanwhile), or why it cannot be read. */
	let menu = $state<
		| { agent: Agent; x: number; y: number }
		| { workspace: string; label: string; contents: WorkspaceContents | { reason: string } | null; x: number; y: number }
		| null
	>(null);
	/** Counts the workspace menus opened, so a read that answers late is dropped. */
	let menuReads = 0;
	/** The workspace whose close waits for the user's confirmation, with what it takes with it. */
	let confirming = $state<{ workspace: string; contents: WorkspaceContents } | null>(null);
	/** The workspace whose close is under way. */
	let closingGroup = $state<string | null>(null);
	let menuBox = $state<HTMLElement>();
	/** The card whose tab name is being edited. */
	let renaming = $state<string | null>(null);
	let press: { timer: ReturnType<typeof setTimeout>; x: number; y: number } | null = null;
	/** Set when a long press opened the menu, so the click that ends it does not open the agent. */
	let pressed = false;

	/** What scrolls the list: its nearest ancestor with a scrollbar of its own, else the page. */
	function scrollerOf(from: Element): Element {
		for (let at = from.parentElement; at; at = at.parentElement) {
			const { overflowY } = getComputedStyle(at);
			if ((overflowY === 'auto' || overflowY === 'scroll') && at.scrollHeight > at.clientHeight) return at;
		}
		return document.scrollingElement ?? document.documentElement;
	}

	/** The scroller's own top and bottom on the screen; the page's are the window's. */
	function scrollBox(scroller: Element) {
		const page = scroller === document.scrollingElement || scroller === document.documentElement;
		return page ? { top: 0, bottom: innerHeight } : scroller.getBoundingClientRect();
	}

	/** The top and bottom of what the scroller shows on the screen, a fixed command line left out. */
	function visibleEdges(scroller: Element) {
		const box = scrollBox(scroller);
		const dock = document.querySelector('.dock');
		const covered = dock && getComputedStyle(dock).position === 'fixed' ? dock.getBoundingClientRect().top : Infinity;
		return { top: Math.max(box.top, 0), bottom: Math.min(box.bottom, innerHeight, covered) };
	}

	function grab(event: PointerEvent, agent: Agent, cards: Agent[]) {
		if (event.button !== 0 || busy[keyOf(agent)]) return;
		event.preventDefault();
		event.stopPropagation();
		const handle = event.currentTarget as HTMLElement;
		handle.setPointerCapture(event.pointerId);
		const group = handle.closest('.group')!;
		const scroller = scrollerOf(group);
		const card = handle.closest('[data-card]')!.getBoundingClientRect();
		const top = card.top - scrollBox(scroller).top + scroller.scrollTop;
		dragFrame = {
			cards,
			index: cards.indexOf(agent),
			bottoms: [...group.querySelectorAll('[data-card]')].map((card) => card.getBoundingClientRect().bottom),
			box: group.getBoundingClientRect(),
			scroller,
			scrolled: scroller.scrollTop,
			reach: { up: -top, down: scroller.scrollHeight - top - card.height },
			x: event.clientX,
			y: event.clientY
		};
		menu = null;
		explainer.dismiss();
		drag = { key: keyOf(agent), startY: event.clientY, x: event.clientX, y: event.clientY, offset: 0, over: null, refused: false };
	}

	/** The card under the pointer and whether the pointer left the workspace, counting how far the list has scrolled since the drag began. */
	function aim() {
		if (!drag || !dragFrame) return;
		const { cards, index, bottoms, box, scroller, scrolled, reach, x, y: screenY } = dragFrame;
		const moved = scroller.scrollTop - scrolled;
		const y = screenY + moved;
		const refused =
			y < box.top - DRAG_SLOP_PX || y > box.bottom + DRAG_SLOP_PX || x < box.left - DRAG_SIDE_SLOP_PX || x > box.right + DRAG_SIDE_SLOP_PX;
		let over = null;
		if (!refused) {
			// The first card not above the pointer, by where the cards were before the drag.
			let at = bottoms.findIndex((bottom) => y < bottom);
			if (at < 0) at = cards.length - 1;
			const target = at === index ? null : tabDrop(cards, index, at);
			over = target && { key: keyOf(cards[target.mark]), tab: target.tab, after: target.after };
		}
		drag = { ...drag, x, y: screenY, offset: Math.min(Math.max(screenY - drag.startY + moved, reach.up), reach.down), over, refused };
	}

	function dragTo(event: PointerEvent) {
		if (!drag || !dragFrame) return;
		dragFrame.x = event.clientX;
		dragFrame.y = event.clientY;
		aim();
		if (!scrolling) scrolling = setTimeout(autoScroll, SCROLL_TICK_MS);
	}

	function grabGroup(event: PointerEvent, workspace: string) {
		if (event.button !== 0 || movingGroup) return;
		event.preventDefault();
		const handle = event.currentTarget as HTMLElement;
		handle.setPointerCapture(event.pointerId);
		const group = handle.closest('.group')!;
		const scroller = scrollerOf(group);
		const box = group.getBoundingClientRect();
		const top = box.top - scrollBox(scroller).top + scroller.scrollTop;
		// In the order shown, which a drop not yet in Herdr's list may have changed.
		const ids = groups.filter((shown) => workspaces.some((listed) => listed.id === shown.workspace)).map((shown) => shown.workspace);
		groupFrame = {
			ids,
			index: ids.indexOf(workspace),
			bottoms: ids.map((id) => group.parentElement!.querySelector(`.group[data-workspace="${CSS.escape(id)}"]`)!.getBoundingClientRect().bottom),
			scroller,
			scrolled: scroller.scrollTop,
			reach: { up: -top, down: scroller.scrollHeight - top - box.height },
			y: event.clientY
		};
		menu = null;
		explainer.dismiss();
		groupDrag = { workspace, startY: event.clientY, offset: 0, over: null };
	}

	/** The workspace under the pointer, counting how far the list has scrolled since the drag began. */
	function aimGroup() {
		if (!groupDrag || !groupFrame) return;
		const { ids, index, bottoms, scroller, scrolled, reach, y: screenY } = groupFrame;
		const moved = scroller.scrollTop - scrolled;
		// The first workspace not above the pointer, by where they were before the drag.
		let at = bottoms.findIndex((bottom) => screenY + moved < bottom);
		if (at < 0) at = ids.length - 1;
		const over = at === index ? null : { workspace: ids[at], after: at > index };
		groupDrag = { ...groupDrag, offset: Math.min(Math.max(screenY - groupDrag.startY + moved, reach.up), reach.down), over };
	}

	function dragGroupTo(event: PointerEvent) {
		if (!groupDrag || !groupFrame) return;
		groupFrame.y = event.clientY;
		aimGroup();
		if (!scrolling) scrolling = setTimeout(autoScroll, SCROLL_TICK_MS);
	}

	async function dropGroup(event: PointerEvent) {
		if (!groupDrag) return;
		const { workspace, over } = groupDrag;
		groupDrag = null;
		groupFrame = null;
		stopScrolling();
		if (event.type !== 'pointerup' || !over) return;
		movingGroup = workspace;
		const shown = moveBeside(
			groups.map((group) => group.workspace),
			(id) => id === workspace,
			(id) => id === over.workspace,
			over.after
		);
		shownWorkspaces = shown;
		const outcome = await agentControl.moveWorkspace(workspace, over.workspace);
		movingGroup = null;
		// Failed: Herdr's own order again. Done: kept until Herdr's list agrees, or for a while.
		const forget = () => {
			if (shownWorkspaces === shown) shownWorkspaces = null;
		};
		if (outcome.ok) {
			setTimeout(forget, SHOWN_KEEP_MS);
			toasts.show('ok', `已調整工作區順序${outcome.reason ?? ''}`);
		} else {
			forget();
			toasts.show('failed', `排序失敗：${outcome.reason}`);
		}
	}

	/** How far to scroll this frame: toward the edge the pointer is within SCROLL_EDGE_PX of, more the nearer. */
	function autoScroll() {
		scrolling = null;
		const frame = dragFrame ?? groupFrame;
		if (!frame) return;
		const { scroller, y } = frame;
		const { top, bottom } = visibleEdges(scroller);
		const down = y - (bottom - SCROLL_EDGE_PX);
		const up = top + SCROLL_EDGE_PX - y;
		const near = down > 0 ? Math.min(down / SCROLL_EDGE_PX, 1) : up > 0 ? -Math.min(up / SCROLL_EDGE_PX, 1) : 0;
		if (!near) return;
		// At least a whole pixel, which a scroller that snaps to pixels would otherwise drop.
		const step = Math.sign(near) * Math.max(1, Math.abs(near) * SCROLL_MAX_PX);
		const before = scroller.scrollTop;
		scroller.scrollTop += step;
		// At the end it stops until the pointer moves again.
		if (scroller.scrollTop === before) return;
		aim();
		aimGroup();
		scrolling = setTimeout(autoScroll, SCROLL_TICK_MS);
	}

	function stopScrolling() {
		if (scrolling) clearTimeout(scrolling);
		scrolling = null;
	}

	function drop(event: PointerEvent, agent: Agent) {
		if (!drag) return;
		const { over, refused } = drag;
		drag = null;
		dragFrame = null;
		stopScrolling();
		if (event.type !== 'pointerup') return;
		if (refused) toasts.show('info', '不能拖到別的工作區，已放回原位。');
		else if (over) void moveTab(agent, over);
	}

	/** Show the tab's cards where they were dropped, then ask Herdr to move it there. */
	async function moveTab(agent: Agent, over: { tab: string; after: boolean }) {
		const { workspace, tab } = agent.herdr;
		// A card listed only from its switch has no tab to land next to; Herdr will refuse it.
		if (!over.tab) return void act(agent, () => agentControl.moveTab(agent.id, place(agent), over.tab), '已調整分頁順序', '排序失敗');
		const cards = groups.find((group) => group.workspace === workspace)?.agents ?? [];
		const shown = moveBeside(
			cards,
			(card) => card.herdr.tab === tab,
			(card) => card.herdr.tab === over.tab,
			over.after
		).map(keyOf);
		shownCards = { ...shownCards, [workspace]: shown };
		const ok = await act(agent, () => agentControl.moveTab(agent.id, place(agent), over.tab), '已調整分頁順序', '排序失敗');
		// Done: kept until Herdr's list agrees, or for a while. Failed: Herdr's own order again, even
		// over a later drop's order, which counted this move as made.
		if (ok) setTimeout(() => forgetCards(workspace, shown), SHOWN_KEEP_MS);
		else forgetCards(workspace, null);
	}

	const place = (agent: Agent) => ({ workspace: agent.herdr.workspace, tab: agent.herdr.tab });

	/** One move or rename at a time per card; the list the server reads again afterwards shows the outcome. Whether it was done. */
	async function act(agent: Agent, call: () => ReturnType<typeof agentControl.moveTab>, done: string, failed: string) {
		const key = keyOf(agent);
		busy[key] = true;
		const outcome = await call();
		delete busy[key];
		if (outcome.ok) toasts.show('ok', `${done}${outcome.reason ?? ''}`);
		else toasts.show('failed', `${failed}：${outcome.reason}`);
		return outcome.ok;
	}

	function openMenu(agent: Agent, x: number, y: number) {
		renaming = null;
		explainer.dismiss();
		menu = { agent, x, y };
	}

	function contextMenu(event: MouseEvent, agent: Agent) {
		if (!agent.inHerdr || renaming === keyOf(agent)) return;
		event.preventDefault();
		// Opened from the keyboard: by the card, not where the pointer happens to be.
		if (event.clientX === 0 && event.clientY === 0) {
			const box = (event.currentTarget as HTMLElement).getBoundingClientRect();
			openMenu(agent, box.left + 16, box.top + 16);
		} else openMenu(agent, event.clientX, event.clientY);
	}

	function pressStart(event: PointerEvent, agent: Agent) {
		longPress(event, agent.inHerdr && renaming !== keyOf(agent), (x, y) => openMenu(agent, x, y));
	}

	/** A touch held still opens a menu where it is. */
	function longPress(event: PointerEvent, allowed: boolean, opens: (x: number, y: number) => void) {
		pressed = false;
		cancelPress();
		if (event.pointerType !== 'touch' || !allowed) return;
		const { clientX: x, clientY: y } = event;
		press = {
			x,
			y,
			timer: setTimeout(() => {
				press = null;
				pressed = true;
				opens(x, y);
			}, LONG_PRESS_MS)
		};
	}

	/** Open the heading's menu below it, so its name stays in view, and read what closing the
	 *  workspace would take with it. */
	async function openWorkspaceMenu(workspace: string, label: string, x: number, heading: HTMLElement) {
		const y = heading.getBoundingClientRect().bottom + 2;
		renaming = null;
		explainer.dismiss();
		const reading = ++menuReads;
		menu = { workspace, label, contents: null, x, y };
		const read = await agentControl.workspaceContents(workspace);
		// Closed, or another menu opened, meanwhile: this read is not the one shown.
		if (reading !== menuReads || !menu || !('workspace' in menu)) return;
		menu = { ...menu, contents: read.ok ? read.contents : { reason: read.reason } };
	}

	function workspaceContextMenu(event: MouseEvent, workspace: string, label: string) {
		if ((event.target as Element).closest('button, .workspace-grip')) return;
		event.preventDefault();
		const heading = event.currentTarget as HTMLElement;
		// Opened from the keyboard: by the heading, not where the pointer happens to be.
		const x = event.clientX === 0 && event.clientY === 0 ? heading.getBoundingClientRect().left + 16 : event.clientX;
		void openWorkspaceMenu(workspace, label, x, heading);
	}

	function startCloseWorkspace(workspace: string, contents: WorkspaceContents) {
		menu = null;
		confirming = { workspace, contents };
	}

	async function closeWorkspace() {
		if (!confirming) return;
		const { workspace, contents } = confirming;
		confirming = null;
		closingGroup = workspace;
		const outcome = await agentControl.closeWorkspace(workspace, contents);
		closingGroup = null;
		if (outcome.ok) toasts.show('ok', `已關閉工作區「${contents.label}」${outcome.reason ?? ''}`);
		else toasts.show('failed', `關閉工作區失敗：${outcome.reason}`);
	}

	function pressMove(event: PointerEvent) {
		if (press && Math.hypot(event.clientX - press.x, event.clientY - press.y) > PRESS_SLOP_PX) cancelPress();
	}

	function cancelPress() {
		if (press) clearTimeout(press.timer);
		press = null;
	}

	function open(id: string) {
		if (pressed) pressed = false;
		else onopen(id);
	}

	// A drag cut short by the list going away stops scrolling.
	$effect(() => stopScrolling);

	// Kept on the screen, however close to its edge it was opened; its first item that can be used takes the focus.
	$effect(() => {
		if (!menu || !menuBox) return;
		const { width, height } = menuBox.getBoundingClientRect();
		menuBox.style.left = `${Math.max(8, Math.min(menu.x, innerWidth - width - 8))}px`;
		menuBox.style.top = `${Math.max(8, Math.min(menu.y, innerHeight - height - 8))}px`;
		menuBox.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus();
	});

	function closeAgent(agent: Agent) {
		menu = null;
		if (agent.id) void agentClosing.close({ ...agent, id: agent.id });
	}

	function startRename(agent: Agent) {
		menu = null;
		renaming = keyOf(agent);
	}

	function renameKeys(event: KeyboardEvent, agent: Agent) {
		// Enter that picks an input method's candidate is not the user's Enter.
		if (event.isComposing) return;
		if (event.key === 'Escape') renaming = null;
		if (event.key !== 'Enter') return;
		event.preventDefault();
		const label = (event.currentTarget as HTMLInputElement).value.trim();
		if (!label) return toasts.show('info', '分頁名稱不能空白，沒有送出。');
		renaming = null;
		if (label === agent.herdr.tabPlace?.label) return;
		void act(agent, () => agentControl.renameTab(agent.id, place(agent), label), `分頁已改名為「${label}」`, '改名失敗');
	}

	const editing = (input: HTMLInputElement) => {
		input.focus();
		input.select();
	};
</script>

<svelte:window
	onpointerdown={(event) => {
		if (menu && !menuBox?.contains(event.target as Node)) menu = null;
	}}
	onkeydown={(event) => {
		if (menu && event.key === 'Escape') menu = null;
	}}
	onscroll={() => (menu = null)}
	onresize={() => (menu = null)}
/>

{#each groups as group (group.workspace)}
	{@const listed = workspaces.some((workspace) => workspace.id === group.workspace)}
	<section
		class="group"
		class:dragging={groupDrag?.workspace === group.workspace}
		class:drop-before={groupDrag?.over?.workspace === group.workspace && !groupDrag.over.after}
		class:drop-after={groupDrag?.over?.workspace === group.workspace && groupDrag.over.after}
		class:busy={movingGroup === group.workspace || closingGroup === group.workspace}
		data-workspace={group.workspace}
		style:transform={groupDrag?.workspace === group.workspace ? `translateY(${groupDrag.offset}px)` : null}
	>
		<!-- svelte-ignore a11y_no_static_element_interactions -->
		<div
			class="heading"
			oncontextmenu={(event) => listed && workspaceContextMenu(event, group.workspace, group.label)}
			onpointerdown={(event) => {
				const heading = event.currentTarget;
				longPress(event, listed && !(event.target as Element).closest('button, .workspace-grip'), (x) => openWorkspaceMenu(group.workspace, group.label, x, heading));
			}}
			onpointermove={pressMove}
			onpointerup={cancelPress}
			onpointercancel={cancelPress}
		>
			<h3>{group.label}</h3>
			<!-- Only a workspace Herdr lists can take a new tab or move. -->
			{#if listed && testDevice.view}
				<span class="workspace-grip locked" title={TEST_DEVICE_DENIED} aria-hidden="true"><Lock size="1em" /></span>
				<button
					type="button"
					class="new"
					class:current={newIn === group.workspace}
					aria-label="在 {group.label} 開新 Agent"
					title="在 {group.label} 開新 Agent"
					onclick={() => onnew(group.workspace)}
				>
					<Plus size="1.1em" />
				</button>
			{:else if listed}
				<span
					class="workspace-grip"
					title="拖曳調整工作區順序"
					aria-hidden="true"
					onpointerdown={(event) => grabGroup(event, group.workspace)}
					onpointermove={dragGroupTo}
					onpointerup={dropGroup}
					onpointercancel={dropGroup}
				>
					<GripVertical size="1.2em" />
				</span>
				<button
					type="button"
					class="new"
					class:current={newIn === group.workspace}
					aria-label="在 {group.label} 開新 Agent"
					title="在 {group.label} 開新 Agent"
					onclick={() => onnew(group.workspace)}
				>
					<Plus size="1.1em" />
				</button>
			{/if}
		</div>
		{#if trusting.has(group.workspace)}
			<!-- A launch from this workspace's new-agent form waits for the user's folder-trust answer there (#941). -->
			<button type="button" class="trust-wait" data-trust-wait onclick={() => onnew(group.workspace)}>{TRUST_WAIT_TAG} ›</button>
		{/if}
		{#if confirming?.workspace === group.workspace}
			<div class="confirm" role="group" aria-label="確認關閉工作區">
				<p class="warn">{workspaceCloseConfirmText(confirming.contents)}</p>
				<div class="confirm-actions">
					<button type="button" class="danger" data-action="confirm-close-workspace" onclick={closeWorkspace}>確認關閉</button>
					<button type="button" onclick={() => (confirming = null)}>取消</button>
				</div>
			</div>
		{/if}
		{#each group.agents as agent (keyOf(agent))}
			{@const id = agent.id}
			{@const key = keyOf(agent)}
			{@const dragged = drag?.key === key}
			<div
				class="card"
				class:dragging={dragged}
				class:refused={dragged && drag?.refused}
				class:drop-before={drag?.over?.key === key && !drag.over.after}
				class:drop-after={drag?.over?.key === key && drag.over.after}
				class:busy={busy[key]}
				data-card={key}
				data-tab={agent.herdr.tab}
				style:transform={dragged ? `translateY(${drag!.offset}px)` : null}
				role="presentation"
				oncontextmenu={(event) => contextMenu(event, agent)}
				onpointerdown={(event) => pressStart(event, agent)}
				onpointermove={pressMove}
				onpointerup={cancelPress}
				onpointercancel={cancelPress}
			>
				{#if renaming === key}
					<div class="agent renaming" data-agent={id} data-pane={id ? null : agent.herdr.pane}>
						{@render row(agent, true)}
					</div>
				{:else if id}
					<button class="agent" class:current={id === currentId} data-agent={id} {...explaining(agent)} onclick={() => open(id)}>
						{@render row(agent, false)}
					</button>
				{:else}
					<!-- Herdr does not know its session yet, and everything about an agent is keyed by it. -->
					<!-- svelte-ignore a11y_no_static_element_interactions -->
					<div class="agent" data-pane={agent.herdr.pane} {...explaining(agent)}>
						{@render row(agent, false)}
						<span class="pending">Herdr 還沒回報它的 session ID，暫時無法開啟</span>
					</div>
				{/if}
				<!-- Only a tab Herdr lists now can be moved; one listed for its open switch alone is not. -->
				{#if agent.inHerdr && testDevice.locks(id)}
					<span class="grip locked" title={TEST_DEVICE_NOT_OWNED} aria-hidden="true"><Lock size="1em" /></span>
				{:else if agent.inHerdr}
					<span
						class="grip"
						title="拖曳調整分頁順序"
						aria-hidden="true"
						onpointerdown={(event) => grab(event, agent, group.agents)}
						onpointermove={dragTo}
						onpointerup={(event) => drop(event, agent)}
						onpointercancel={(event) => drop(event, agent)}
					>
						<GripVertical size="1.2em" />
					</span>
				{/if}
			</div>
		{:else}
			<p class="empty-workspace">沒有 Agent</p>
		{/each}
	</section>
{:else}
	<p class="none">Herdr 裡沒有 Agent。</p>
{/each}

{#if drag?.refused}
	<div class="refuse-tip" style:left="{drag.x + 14}px" style:top="{drag.y + 14}px">不能拖到別的工作區</div>
{/if}

{#if menu && 'agent' in menu}
	<!-- The card as the list has it now, so whether it can be closed follows a change made while the menu is open. -->
	{@const opened = menu.agent}
	{@const target = agents.find((agent) => keyOf(agent) === keyOf(opened)) ?? opened}
	{@const duty = dutyOf(target)}
	{@const blocked = agentClosing.blocked(target)}
	{@const closing = agentClosing.closing(target.id)}
	<div class="menu" bind:this={menuBox}>
		{#if duty}
			<div class="duty"><DutyText {duty} /></div>
		{/if}
		<div role="menu" aria-label="分頁">
			<button type="button" role="menuitem" data-action="rename" disabled={testDevice.locks(target.id)} onclick={() => startRename(target)}>改分頁名稱</button>
			<!-- At once, with no confirmation; the agent page's own close still asks first. A test
			     device's lock is the first reason, so its one note says why both are off. -->
			<button
				type="button"
				role="menuitem"
				data-action="close"
				class:danger-text={!blocked && !closing}
				disabled={blocked !== null || closing}
				onclick={() => closeAgent(target)}>{closing ? '關閉中…' : '關閉'}</button
			>
			{#if blocked}
				<p class="menu-note" data-note="close">{blocked}</p>
			{/if}
		</div>
	</div>
{:else if menu}
	{@const { workspace, contents } = menu}
	<div class="menu" bind:this={menuBox}>
		<div role="menu" aria-label="工作區 {menu.label}">
			{#if testDevice.view}
				<button type="button" role="menuitem" disabled>關閉工作區</button>
				<p class="menu-note">{TEST_DEVICE_DENIED}</p>
			{:else if contents && !('reason' in contents) && !contents.own}
				<button type="button" role="menuitem" class="danger-text" onclick={() => startCloseWorkspace(workspace, contents)}>關閉工作區</button>
			{:else}
				<button type="button" role="menuitem" disabled>關閉工作區</button>
				<p class="menu-note">
					{#if contents === null}讀取工作區內容中…{:else if 'reason' in contents}讀不到工作區內容：{contents.reason}{:else}{WORKSPACE_OWN_REASON}{/if}
				</p>
			{/if}
		</div>
	</div>
{/if}

{#if explainer.tip && explained}
	{@const duty = dutyOf(explained)}
	<ExplainTip id="agent-tip" place={explainer.tip}>
		<strong>{explained.name}</strong>
		<span>{AGENT_STATUS_LABEL[explained.status]}（{explained.statusSource === 'hcom' ? 'HCOM' : 'Herdr'}）・{explained.client}・{AGENT_HCOM_LABEL[explained.hcom]}</span>
		{#if explained.herdr.tabPlace}<span>分頁 {explained.herdr.tabPlace.label}</span>{/if}
		<span class="tip-folder">{explained.folder}</span>
		{#if duty}
			<hr class="rule" />
			<DutyText {duty} />
		{/if}
	</ExplainTip>
{/if}

{#snippet row(agent: Agent, edit: boolean)}
	<span class="who">
		<StatusMark status={AGENT_MARK[agent.status]} decorative />
		{#if edit}
			<input
				class="rename"
				aria-label="分頁名稱"
				value={agent.herdr.tabPlace?.label ?? ''}
				onkeydown={(event) => renameKeys(event, agent)}
				onblur={() => {
					if (renaming === keyOf(agent)) renaming = null;
				}}
				{@attach editing}
			/>
		{:else}
			<AgentCardName {agent} />
		{/if}
		{#if agent.controller}
			<span class="tag" title="LAT 主控">主控</span>
		{/if}
		{#if testDevice.view && !testDevice.locks(agent.id)}
			<span class="tag mine" title="這台測試裝置建立的，可以操作">自己建立</span>
		{/if}
		{#if agent.switch && !agent.restartActivity}
			<span class="tag unfinished" title={agent.inHerdr ? '模型切換未完成' : '模型切換未完成，已不在 Herdr 的清單上'}>切換未完成</span>
		{/if}
	</span>
	<span class="facts">
		<span class="status" class:asking={agent.asking}>{restartActivityText(agent.restartActivity) ?? (agent.agyTerminal === 'waiting' ? AGY_TERMINAL_WAIT : agent.asking ? ASKING_STATUS_TEXT : agent.agyTerminal === 'unknown' ? AGY_TERMINAL_UNKNOWN : AGENT_STATUS_LABEL[agent.status])}</span>
		<span>{agent.client}</span>
		<!-- Linked shows nothing: the badge appears only when hcom does not reach the agent. -->
		{#if agent.hcom !== 'linked'}<HcomBadge hcom={agent.hcom} />{/if}
	</span>
	<span class="folder">{folderName(agent.folder)}</span>
{/snippet}

<style>
	/* Laid out like the column it sits in, which lists its children this far apart. */
	.group {
		position: relative;
		display: flex;
		flex-direction: column;
		gap: 0.35rem;
	}
	.group.dragging {
		background: var(--surface);
	}
	.heading {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 0.25rem;
		margin: 0.9rem 0 0.1rem;
	}
	/* No text selection or callout under a long press, which opens the workspace's menu instead. */
	.heading {
		-webkit-touch-callout: none;
		user-select: none;
	}
	.trust-wait {
		display: block;
		box-sizing: border-box;
		width: 100%;
		min-height: 44px;
		margin: 0.2rem 0;
		padding: 0.4rem 0.6rem;
		border: 2px solid var(--warn);
		border-radius: var(--radius);
		background: var(--surface);
		color: var(--warn);
		font-weight: 700;
		text-align: start;
	}
	.group:first-child > .heading {
		margin-top: 0.2rem;
	}
	h3 {
		flex: 1;
		margin: 0;
		min-width: 0;
		font-size: max(0.8rem, var(--min-font, 0px));
		font-weight: 600;
		color: var(--muted);
		overflow-wrap: anywhere;
	}
	/* As tall as the roster's tools, and a finger wide. */
	.new {
		flex: none;
		display: inline-flex;
		align-items: center;
		justify-content: center;
		box-sizing: border-box;
		width: 2.2rem;
		height: 2.2rem;
		padding: 0;
		color: var(--text);
	}
	.new.current {
		background: var(--selected-bg);
		color: var(--selected-text);
	}
	/* A finger wide; touching it drags instead of scrolling the list. */
	.workspace-grip {
		flex: none;
		display: flex;
		align-items: center;
		justify-content: center;
		width: 2.2rem;
		height: 2.2rem;
		color: var(--muted);
		cursor: grab;
		touch-action: none;
	}
	.workspace-grip:hover {
		color: var(--text);
	}
	.dragging > .heading .workspace-grip {
		cursor: grabbing;
	}
	.empty-workspace {
		margin: 0;
		font-size: max(0.8rem, var(--min-font, 0px));
		color: var(--muted);
	}
	/* No text selection or callout under a long press, which opens the card's menu instead. */
	.card {
		position: relative;
		display: flex;
		flex-direction: column;
		min-width: 0;
		-webkit-touch-callout: none;
		user-select: none;
	}
	.agent {
		display: flex;
		flex-direction: column;
		gap: 0.15rem;
		min-width: 0;
		text-align: left;
		padding: 0.55rem 0.6rem;
	}
	/* Room for the handle, which lies over the card's right edge. */
	.card:has(.grip) > .agent {
		padding-right: 2.6rem;
	}
	/* A finger wide and as tall as the card; touching it drags instead of scrolling the list. */
	.grip {
		position: absolute;
		top: 0;
		right: 0;
		bottom: 0;
		display: flex;
		align-items: center;
		justify-content: center;
		width: 2.4rem;
		color: var(--muted);
		cursor: grab;
		touch-action: none;
	}
	.grip:hover {
		color: var(--text);
	}
	.dragging {
		z-index: 2;
		opacity: 0.85;
		box-shadow: 0 4px 16px rgb(0 0 0 / 0.35);
	}
	.dragging .grip {
		cursor: grabbing;
	}
	.refused {
		opacity: 0.5;
	}
	.refused .grip {
		cursor: not-allowed;
	}
	/* Where the dragged tab would land: a line on the side of the card it would go, drawn over the
	   dragged card, which may cover it. */
	.drop-before::before,
	.drop-after::after {
		content: '';
		position: absolute;
		z-index: 3;
		left: 0;
		right: 0;
		height: 3px;
		border-radius: 2px;
		background: var(--accent);
	}
	.drop-before::before {
		top: -0.25rem;
	}
	.drop-after::after {
		bottom: -0.25rem;
	}
	/* Its tab is being moved or renamed. */
	.busy {
		opacity: 0.6;
	}
	.busy .grip {
		cursor: progress;
	}
	div.agent.renaming {
		border-style: solid;
		border-color: var(--accent);
	}
	/* No taller than the title it stands in for, so the card keeps its height. */
	.rename {
		flex: 1 1 auto;
		min-width: 0;
		padding: 0 0.4rem;
		font: inherit;
		font-family: var(--mono);
		font-weight: 600;
		color: var(--text);
	}
	.refuse-tip,
	.menu {
		position: fixed;
		z-index: 20;
		border: 1px solid var(--line);
		border-radius: var(--radius);
		background: var(--surface);
		box-shadow: 0 4px 16px rgb(0 0 0 / 0.35);
	}
	.refuse-tip {
		padding: 0.3rem 0.6rem;
		border-color: var(--danger);
		color: var(--danger);
		font-size: max(0.8rem, var(--min-font, 0px));
		pointer-events: none;
	}
	.menu {
		left: 0;
		top: 0;
		padding: 0.25rem;
	}
	/* Above the menu's items: what the controller is responsible for. */
	.menu .duty {
		display: flex;
		flex-direction: column;
		max-width: min(18rem, 70vw);
		padding: 0.3rem 0.5rem 0.45rem;
		margin-bottom: 0.25rem;
		border-bottom: 1px solid var(--line);
		font-size: max(0.8rem, var(--min-font, 0px));
		overflow-wrap: anywhere;
	}
	.tip-folder {
		font-family: var(--mono);
		color: var(--muted);
	}
	/* Between where the agent is and its duty. */
	.rule {
		width: 100%;
		margin: 0.3rem 0;
		border: 0;
		border-top: 1px solid var(--line);
	}
	.menu-note {
		max-width: min(18rem, 70vw);
		margin: 0;
		padding: 0.2rem 0.5rem 0.4rem;
		font-size: max(0.8rem, var(--min-font, 0px));
		color: var(--muted);
		overflow-wrap: anywhere;
	}
	.menu .danger-text {
		color: var(--danger);
	}
	/* The workspace close, asked for and waiting for the user's word. */
	.confirm {
		display: flex;
		flex-direction: column;
		gap: 0.4rem;
		padding: 0.5rem 0.6rem;
		border: 1px solid var(--danger);
		border-radius: var(--radius);
	}
	.confirm .warn {
		margin: 0;
		overflow-wrap: anywhere;
	}
	.confirm-actions {
		display: flex;
		gap: 0.4rem;
	}
	.confirm-actions button {
		min-height: 2.4rem;
	}
	button.danger {
		color: var(--danger);
		border-color: var(--danger);
	}
	.menu button {
		display: block;
		width: 100%;
		min-height: 2.4rem;
		border: none;
		text-align: left;
	}
	.agent.current {
		border-color: var(--accent);
	}
	.who,
	.facts {
		display: flex;
		align-items: center;
		gap: 0.4rem;
		min-width: 0;
	}
	.folder {
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.tag {
		flex: none;
		padding: 0 0.4rem;
		border: 1px solid var(--accent);
		border-radius: var(--radius-pill);
		color: var(--accent);
		font-size: max(0.7rem, var(--min-font, 0px));
	}
	.tag.mine {
		border-color: var(--ok);
		color: var(--ok);
	}
	.grip.locked,
	.workspace-grip.locked {
		cursor: not-allowed;
	}
	.tag.unfinished {
		border-color: var(--warn);
		color: var(--warn);
	}
	.facts,
	.folder {
		font-size: max(0.8rem, var(--min-font, 0px));
		color: var(--muted);
	}
	.facts {
		flex-wrap: wrap;
		gap: 0 0.6rem;
	}
	.status {
		color: var(--text);
	}
	.status.asking {
		color: var(--warn);
		font-weight: 700;
	}
	/* Not a button: framed like one, but nothing to press. */
	div.agent {
		border: 1px dashed var(--line);
		border-radius: var(--radius);
		background: var(--surface);
	}
	.pending {
		font-size: max(0.8rem, var(--min-font, 0px));
		color: var(--muted);
	}
	.none {
		margin: 0.5rem 0;
		color: var(--muted);
	}

	:global(:root[data-theme='light']) .agent.current {
		border-color: var(--text);
		outline: 2px solid var(--text);
		outline-offset: -3px;
	}
</style>
