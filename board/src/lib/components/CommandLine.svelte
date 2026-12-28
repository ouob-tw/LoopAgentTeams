<script lang="ts">
	// The command line at the bottom of the screen: `@name message` goes to that controller, a line
	// without a name to the controller that is open. The recipient's model and effort sit beside the
	// send button. An idle or closed controller is woken instead. A pop-up behind the options button
	// holds the permission switch of the open agent, or of the page's controller as Herdr lists it, the
	// page's controller's unattended mode, a wake's other options while waking, and on a computer while a 終端分頁 is shown its 組合鍵
	// (ComboKeys); a phone shows the button only when it holds something. A phone can put the line
	// away behind a floating button, to read more of the page; what was typed
	// stays, also across a reload. While an agent's page is open, a line without a name goes to that
	// agent instead, from a draft of its own, also kept across a reload; while it works, a stop button
	// sits beside the send button, whether or not anything is typed.
	// A controller closed for its event task is sent to as a running one, so one back by then gets it;
	// the server refuses while it is closed, which a line over the box says beforehand, with the task's link.
	// A line for the closed agent whose page is open, from the 已關閉 section, brings its conversation back
	// with that text as its first message, once. Text and files stay in the box, locked while it is under way,
	// until the board's record shows that this message brought it back (bringing.ts), also after a reload.
	// A controller's page on the Herdr tab is written to as the controller it is, from the controllers' draft.
	// A controller in a turn in a Herdr pane is interrupted the same way, while nothing is typed; its
	// turn is read from the Herdr tab's list of agents, not from its LAT status.
	// Files attached to a draft go with it, their paths in a block at the end of the message.
	// 直打 (a phone's 終端分頁) puts a box of its own in the place of this one, which stays as it is
	// underneath with its draft and files; what 直打 did not send shows over it (DirectKept.svelte)
	// until the user adds it here.
	// The box hints the skills of whoever the line goes to, by its client and the folder it works in.
	import ArrowUp from '@lucide/svelte/icons/arrow-up';
	import ChevronDown from '@lucide/svelte/icons/chevron-down';
	import Grid3x3 from '@lucide/svelte/icons/grid-3x3';
	import MessageSquare from '@lucide/svelte/icons/message-square';
	import SlidersHorizontal from '@lucide/svelte/icons/sliders-horizontal';
	import Square from '@lucide/svelte/icons/square';
	import { MediaQuery } from 'svelte/reactivity';
	import { onMount, tick, untrack } from 'svelte';
	import {
		AGENT_HCOM_UNKNOWN_REASON,
		controllerInterruptible
	} from '#lib/board/agent-actions.ts';
	import { agentControl } from '#lib/board/agent-control.svelte.ts';
	import { attaching } from '#lib/board/attaching.svelte.ts';
	import { withAttachments } from '#lib/board/attachments.ts';
	import { lastSegment, shortName } from '#lib/board/agents.ts';
	import { agentBoxes, boxOf } from '#lib/board/agent-boxes.svelte.ts';
	import { outcomeOf, unedited, type KeptFile } from '#lib/board/bringing.ts';
	import { newId } from '#lib/board/new-id.ts';
	import { closedResumeText, CLOSED_SEND_LABEL, CLOSED_SEND_TEXT, type LineClosed } from '#lib/board/closed-agents.ts';
	import { EVENT_WAIT_REASON } from '#lib/board/event-tasks.ts';
	import { COMMAND_DRAFT_KEY, COMMAND_HIDDEN_KEY, forget, remember, remembered, rememberedText } from '#lib/board/prefs.ts';
	import { parseCommand } from '#lib/board/messages.ts';
	import { unsentLine } from '#lib/board/unsent-line.ts';
	import { enterMakesNewline, messaging } from '#lib/board/messaging.svelte.ts';
	import { switching } from '#lib/board/switching.svelte.ts';
	import { toasts } from '#lib/board/toasts.svelte.ts';
	import { hasPendingAgySwitch } from '#lib/board/agy-switch-request.ts';
	import { AGENT_SWITCH_UNFINISHED_TEXT, NO_CHOICE, SWITCHING_TEXT, restartActivityText, wakeChoice } from '#lib/board/models.ts';
	import { needsWake, type Agent, type Controller, type KnownAgent } from '#lib/board/types.ts';
	import { AGY_CONFIRM_LABEL, AGY_CONFIRM_TEXT, AGY_CONFIRM_UNKNOWN_TEXT } from '#lib/board/agy-confirm.ts';
	import { ABANDON_CONFIRM_TEXT, MESSAGE_TEXT } from '#lib/board/wake.ts';
	import { voice } from '#lib/board/voice.svelte.ts';
	import { screenView } from '#lib/board/screen-view.svelte.ts';
	import { directTyping } from '#lib/board/direct-typing.svelte.ts';
	import { keyPanel } from '#lib/board/key-panel.svelte.ts';
	import AttachButton from './AttachButton.svelte';
	import ComboKeys from './ComboKeys.svelte';
	import AttachmentTray from './AttachmentTray.svelte';
	import DirectBox from './DirectBox.svelte';
	import DirectSwitch from './DirectSwitch.svelte';
	import MessageBox from './MessageBox.svelte';
	import { testDevice } from '#lib/board/test-device.svelte.ts';
	import { TEST_DEVICE_DENIED } from '#lib/board/test-device.ts';
	import VoiceButton from './VoiceButton.svelte';
	import AgentModelPicker from './AgentModelPicker.svelte';
	import AgentPermissionModes from './AgentPermissionModes.svelte';
	import ModelPicker from './ModelPicker.svelte';
	import EventWaitNote from './EventWaitNote.svelte';
	import SendButton from './SendButton.svelte';
	import UnattendedMenu from './UnattendedMenu.svelte';

	let {
		controllers,
		target,
		agent,
		closed,
		agents,
		adopt,
		away = false
	}: {
		controllers: Controller[];
		target: Controller | undefined;
		agent?: KnownAgent;
		/** The closed agent whose page is open: a line without a name brings it back. */
		closed?: LineClosed;
		/** Every agent Herdr lists: whether a controller is in a turn is read from its own. */
		agents: Agent[];
		/** The controller whose page is open on the Herdr tab: what was typed to it as an agent, before
		 *  the board wrote to it as a controller, is moved into the controllers' draft, once. */
		adopt?: string;
		/** Out of the way for now, on any screen: the draft stays, and so does `hidden`. */
		away?: boolean;
	} = $props();

	/** The controllers' draft. */
	let text = $state('');
	let sending = $state(false);
	let agentSending = $state<Record<string, boolean>>({});
	let sent = $state(0);
	let optionsOpen = $state(false);
	let optionsPopup = $state<HTMLElement>();
	/** The send button's width, kept clear at the right of the box's text. */
	let sendWidth = $state(0);
	// Put away while another box is typed in: the keys under it go too, as nothing would be over them.
	$effect(() => {
		if (away) untrack(() => keyPanel.close?.());
	});
	/** Put away on a phone; the wide layout ignores it. */
	let hidden = $state(false);
	let form: HTMLFormElement;
	/** Set once the saved draft is read back, so the empty start does not erase it first. */
	let restored = false;
	onMount(() => {
		hidden = remembered(COMMAND_HIDDEN_KEY, ['1', '0'], '0') === '1';
		text = rememberedText(COMMAND_DRAFT_KEY);
		const stop = agentBoxes.open();
		restored = true;
		if (adopt) adoptDraft(adopt);
		return stop;
	});
	$effect(() => {
		const id = adopt;
		if (id) untrack(() => adoptDraft(id));
	});
	$effect(() => {
		const draft = text;
		if (!restored) return;
		if (draft) remember(COMMAND_DRAFT_KEY, draft);
		else forget(COMMAND_DRAFT_KEY);
	});
	/** Move what the agent box of controller `id` holds into the controllers' one: the text to its end, a
	 *  blank line between when both have some, the files after its own. The agent box is then empty,
	 *  so nothing is moved twice. Nothing is sent. */
	function adoptDraft(id: string) {
		// One on its way to it is cleared or left first (`settleBringing`).
		if (!restored || agentSending[id] || locked(id)) return;
		const old = agentBoxes.text[id];
		const both = old && text ? `${text}\n\n${old}` : old || text;
		// The saved copy goes only once the text is saved in the other box.
		const saved = !old || remember(COMMAND_DRAFT_KEY, both);
		text = both;
		attaching.move(boxOf(id), 'controllers');
		agentBoxes.take(id, !saved);
	}

	/** A text whose wake was lost, with the controller it was for. */
	let lostFor = $state<{ id: string; text: string } | null>(null);
	// Its client gone, the controller's page is the closed agent's, with a box of its own: the text and
	// files go there, or the box shown would look emptied.
	$effect(() => {
		if (!lostFor || closed?.id !== lostFor.id) return;
		const { id, text: lost } = lostFor;
		untrack(() => {
			lostFor = null;
			if (text !== lost || agentBoxes.text[id] || attaching.list(boxOf(id)).length) return;
			agentBoxes.write(id, text);
			attaching.move('controllers', boxOf(id));
			text = '';
		});
	});

	async function setHidden(next: boolean) {
		hidden = next;
		if (next) directTyping.stop();
		if (next) keyPanel.close?.();
		optionsOpen = false;
		remember(COMMAND_HIDDEN_KEY, next ? '1' : '0');
		if (next) return;
		await tick();
		form.querySelector('textarea')?.focus();
	}
	/** The draft of `owner`, whose box it is: an agent's ID, or null for the controllers'. */
	const read = (owner: string | null) => (owner === null ? text : (agentBoxes.text[owner] ?? ''));
	function write(owner: string | null, value: string) {
		if (owner === null) text = value;
		else agentBoxes.write(owner, value);
	}
	const owner = $derived(agent?.id ?? closed?.id ?? null);
	const draft = $derived(read(owner));
	/** Whose attachments the box holds: the open agent's, or the controllers' draft's. */
	const attachOwner = $derived(owner === null ? 'controllers' : boxOf(owner));
	let messageBox = $state<MessageBox>();
	/** Something to send: typed text or an attached file. */
	const filled = $derived(!!draft.trim() || attaching.list(attachOwner).length > 0);
	const named = $derived(draft.trimStart().startsWith('@'));
	/** The open agent is the recipient: a line without a name while its page is open. */
	const toAgent = $derived(agent !== undefined && !named);
	/** How the line names the open agent: its short hcom name, like a controller's, or its tab's name without one. */
	const agentName = $derived(agent ? (agent.hcomName ? `@${shortName(agent)}` : agent.name) : '');
	// Why the open agent cannot be sent to; null when it can. Whether hcom reaches it decides which
	// command carries the text, so until that is known nothing is sent (the server refuses it too).
	const agentBlocked = $derived(
		!agent ? null : restartActivityText(agent.restartActivity) ?? (hasPendingAgySwitch(agent.id) ? SWITCHING_TEXT : !agent.inHerdr || agent.switch ? `${AGENT_SWITCH_UNFINISHED_TEXT}。` : agent.hcom === 'unknown' ? AGENT_HCOM_UNKNOWN_REASON : null)
	);
	// An interrupt presses Esc in its pane through Herdr, whether hcom reaches it or not.
	const stoppable = $derived(
		!!agent && agent.inHerdr && !agent.restartActivity && !agent.switch && agent.status !== 'idle' && agent.status !== 'done'
	);
	let interrupting = $state<Record<string, boolean>>({});
	const command = $derived(parseCommand(draft, controllers, target, true));
	/** A line for the closed agent whose page is open, without a name or naming it (a closed
	 *  controller): it is brought back with it. */
	const toClosed = $derived(closed !== undefined && (!named || (command.ok && command.controller.id === closed.id)));
	const recipient = $derived(toClosed ? controllers.find((candidate) => closed?.controller && candidate.id === closed.id) : command.ok ? command.controller : named || toAgent ? undefined : target);
	/** Why a test device may not send to whom the line is for: an agent or controller it did not start. */
	const testLocked = $derived.by(() => {
		const id = toAgent && agent ? agent.id : (recipient?.id ?? (named ? undefined : (target?.id ?? closed?.id)));
		return id === undefined ? null : testDevice.lockedReason(id);
	});
	/** Why the closed agent whose page is open is not brought back by a message now; null when it is.
	 *  With an event task, its page has the link. */
	const closedResume = $derived(closed ? agentControl.resumeOf(closed) : null);
	const closedBlocked = $derived.by(() => {
		if (!closed) return null;
		if (closed.eventWait) return EVENT_WAIT_REASON;
		if (!closed.listed) return CLOSED_SEND_TEXT;
		if (testDevice.view) return TEST_DEVICE_DENIED;
		return closedResume?.state === 'resuming' ? closedResumeText(closedResume) : null;
	});
	/** A 接回 of the closed agent whose page is open is under way; `closedUncertain`: whether it works is not known. */
	const closedResuming = $derived(closedResume?.state === 'resuming');
	const closedUncertain = $derived(closedResume?.state === 'resuming' && !!closedResume.uncertain);
	// A 接回 that failed may have done so for a file the host no longer has.
	const closedFailed = $derived(closed && closedResume?.state === 'failed' ? `${closed.id} ${closedResume.time}` : null);
	$effect(() => {
		if (closedFailed) untrack(() => void attaching.check(attachOwner));
	});
	/** What is in its box went out, and may still arrive. */
	const locked = (id: string) => agentBoxes.pending[id] !== undefined && !agentBoxes.pending[id].told;
	/** The open agent is back, and whether the message in its box brought it is being looked up. */
	const settling = $derived(toAgent && agent !== undefined && locked(agent.id));
	const lineBlocked = $derived(toAgent ? agentBlocked : restartActivityText(recipient?.restartActivity) ??
		(recipient && hasPendingAgySwitch(recipient.id) ? SWITCHING_TEXT : null));
	const boxDisabled = $derived(lineBlocked !== null || (toClosed && closedBlocked !== null) || settling || testLocked !== null);
	/** Whose turn the stop button interrupts, as the notice names it: the page's own agent or
	 *  controller, never the one a typed `@name` picks; null when it is not in a turn. */
	const stopping = $derived(
		stoppable && agent
			? { id: agent.id, name: agent.name }
			: !agent && !closed && target && !target.restartActivity && controllerInterruptible(target, agents)
				? { id: target.id, name: `@${lastSegment(target.hcomName)}` }
				: null
	);
	/** The event task whom the line goes to is closed for. */
	const eventWait = $derived(toClosed ? undefined : recipient?.eventWait);
	/** It is about whom a message goes to: out of the way while 直打 types to someone else, but never
	 *  while it says why the agent typed to gets nothing. */
	const eventWaitShown = $derived(!directTyping.on || recipient?.id === directTyping.agentId);
	/** The line with 直打's unsent text, which is the page's own agent's, at its end; or why not. */
	const withUnsent = (unsent: string) => {
		const reason = closed ? closedBlocked : (testLocked ?? lineBlocked);
		return reason ? { reason } : unsentLine(draft, unsent, { controller: agent ? undefined : target, controllers });
	};
	export function adding(unsent: string): { names: string | null } | { reason: string } {
		return withUnsent(unsent);
	}
	/** Put it there, by the user's press: from then on it is what the user typed. False when it cannot be. */
	export function addUnsent(unsent: string): boolean {
		const made = withUnsent(unsent);
		if ('reason' in made) return false;
		write(owner, made.line);
		if (hidden) setHidden(false);
		else void tick().then(() => form.querySelector<HTMLTextAreaElement>('.message-box textarea')?.focus());
		return true;
	}
	const waking = $derived(recipient !== undefined && needsWake(recipient));
	const sendLabel = $derived(toClosed ? CLOSED_SEND_LABEL : waking ? '喚醒' : '送出');
	const hinted = $derived(
		toAgent && agent ? { client: agent.client, folder: agent.folder } : toClosed && closed ? { client: closed.client, folder: closed.folder } : recipient ? { client: recipient.client, folder: recipient.workspace } : null
	);
	const skillsFor = $derived(hinted && { ...hinted, addressed: true });

	// The wake's options, by controller ID. '' keeps the current model or effort.
	let model = $state<Record<string, string>>({});
	let effort = $state<Record<string, string>>({});
	/** The resume attempt that stopped the last wake and may be given up, by controller ID. */
	let abandonable = $state<Record<string, string>>({});
	/** Resumed agys whose mode the board could not check, by ID: why, and where the user's confirmation
	 *  is: `held` offers it, `asking` asks, `sending` waits for the board, `unknown` got no answer. */
	let unchecked = $state<Record<string, { reason: string; step: 'held' | 'asking' | 'sending' | 'unknown' }>>({});
	/** Say why a message did not go: for such an agy beside the way out, which a notice would cover. */
	function notSent(to: string, reason: string | null) {
		if (reason?.includes(AGY_CONFIRM_LABEL)) {
			// One being confirmed stays so: it is not to be confirmed twice.
			if (unchecked[to]?.step !== 'sending') unchecked[to] = { reason, step: 'held' };
			if (to === uncheckable) {
				optionsOpen = true;
				return;
			}
		}
		toasts.show('failed', `${reason}（文字還在輸入框裡）`);
	}
	/** Controllers whose abandon confirmation is open. */
	let confirming = $state<Record<string, boolean>>({});

	/** A phone's width: the controls under the box go into one row of their own that scrolls sideways.
	 *  Crossing it rebuilds those controls (an open menu closes; a recording goes on, see VoiceButton);
	 *  the server renders the wide form, so a phone rebuilds them once on load too. */
	const narrow = new MediaQuery('(max-width: 760px)', false);
	const id = $derived(recipient?.id ?? (toClosed && closed ? closed.id : ''));
	const closedAgy = $derived(toClosed && closed?.client === 'agy' && closed.id === id);
	const chosen = $derived(closedAgy
		? { model: agentControl.closedAgyChoices[id]?.model ?? '', effort: agentControl.closedAgyChoices[id]?.effort ?? '' }
		: { model: model[id] ?? '', effort: effort[id] ?? '' });
	/** The page's own controller as Herdr lists it now, not another one an `@name` line names: its permission
	 *  mode is switched as an agent's. */
	const recipientAgent = $derived.by((): KnownAgent | undefined => {
		if (!recipient || recipient.id !== target?.id) return undefined;
		const listed = agents.find((candidate) => candidate.id === recipient.id && candidate.inHerdr);
		return listed?.id ? { ...listed, id: listed.id } : undefined;
	});
	/** Whose permission mode the options pop-up switches: the open agent, or the page's controller. */
	const permissionAgent = $derived.by((): KnownAgent | undefined => {
		const one = toAgent ? agent : recipientAgent;
		return one?.client === 'claude' || one?.client === 'codex' || one?.client === 'agy' ? one : undefined;
	});
	// A wake's only option left to show is giving up the previous resume.
	const wakeOptions = $derived((waking || toClosed) && !!abandonable[id]);
	const uncheckable = $derived(toAgent && agent ? agent.id : id);
	const combos = $derived(screenView.agentId !== null && !screenView.phone);
	/** The page's controller, while the line goes to it, with an unattended mode the board read. */
	const unattendedOf = $derived(!toAgent && recipient && recipient.id === target?.id && recipient.unattended.state !== 'unknown' ? recipient : undefined);
	const hasOptions = $derived(wakeOptions || uncheckable in unchecked || permissionAgent !== undefined || combos || unattendedOf !== undefined);
	const optionsTitle = $derived([permissionAgent && '權限', unattendedOf && '無人模式', wakeOptions && '放棄前一次接回', uncheckable in unchecked && AGY_CONFIRM_LABEL, combos && '組合鍵'].filter(Boolean).join('、') || '目前沒有可用的選項');
	const status = $derived(waking ? switching.status[id] : undefined);

	// The pop-up belongs to one recipient: another one closes it.
	$effect.pre(() => {
		void id;
		void owner;
		optionsOpen = false;
	});
	// Nothing left behind the button (an `@name` line typed on an agent's page) closes it too.
	$effect.pre(() => {
		if (!hasOptions) optionsOpen = false;
	});
	// A press anywhere but the pop-up and its button closes it; what was pressed still gets the press.
	// Decided at the press, before anything is redrawn; the button is looked up then, as a phone's
	// width rebuilds it.
	$effect(() => {
		if (!optionsOpen) return;
		const outside = (event: PointerEvent) => {
			const at = event.target as Node;
			if (!optionsPopup?.contains(at) && !form.querySelector('button.options')?.contains(at)) optionsOpen = false;
		};
		addEventListener('pointerdown', outside, true);
		return () => removeEventListener('pointerdown', outside, true);
	});

	async function submit() {
		const from = owner;
		const files = attachOwner;
		const sentText = draft;
		if (!filled || lineBlocked) return;
		const attached = attaching.ready(files);
		if (!attached.ok) return toasts.show('failed', attached.reason);
		const paths = attached.paths;
		const went = attaching.list(files).map(({ name, size, path }) => ({ name, size, path: path! }));
		if (toAgent && agent) return sendAgent(agent.id, sentText, files, paths);
		if (toClosed && closed) return sendClosed(closed, sentText, went, paths);
		if (sending) return;
		// Names are checked against the board's data at the moment of sending.
		const parsed = paths.length ? parseCommand(withAttachments(sentText, paths), controllers, target, true) : command;
		if (!parsed.ok) return toasts.show('failed', parsed.reason);
		const to = parsed.controller;
		const wake = needsWake(to);
		lostFor = null;
		sending = true;
		const choice = wake ? wakeChoice(status, model[to.id], effort[to.id]) : NO_CHOICE;
		const result = wake
			? await messaging.wake(to.id, parsed.text, choice)
			: await messaging.send(to.id, parsed.text);
		sending = false;
		if (result.ok && read(from) === sentText) write(from, '');
		if (result.ok) attaching.sent(files, paths);
		if (result.ok) {
			delete model[to.id];
			delete effort[to.id];
			delete abandonable[to.id];
			delete unchecked[to.id];
			optionsOpen = false;
			// The button shows it went through; the sent log has the wake's state and any log error.
			sent++;
			return;
		}
		if (result.abandon) {
			abandonable[to.id] = result.abandon;
			optionsOpen = true;
		}
		notSent(to.id, result.reason ?? null);
		if (!result.entryId) {
			if (wake && !result.abandon && from === null) lostFor = { id: to.id, text: sentText };
			return;
		}
		// It may still arrive: cleared then, if nothing was changed (`clearSent`).
		agentBoxes.send(to.id, { id: result.entryId, text: sentText, files: went, told: true });
	}

	async function sendAgent(id: string, sentText: string, files: string, paths: string[]) {
		if (agentSending[id] || agentBlocked || locked(id)) return;
		agentSending[id] = true;
		const result = await agentControl.send(id, withAttachments(sentText, paths));
		agentSending[id] = false;
		if (result.ok && agentBoxes.text[id] === sentText) agentBoxes.write(id, '');
		if (result.ok) attaching.sent(files, paths);
		if (result.ok) {
			sent++;
			delete unchecked[id];
			if (result.reason) toasts.show('failed', result.reason);
			return;
		}
		notSent(id, result.reason ?? null);
	}

	/** Bring the closed agent back with the message as its first one. */
	async function sendClosed(to: LineClosed, sentText: string, went: KeptFile[], paths: string[]) {
		const id = to.id;
		if (agentSending[id] || closedBlocked) return;
		const whole = withAttachments(sentText, paths);
		const parsed = named ? parseCommand(whole, controllers, undefined, true) : null;
		if (parsed && !parsed.ok) return toasts.show('failed', parsed.reason);
		const choice = wakeChoice(status, model[id], effort[id]);
		const attempt = { id: newId(), text: sentText, files: went };
		const before = agentBoxes.send(id, attempt);
		agentSending[id] = true;
		const result = await agentControl.resumeClosed(to, { text: parsed ? parsed.text : whole, id: attempt.id, ...choice });
		agentSending[id] = false;
		if (result.ok) {
			for (const option of [model, effort, abandonable]) delete option[id];
			if (result.reason) toasts.show('failed', result.reason);
			return;
		}
		if (!result.unknown) agentBoxes.refused(id, attempt.id, before);
		if (result.abandon) {
			abandonable[id] = result.abandon;
			if (owner === id) optionsOpen = true;
		}
		toasts.show('failed', `${result.reason}（文字還在輸入框裡）`);
	}

	/** How often the record is looked at, and how many times before the user is told that nobody can tell. */
	const SETTLE_MS = 1_000;
	const SETTLE_LOOKS = 30;
	/** An old "unknown" is looked at this often first: the board looks again as it is asked, at most every 5 s. */
	const UNKNOWN_LOOKS = 8;
	const looking = new Set<string>();
	const inHerdr = (id: string) => agents.some((one) => one.inHerdr && one.id === id);
	/** Herdr runs it, or its open page says it is on its way: Herdr may not know its session yet. */
	const runs = (id: string) => inHerdr(id) || (closed?.id === id && closedResuming);
	// Once an agent a message was sent to while closed is coming back.
	$effect(() => {
		for (const id of Object.keys(agentBoxes.pending)) if (locked(id) && runs(id) && !looking.has(id)) void settleBringing(id);
	});
	/** Empty the box that holds just what went with this send: the agent's own, or the controllers', where a
	 *  running controller's is. False when the user has changed it since. */
	function clearSent(id: string): boolean {
		const went = agentBoxes.pending[id];
		const boxes = controllers.some((one) => one.id === id) ? [id, null] : [id];
		for (const from of boxes) {
			const files = from === null ? 'controllers' : boxOf(from);
			if (!unedited(went, read(from), attaching.list(files).map((file) => file.path))) continue;
			agentBoxes.settled(id);
			if (from === null) text = '';
			else agentBoxes.take(id);
			attaching.sent(files, went.files.map((file) => file.path));
			if (agent?.id === id || target?.id === id) sent++;
			return true;
		}
		return false;
	}
	/** Clear the agent's box if its message is what brought it back and is still all it holds; else it
	 *  stays, the user's to send. Only the board's own record decides. Not told by it after a while, the
	 *  user is told so and gets the box back. */
	async function settleBringing(id: string) {
		looking.add(id);
		// Only looks while Herdr runs it count: until then its closed page says how it goes, and an agent that
		// shows up late is looked at anew before its box is let go.
		let looks = 0;
		while (locked(id) && runs(id)) {
			const sentId = agentBoxes.pending[id].id;
			const entries = await messaging.load(id);
			// Closed again, settled by another tab or sent anew meanwhile: this read does not tell of it.
			if (agentBoxes.pending[id]?.id !== sentId || !runs(id)) continue;
			if (inHerdr(id)) looks++;
			const outcome = entries ? outcomeOf(entries, sentId) : 'waiting';
			// With its request still out, its entry may not be written yet.
			const waiting = outcome === 'waiting' || outcome === 'unknown' || (outcome === 'not' && agentSending[id]);
			if (waiting && looks >= (outcome === 'unknown' ? UNKNOWN_LOOKS : SETTLE_LOOKS)) {
				agentBoxes.told(id);
				const name = agents.find((one) => one.id === id)?.hcomName;
				toasts.show('failed', `${name ? `@${lastSegment(name)}：` : ''}${MESSAGE_TEXT.unknown}。（文字還在輸入框裡）`);
			} else if (waiting) {
				await new Promise((resolve) => setTimeout(resolve, SETTLE_MS));
			} else if (outcome === 'not' || !clearSent(id)) {
				agentBoxes.settled(id);
				const lost = entries?.find((one) => one.kind === 'wake' && one.id === sentId);
				if (lost?.kind === 'wake' && lost.message === 'lost' && lost.messageReason) toasts.show('failed', `${lost.messageReason}（文字還在輸入框裡）`);
			}
		}
		looking.delete(id);
		if (!runs(id)) return;
		agentSending[id] = false;
		// Its page is the running controller's by now, written to from the controllers' draft.
		if (adopt === id) adoptDraft(id);
	}
	// A send the user was told of is asked about only once each time its agent is seen running: the board
	// tells open pages when it finds the message after all, and any other read of the record will do.
	const asked = new Set<string>();
	$effect(() => {
		for (const [id, went] of Object.entries(agentBoxes.pending)) {
			if (!went.told) continue;
			if (!runs(id)) asked.delete(id);
			else if (!asked.has(id)) {
				asked.add(id);
				void messaging.load(id);
			}
			const outcome = outcomeOf(messaging.sent[id] ?? [], went.id);
			if (outcome === 'delivered') untrack(() => !clearSent(id) && agentBoxes.settled(id));
		}
	});

	async function interrupt() {
		if (!stopping) return;
		// The notice names the one interrupted, even if another one is open by the time it answers.
		const { id, name } = stopping;
		interrupting[id] = true;
		const result = await agentControl.interrupt(id);
		interrupting[id] = false;
		toasts.show(result.ok ? 'ok' : 'failed', result.ok ? `已對 ${name} 送出 Esc。${result.reason ?? ''}` : (result.reason ?? '中斷失敗'));
	}

	async function confirmAgy() {
		const target = uncheckable;
		if (unchecked[target]?.step !== 'asking') return;
		unchecked[target].step = 'sending';
		const result = await agentControl.confirmAgy(target);
		// A message that went through meanwhile has settled it.
		if (!(target in unchecked)) return;
		if (result.ok) {
			delete unchecked[target];
			toasts.show('ok', '已確認，請再按一次送出。');
			return;
		}
		const reason = result.unknown ? AGY_CONFIRM_UNKNOWN_TEXT : (result.reason ?? '確認失敗');
		unchecked[target] = { reason, step: result.unknown ? 'unknown' : 'held' };
		// Beside the way out where that is in view; else as a notice.
		if (target !== uncheckable || !optionsOpen) toasts.show('failed', reason);
	}

	async function abandon() {
		const target = id;
		const wakeId = abandonable[target];
		delete confirming[target];
		const result = await messaging.abandon(target, wakeId);
		if (result.ok) delete abandonable[target];
		toasts.show(result.ok ? 'ok' : 'failed', result.ok ? `已放棄前一次接回，可以再按「${sendLabel}」。` : (result.reason ?? '放棄失敗'));
	}
</script>

{#snippet attachAndVoice()}
	<span class="attach-slot"><AttachButton owner={attachOwner} disabled={boxDisabled || directTyping.on} /></span>
	{#if voice.unlocked}
		<span class="voice-slot"><VoiceButton picker disabled={boxDisabled || directTyping.on} key="command-line" oninsert={(text) => messageBox?.insert(text)} /></span>
	{/if}
{/snippet}

{#snippet picker()}
{#if toAgent && agent}
	<div class="pill-slot" inert={testLocked !== null}>
		<AgentModelPicker {agent} />
	</div>
{:else if !toClosed || (recipient && !closedBlocked)}
	<div class="pill-slot" inert={testLocked !== null}>
		<ModelPicker
			controller={recipient}
			{chosen}
			onchoose={(kind, value) => {
				if (closedAgy) agentControl.chooseClosedAgy(id, kind, value);
				else (kind === 'model' ? model : effort)[id] = value;
			}}
		/>
	</div>
{/if}
{/snippet}

{#snippet optionsButton()}
<!-- Always there on a wide screen, so the box keeps its width whoever it is for; a phone shows
     it only when it holds something. -->
{#if !toClosed || !closedBlocked}
	<button
		type="button"
		class="options"
		class:idle={!hasOptions}
		aria-label="選項"
		title={optionsTitle}
		aria-expanded={optionsOpen}
		disabled={!hasOptions || testLocked !== null}
		onclick={() => (optionsOpen = !optionsOpen)}
	>
		<SlidersHorizontal size="1.1em" />
	</button>
{/if}
{/snippet}

{#snippet keysToggle()}
{#if keyPanel.toggle}
	<!-- The 按鍵面板 under the line, where the on-screen keyboard was (DockKeys.svelte). A press keeps
	     the focus where it is, so the box it was in is known, and gets it back. -->
	<button
		type="button"
		class="keys-toggle"
		aria-label="按鍵"
		aria-pressed={keyPanel.shown}
		title={keyPanel.shown ? '收起按鍵，回到打字' : '顯示按鍵'}
		onpointerdown={(event) => event.preventDefault()}
		onclick={() => keyPanel.toggle?.()}
	>
		<Grid3x3 size="1.2em" aria-hidden="true" />
	</button>
{/if}
{/snippet}

{#snippet sendIcon()}<ArrowUp size="1.2em" />{/snippet}

<form
	bind:this={form}
	class="cmd"
	class:hidden
	class:away
	class:direct={directTyping.on}
	onsubmit={(event) => {
		event.preventDefault();
		void submit();
	}}
>
	<!-- The paperclip and the mic sit before the box as they do in a message box of its own, and the
	     files above both; placed here so a phone can move them to the row under the box. The send
	     button sits inside the box at its right edge; the box keeps its text clear of it. -->
	{#if eventWait && eventWaitShown}<div class="event-wait"><EventWaitNote task={eventWait} /></div>{/if}
	<div class="field">
		<div class="tray-slot"><AttachmentTray owner={attachOwner} locked={(toClosed && closedResuming) || settling} /></div>
		<div class="field-row">
			{#if narrow.current}<DirectSwitch />{:else}{@render attachAndVoice()}<DirectSwitch />{/if}
			<div class="box" style:--send-w="{sendWidth}px">
				{#if directTyping.on}<DirectBox />{/if}
				<MessageBox
					bind:this={messageBox}
					bind:value={() => draft, (value) => write(owner, value)}
					label={toAgent && agent ? `指令列：傳話給 ${agentName}` : toClosed && closed ? `指令列：${closedBlocked ? '' : '接回並傳話給 '}@${lastSegment(closed.hcomName)}${closedBlocked ? ' 已關閉' : ''}` : recipient ? `指令列：${waking ? '喚醒' : '傳話給'} @${lastSegment(recipient.hcomName)}` : '指令列'}
					placeholder={testLocked
						? testLocked
						: lineBlocked
						? lineBlocked
						: toClosed && closedBlocked
							? closedBlocked
							: `${toClosed && closed ? `傳話給 @${lastSegment(closed.hcomName)}` : agent ? `傳話給 ${agentName}` : '@名稱 指定主控'}・${enterMakesNewline.current ? 'Enter 換行・按鈕送出' : 'Enter 送出・Shift+Enter 換行'}`}
					disabled={boxDisabled}
					attachTo={attachOwner}
					tools={false}
					{skillsFor}
					onsend={submit}
				/>
				<!-- A wake or 接回 keeps its word: it brings the recipient back and spends quota. The stop button, only
				     while a turn runs, sits left of the send button. -->
				<span class="send-slot" bind:clientWidth={sendWidth}>
					{#if stopping}
						<button
							type="button"
							class="primary send square stop"
							aria-label="中斷這一回合"
							title="中斷這一回合（等同在它的終端機按 Esc）"
							data-action="interrupt"
							disabled={interrupting[stopping.id] || testDevice.locks(stopping.id)}
							onclick={() => ((optionsOpen = false), interrupt())}
						>
							<Square size="1em" fill="currentColor" />
						</button>
					{/if}
					<SendButton
						class="send"
						label={sendLabel}
						icon={waking || (toClosed && (!closedBlocked || closedResuming)) ? undefined : sendIcon}
						sending={settling || (toClosed && closedResuming && !closedUncertain) || ((toAgent || toClosed) && owner !== null ? (agentSending[owner] ?? false) : sending)}
						{sent}
						disabled={!filled || boxDisabled}
					/>
				</span>
			</div>
		</div>
	</div>
	{#if narrow.current}
		<!-- One line that scrolls sideways when the controls do not fit; the button that puts the line away
		     stays outside it, at the right. Its menus are placed against the line, so it does not cut them. -->
		<div class="controls">
			{@render picker()}
			{@render attachAndVoice()}
			{@render optionsButton()}
		</div>
		{@render keysToggle()}
	{:else}
		<!-- On a tablet the 按鍵 button right after the box (the 直打 switch is at its left), so where the row
		     wraps, the box keeps its width. -->
		{@render keysToggle()}
		{@render picker()}
		{@render optionsButton()}
	{/if}
	<button type="button" class="hide" aria-label="收起輸入列" title="收起輸入列" onclick={() => setHidden(true)}>
		<ChevronDown size="1.1em" />
	</button>

	<!-- Said here too, as a draft kept from before hides the placeholder. -->
	{#if toClosed && closed && closedBlocked && draft.trim() && (!closedResuming || closedUncertain)}
		<p class="closed-note" role="status">{closedBlocked}</p>
	{/if}
	{#if optionsOpen && hasOptions}
		<div bind:this={optionsPopup} class="popup" role="group" aria-label="選項">
			{#if permissionAgent}<AgentPermissionModes agent={permissionAgent} />{/if}
			{#if unattendedOf}
				{#if permissionAgent}<hr />{/if}
				<UnattendedMenu controllerId={unattendedOf.id} view={unattendedOf.unattended} ondone={() => (optionsOpen = false)} />
			{/if}
			{#if (permissionAgent || unattendedOf) && wakeOptions}<hr />{/if}
			{#if wakeOptions}
				<div class="wake" role="group" aria-label="喚醒選項">
					{#if confirming[id]}
						<p class="warn">{ABANDON_CONFIRM_TEXT}</p>
						<div class="actions">
							<button type="button" class="danger" onclick={abandon}>確認放棄</button>
							<button type="button" onclick={() => delete confirming[id]}>取消</button>
						</div>
					{:else}
						<button type="button" onclick={() => (confirming[id] = true)}>放棄前一次接回</button>
					{/if}
				</div>
			{/if}
			{#if uncheckable in unchecked}
				{#if permissionAgent || unattendedOf || wakeOptions}<hr />{/if}
				<div class="wake" role="group" aria-label={AGY_CONFIRM_LABEL}>
					{#if unchecked[uncheckable].step === 'asking' || unchecked[uncheckable].step === 'sending'}
						{@const waiting = unchecked[uncheckable].step === 'sending'}
						<p class="warn">{AGY_CONFIRM_TEXT}</p>
						<div class="actions">
							<button type="button" class="danger" data-action="agy-confirm" disabled={waiting} aria-busy={waiting} onclick={confirmAgy}>{waiting ? '確認中…' : '確認'}</button>
							<button type="button" disabled={waiting} onclick={() => (unchecked[uncheckable].step = 'held')}>取消</button>
						</div>
					{:else}
						<p class="warn" role="alert">{unchecked[uncheckable].reason}</p>
						{#if unchecked[uncheckable].step === 'held'}
							<button type="button" onclick={() => (unchecked[uncheckable].step = 'asking')}>{AGY_CONFIRM_LABEL}</button>
						{/if}
					{/if}
				</div>
			{/if}
			{#if combos && (permissionAgent || unattendedOf || wakeOptions || uncheckable in unchecked)}<hr />{/if}
			{#if combos}<ComboKeys />{/if}
		</div>
	{/if}
</form>
{#if hidden && !away}
	<button
		type="button"
		class="reopen"
		aria-label={draft.trim() ? '展開輸入列（有未送出的文字）' : '展開輸入列'}
		title="展開輸入列"
		onclick={() => setHidden(false)}
	>
		<MessageSquare size="1.3em" />
		{#if draft.trim()}<span class="dot" aria-hidden="true"></span>{/if}
	</button>
{/if}

<style>
	.cmd {
		position: relative;
		display: grid;
		grid-template-columns: 1fr;
		grid-auto-columns: auto;
		grid-auto-flow: column;
		gap: 0.6rem;
		align-items: end;
		padding: 0.6rem 1rem;
		background: var(--surface);
		border-top: 1px solid var(--line);
	}
	/* As tall as a one-line box, so the label stays level with its last line as it grows. */
	.pill-slot[inert] {
		opacity: 0.5;
	}
	.pill-slot {
		display: flex;
		align-items: center;
		height: calc(1.5 * max(1rem, var(--min-font, 0px)) + 1rem + 2px);
		gap: 4px;
	}
	.options {
		display: inline-flex;
		align-items: center;
		height: calc(1.5 * max(1rem, var(--min-font, 0px)) + 1rem + 2px);
		padding: 0 0.6rem;
	}
	/* A row of its own over the box and its controls. */
	.event-wait {
		grid-column: 1 / -1;
		grid-row: 1;
	}
	.event-wait ~ .field,
	.event-wait ~ .pill-slot,
	.event-wait ~ .options {
		grid-row: 2;
	}
	/* Floats above the line; opening it moves nothing. */
	.closed-note {
		position: absolute;
		left: 1rem;
		bottom: calc(100% + 0.4rem);
		margin: 0;
		padding: 0.3rem 0.6rem;
		border: 1px solid var(--line);
		border-radius: var(--radius);
		background: var(--surface);
		font-size: max(0.85rem, var(--min-font, 0px));
		color: var(--muted);
	}
	.popup {
		position: absolute;
		right: 1rem;
		bottom: calc(100% + 0.4rem);
		z-index: 40;
		display: flex;
		flex-direction: column;
		gap: 0.5rem;
		align-items: flex-start;
		width: min(26rem, calc(100vw - 2rem));
		padding: 0.8rem 0.9rem;
		background: var(--surface);
		border: 2px solid var(--text);
		border-radius: var(--radius);
		box-shadow: 0 4px 16px rgb(0 0 0 / 0.35);
	}
	.wake {
		display: flex;
		flex-direction: column;
		gap: 0.5rem;
		align-items: flex-start;
	}
	.popup hr {
		align-self: stretch;
		margin: 0.1rem 0;
		border: 0;
		border-top: 1px solid var(--line);
	}
	.warn {
		margin: 0;
		font-size: max(0.8rem, var(--min-font, 0px));
		color: var(--muted);
		overflow-wrap: anywhere;
	}
	.warn {
		color: var(--danger);
	}
	.actions {
		display: flex;
		gap: 0.5rem;
	}
	button.danger {
		color: var(--danger);
		border-color: var(--danger);
	}
	/* The files above, and the paperclip and the mic before the box, bottom-aligned as it grows. */
	.field {
		min-width: 0;
	}
	.field-row {
		display: flex;
		align-items: flex-end;
		gap: 0.4rem;
	}
	.attach-slot,
	.voice-slot {
		display: flex;
	}
	/* The box's frame holds the send button at its right, bottom-aligned as it grows; its text and
	   tips stop short of the button. */
	.box {
		position: relative;
		flex: 1;
		min-width: 0;
	}
	.box :global(textarea) {
		padding-right: calc(var(--send-w, 0px) + 0.6rem + 4px);
	}
	.send-slot {
		position: absolute;
		right: 4px;
		bottom: 4px;
		display: flex;
		gap: 4px;
	}
	.box :global(.send) {
		display: inline-flex;
		align-items: center;
		justify-content: center;
		height: calc(1.5 * max(1rem, var(--min-font, 0px)) + 1rem + 2px - 8px);
		padding: 0 0.7rem;
		line-height: 1;
	}
	.box :global(.send.square) {
		width: calc(1.5 * max(1rem, var(--min-font, 0px)) + 1rem + 2px - 8px);
		padding: 0;
		border-radius: calc(var(--radius) - 2px);
	}
	/* The interrupt beside the send button: red, like the other stops. */
	.box :global(.send.stop) {
		border-color: var(--danger);
		background: var(--danger);
		color: var(--bg);
	}
	.cmd.away {
		display: none;
	}
	/* 直打: its own box in place of this one, and nothing to send with. The paperclip and the mic stay
	   in their places, disabled: were they gone, another button would come under the finger. */
	.cmd.direct {
		/* Up to the note, where the keys' height makes its place taller than it is; its controls stay
		   at the bottom, where they are when it is off. */
		flex: 1;
		align-content: end;
		background: color-mix(in srgb, var(--accent) 18%, var(--surface));
	}
	/* Up to 直打's unsent text too, its controls staying at the bottom. */
	:global(.dock:has(.kept)) .cmd {
		flex: 1;
		align-content: end;
	}
	/* A tablet, with the 直打 switch beside the box: where the text is too large for both on one
	   line, the box takes a line of its own. */
	@media (min-width: 761px) {
		.cmd:not(.away):has(:global(.direct-switch)) {
			display: flex;
			flex-wrap: wrap;
		}
		.cmd:has(:global(.direct-switch)) .field {
			flex: 1 1 14rem;
		}
		.cmd:has(:global(.direct-switch)) .event-wait {
			flex: 0 0 100%;
		}
	}
	.cmd.direct .box :global(.message-box),
	.cmd.direct .box :global(.send:not(.stop)),
	.cmd.direct .tray-slot {
		display: none;
	}
	/* While the stop shows, the send button's place beside it stays, empty, so the stop does not move
	   under a press meant for it. A press there reaches the box. */
	.cmd.direct .box :global(.stop + .send) {
		display: inline-flex;
		visibility: hidden;
	}
	.cmd.direct .send-slot {
		pointer-events: none;
	}
	.cmd.direct .stop {
		pointer-events: auto;
	}
	/* Its icon alone, as large as a finger needs; lit while the keys show. On a phone it sits left of the
	   put-away button, on a tablet right of the box. */
	.keys-toggle {
		display: inline-flex;
		flex: none;
		align-items: center;
		justify-content: center;
		width: 44px;
		height: 44px;
		padding: 0;
	}
	.keys-toggle[aria-pressed='true'] {
		background: var(--text);
		border-color: var(--text);
		color: var(--bg);
	}
	/* Only a phone puts the line away behind a floating button. */
	.hide,
	.reopen {
		display: none;
	}
	/* A phone: the box takes its own row, the controls the row under it: the model and effort, the
	   paperclip, the mic and the rest in one line that scrolls sideways, and the button that puts the
	   line away, fixed at the far right. */
	@media (max-width: 760px) {
		.cmd.hidden {
			display: none;
		}
		.hide {
			display: inline-flex;
			align-items: center;
			padding: 0.3rem;
			border: 0;
			background: none;
			color: var(--muted);
		}
		/* Bottom right, over the page; the dock around it lets touches through elsewhere. */
		.reopen {
			position: relative;
			display: flex;
			align-items: center;
			justify-content: center;
			width: 44px;
			height: 44px;
			margin: 0 0.8rem calc(0.8rem + env(safe-area-inset-bottom, 0px)) auto;
			padding: 0;
			border: 0;
			border-radius: var(--radius-pill);
			background: color-mix(in srgb, var(--text) 10%, var(--bg));
			box-shadow: 0 2px 10px rgb(0 0 0 / 0.3);
			pointer-events: auto;
		}
		.dot {
			position: absolute;
			top: 7px;
			right: 7px;
			width: 9px;
			height: 9px;
			border-radius: var(--radius-pill);
			background: var(--accent);
		}
		.cmd {
			display: flex;
			flex-wrap: wrap;
			align-items: center;
			gap: 0.5rem;
			padding: 0.5rem 0.6rem calc(0.5rem + env(safe-area-inset-bottom, 0px));
			pointer-events: auto;
		}
		.options.idle {
			display: none;
		}
		.field,
		.field-row {
			display: contents;
		}
		.event-wait {
			order: -3;
			flex-basis: 100%;
		}
		.tray-slot {
			order: -2;
			flex-basis: 100%;
		}
		.tray-slot:empty {
			display: none;
		}
		.box {
			order: -1;
			flex-basis: 100%;
		}
		/* The 直打 switch at the left of the box, in its row. In px: the gap keeps a slip off the box, and
		   at large text more of it would only take room from the box. */
		.field-row:has(:global(.direct-switch)) {
			display: flex;
			order: -1;
			flex: 1 0 100%;
			gap: 8px;
			min-width: 0;
		}
		.field-row:has(:global(.direct-switch)) .box {
			order: 0;
		}
		/* Everything under the box but the put-away button: one line, scrolling sideways when it is too
		   much. Not positioned, so the pickers' menus (placed against the line) are not cut by it. */
		.controls {
			display: flex;
			flex: 1;
			align-items: center;
			gap: 0.5rem;
			min-width: 0;
			/* Room inside the scroll box for the buttons' focus rings, which it would otherwise cut. */
			padding: 4px;
			margin: -4px;
			overflow-x: auto;
			scrollbar-width: none;
		}
		.controls > :global(*) {
			flex: none;
		}
		/* Near the left edge now, its menus float above the whole line from its left instead. */
		.pill-slot :global(.picker) {
			position: static;
		}
		.pill-slot :global(.picker .menu) {
			left: 0.6rem;
			right: auto;
		}
		.hide {
			flex: none;
			margin-left: auto;
		}
		.controls + .keys-toggle {
			margin-left: auto;
		}
		.keys-toggle + .hide {
			margin-left: 0;
		}
	}
	/* Large text on a phone, where the button would cover the row's last controls: the row's spaces in
	   px, which grow no more with the text. */
	@media (max-width: 760px) {
		.cmd:has(.keys-toggle) {
			container-type: inline-size;
		}
	}
	@container (max-width: 20em) {
		.controls {
			gap: 6px;
			margin-right: -6px;
		}
	}
	/* Down to 6px beside the put-away button too; at 260px the row's spaces are already 4px. */
	@media (min-width: 301px) {
		@container (max-width: 20em) {
			.keys-toggle + .hide {
				margin-left: -6px;
			}
		}
	}
	/* A 390px phone at 150% zoom (260px): the model and effort, paperclip, mic with its picker and
	   the put-away button share one line. The options button, when it has something to show,
	   starts the next line with the put-away button at its right, so nothing is cut off or scrolls
	   sideways and no control floats between lines. */
	@media (max-width: 300px) {
		.cmd {
			gap: 0.25rem;
		}
		/* With the 按鍵 button beside it, the put-away arrow's own padding is what fits them both. */
		.keys-toggle + .hide {
			padding-inline: 1px;
		}
		.controls {
			display: contents;
		}
		.pill-slot,
		.attach-slot,
		.voice-slot,
		.options {
			flex: none;
		}
		.pill-slot :global(.picker .part) {
			padding-inline: 3px;
		}
	}
	/* Under way, not unavailable. */
	.wake button[aria-busy='true'] {
		text-decoration: none;
	}
</style>
