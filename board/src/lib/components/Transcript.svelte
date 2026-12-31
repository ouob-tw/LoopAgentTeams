<script lang="ts">
	// The controller's conversation as its client recorded it: every message the user typed and every
	// text reply, with the operations between two texts folded into one line until opened. Newest
	// first and kept up to date while the page is open; earlier parts load when the end of the list
	// scrolls into view, or with the button. Opened for a report, it shows the report in place of
	// the text it carries and scrolls to it, loading earlier parts until it is found; opened for a
	// question, its card where the message that asked it is, or where that message will come; one
	// no message asked is between the messages around the time it was asked. A
	// message that asked questions still in the inbox, or answered ones, shows their cards in its
	// place; a message whose questions the board has no data for stays text. Given a report card, a
	// DONE report of the inbox shows its card in place of its text. An unread report seen for 6 s is
	// handed to `onseen` (see seen-reports.ts). Board asks show where they were asked. With 中文
	// picked above it, the English replies shown are translated, each with its original a click away. Beside it, 「我說過的話」 lists what the user said in the whole
	// conversation; a pick scrolls to that message and marks it for a moment, loading earlier
	// parts first when it is not there yet.
	import { lastSegment } from '#lib/board/agents.ts';
	import ArrowDown from '@lucide/svelte/icons/arrow-down';
	import ArrowUp from '@lucide/svelte/icons/arrow-up';
	import Bot from '@lucide/svelte/icons/bot';
	import LoaderCircle from '@lucide/svelte/icons/loader-circle';
	import { EarlierReads, transcriptUrl, type TranscriptFeed } from '#lib/board/earlier.ts';
	import { copyNote } from '#lib/board/copy-note.svelte.ts';
	import { askingNote } from '#lib/board/question-message.ts';
	import { formatTime } from '#lib/board/format.ts';
	import { splitAttachments } from '#lib/board/attachments.ts';
	import { answering } from '#lib/board/answering.svelte.ts';
	import { issueTrackers } from '#lib/board/issue-trackers.svelte.ts';
	import { RenderedMarkdown } from '#lib/board/markdown.ts';
	import { watchSeen } from '#lib/board/seen-reports.ts';
	import { keepReadingPlace, type ReadingPlace } from '#lib/board/reading-place.ts';
	import { pdLooking } from '#lib/board/pd-look.svelte.ts';
	import { LINE_RELAY_NAME } from '#lib/board/answers.ts';
	import { sentMissText, sentPlace, type SentLook } from '#lib/board/sent-jump.ts';
	import { toasts } from '#lib/board/toasts.svelte.ts';
	import { askShownBeforeRead, askTakesAction, type BoardAsk } from '#lib/board/board-asks.ts';
	import {
		datedPlaces,
		noticesInView,
		type PdLook,
		stepMissText,
		stepPlace,
		isQuestion,
		askingInView,
		questionPlace,
		reportPlace,
		segments,
		timedQuestions,
		turnEnded,
		toolLine,
		toolsSummary,
		withEarlier,
		withLatest,
		type PlacedTarget,
		type Segment,
		type TranscriptUpdate,
		type TranscriptView
	} from '#lib/board/transcript.ts';
	import { switching } from '#lib/board/switching.svelte.ts';
	import { agentControl } from '#lib/board/agent-control.svelte.ts';
	import { STEER_DELIVERED_TEXT } from '#lib/board/agent-actions.ts';
	import type { QueuedMessage } from '#lib/board/queued-messages.ts';
import { translatePref } from '#lib/board/translate-pref.svelte.ts';
	import { isEnglish, Translations, type Translation } from '#lib/board/translate.ts';
	import { itemLabel, type Controller, type InboxQuestion, type InboxReport } from '#lib/board/types.ts';
	import type { Usage } from '#lib/board/usage.ts';
	import { hasArrived, type ResidentNotice } from '#lib/board/resident-chats.ts';
	import { onMount, tick, untrack, type Snippet } from 'svelte';
	import CopyButton from './CopyButton.svelte';
	import AttachmentList from './AttachmentList.svelte';
	import BoardAskCard from './BoardAskCard.svelte';
	import MyMessages from './MyMessages.svelte';

	/** How long a question not found waits for the next page before it is judged without one. */
	const JUDGE_WITHOUT_PAGE_MS = 5_000;
	/** How long an answered card is kept in place once its answer is sent. */
	const HOLD_MS = 2_500;

	let {
		controller,
		folder = null,
		feed = 'controller',
		reports = [],
		questions = [],
		questionCards,
		reportCard,
		asks = [],
		notices = [],
		onarrived,
		onnotice,
		speakers = null,
		target,
		opens = 0,
		onplaced,
		onunplaced,
		card,
		copy,
		sentLook = null,
		onsentdone,
		onseen,
		usage = $bindable(null)
	}: {
		/** Whose conversation; an empty ID has no record yet. An agent's is its session ID, its HCOM name or else its tab's title, and no report time. */
		controller: Pick<Controller, 'id' | 'hcomName' | 'lastReportAt'>;
		/** The folder it works in, whose tracker its ticket numbers link to; null when not known. */
		folder?: string | null;
		/** A controller's conversation, or an agent's on the Herdr 分頁. */
		feed?: TranscriptFeed;
		/** This controller's reports in the inbox: the texts they carry are marked as reports. */
		reports?: InboxReport[];
		/** This controller's questions in the inbox and its answered ones: a message that asked some
		 *  shows their cards. */
		questions?: InboxQuestion[];
		/** The cards of the questions one message asked, the last named on top, and what the message says
		 *  above its tag line, to show folded in the first card; none when it says nothing more. */
		questionCards?: Snippet<[InboxQuestion[], Snippet | undefined]>;
		/** A DONE report's card, shown in place of the text it carries. */
		reportCard?: Snippet<[InboxReport, Translation | null]>;
		/** Its board asks, oldest first: each card shows where it was asked. */
		asks?: BoardAsk[];
		/** What a resident agent's program said outside its record: each shows at its time, marked. */
		notices?: ResidentNotice[];
		/** Called with the `pending` ones that have come up in the conversation. */
		onarrived?: (ids: string[]) => void;
		/** Called with the newest of the others shown, once it is; null when none is. */
		onnotice?: (id: string | null) => void;
		/** Who writes the two sides' texts, where they are not the user and the client. With a `user`
		 *  other than the board's own, there is no list of what the user said. */
		speakers?: { user: string | null; agent: string } | null;
		/** The report or question this page was opened at. */
		target?: PlacedTarget;
		/** Changes with every opening of the target, the same one again too. */
		opens?: number;
		/** Called once the target is scrolled to, or shown above the conversation instead, or the
		 *  user scrolled or clicked the page before it was. */
		onplaced?: () => void;
		/** Called when the target's text is not found in the conversation, or it cannot be read. */
		onunplaced?: () => void;
		card?: Snippet<[Translation | null]>;
		/** A box over the page until the target is placed, a copy of its card first in it, which
		 *  the user may scroll meanwhile: the card is placed where its copy is on screen, and
		 *  scrolling the box does not stop keeping it there. */
		copy?: HTMLElement | null;
		/** A sent-log entry's text to scroll to and mark, until `onsentdone` is called. */
		sentLook?: SentLook | null;
		/** Called once the sent text is shown, or told why it cannot be. */
		onsentdone?: () => void;
		/** Called with the key of an unread report whose text or card was seen long enough to be read. */
		onseen?: (key: string) => void;
		/** Context use, quota and prompt cache, as the live feed last told; null when unknown. */
		usage?: Usage | null;
	} = $props();

	let view = $state<TranscriptView | null>(null);
	/** What still waits in the client's queue, oldest first, as the last push read it off its terminal. */
	let queued = $state<QueuedMessage[]>([]);
	/** The conversation a 插隊 is under way for; null when none is. */
	let steering = $state<string | null>(null);
	/** The queue a 插隊 was done on: until a push changes it, what was sent is not shown. */
	let steered = $state<string | null>(null);
	/** Why the record cannot be read right now; what was read before stays on screen. */
	let problem = $state<string | null>(null);
	/** Operation groups the user opened, by key. */
	let opened = $state<Record<string, boolean>>({});
	let loadingEarlier = $state(false);
	let earlierFailed = $state<string | null>(null);
	let end = $state<HTMLElement>();

	const id = $derived(controller.id);
	const STEER_LABEL = { single: '插隊送出', all: '全部插隊送出', last: '僅插隊送出此則' } as const;
	/** The queued cards, newest first. */
	const cards = $derived.by(() => {
		if (steered !== JSON.stringify(queued)) return queued.toReversed();
		// Codex sends the latest only; the others still wait.
		return queued.at(-1)?.steerScope === 'last' ? queued.slice(0, -1).toReversed() : [];
	});

	async function steer(message: QueuedMessage) {
		const conversation = id;
		const before = JSON.stringify(queued);
		steering = conversation;
		const outcome = await agentControl.steer(conversation, message.text);
		if (steering === conversation) steering = null;
		if (!outcome.ok) toasts.show('failed', outcome.reason!);
		else {
			if (id === conversation) steered = before;
			if (outcome.alreadyDelivered) toasts.show('info', STEER_DELIVERED_TEXT);
		}
	}
	const earlier = new EarlierReads();

	let list = $state<HTMLElement>();
	/** The target's text by `seq`; 'pending' for a question whose message is still to come, 'timed'
	 *  for one no message asked, shown by its time;
	 *  undefined while still searched for, null when not found. */
	const found = $derived.by(() => {
		if (!target || !view) return undefined;
		return isQuestion(target) ? questionPlace(view, target, controller.lastReportAt) : reportPlace(view, target);
	});
	const targetId = $derived(target && (isQuestion(target) ? `${target.key}:r${target.question.revision}` : `${target.key}:${target.time}`));
	/** What a question not found is judged for: its revision, and whether the turn that asked it
	 *  has ended, as its message may reach the conversation a moment after the turn's report. */
	const judgedId = $derived(
		target && isQuestion(target) ? `${targetId}:${turnEnded(target, controller.lastReportAt)}` : targetId
	);
	/** The `judgedId` the pages read so far are for: a revised question's new asking message, or
	 *  the message of a turn that just ended, may only be in the next page. */
	let targetAtLastPage = $state<string | null>(null);
	/** Until then, a question not found stays where its message will come. */
	const missing = $derived(found === null || found === 'timed');
	const place = $derived(missing && target && isQuestion(target) && targetAtLastPage !== judgedId ? 'pending' : found);
	/** The controller's latest report as of the last page: the other questions are judged by it, as
	 *  the message of a turn that just ended may only be in the next page. */
	let reportAtLastPage = $state<string | null>(null);
	$effect(() => {
		const at = controller.lastReportAt;
		if (reportAtLastPage === at) return;
		const timer = setTimeout(() => (reportAtLastPage = at), JUDGE_WITHOUT_PAGE_MS);
		return () => clearTimeout(timer);
	});
	// No next page may come when the message is missing: judged after a while without one.
	$effect(() => {
		if (!missing || targetAtLastPage === judgedId) return;
		const judged = judgedId;
		const timer = setTimeout(() => (targetAtLastPage = judged ?? null), JUDGE_WITHOUT_PAGE_MS);
		return () => clearTimeout(timer);
	});
	/** Whether English replies show translated: the board's setting, unless the button was used on this conversation. */
	const translating = $derived(translatePref.on);
	$effect.pre(() => translatePref.enter(id));
	// Turned off: nothing more is asked. Turned on again: what failed is asked for again.
	$effect(() => {
		if (!translating) untrack(() => translations.stop());
	});
	/** Translations by original text, as they come in. */
	let translated = $state<Record<string, Translation>>({});
	const translations = new Translations((text, translation) => {
		if (translation) translated[text] = translation;
		else delete translated[text];
	}, { unsaved: () => feed.startsWith('resident:') });
	/** Replies whose original the user opened under the translation, by key. */
	let originals = $state<Record<string, boolean>>({});
	/** Asking messages whose words above the tag line the user opened in their card, by `seq`. */
	let notesOpen = $state<Record<number, boolean>>({});

	/** The texts' HTML and their translations', by `seq`: a push renders only what is new. */
	const markdown = new RenderedMarkdown();
	const translatedMarkdown = new RenderedMarkdown();
	const tracker = $derived(issueTrackers.get(folder));
	// With each page that comes in too: a conversation left open for days hears of newer tickets.
	$effect(() => {
		void view;
		void issueTrackers.load(folder);
	});

	/** The same list as last time while its entries are the same: every board push hands the page
	 *  new copies of them, and what is worked out from them is worked out again only when they change. */
	function steady<T>(): (next: T) => T {
		let last: T;
		let lastJson: string | undefined;
		return (next) => {
			const json = JSON.stringify(next);
			if (json !== lastJson) [last, lastJson] = [next, json];
			return last;
		};
	}
	const steadyReports = steady<InboxReport[]>();
	const steadyQuestions = steady<InboxQuestion[]>();
	const steadyOpened = steady<InboxQuestion | null>();
	const reportList = $derived(steadyReports(reports));
	const questionList = $derived(steadyQuestions(questions));
	const openedQuestion = $derived(steadyOpened(target && isQuestion(target) ? target : null));

	/** With the opened one as it was opened. */
	const allQuestions = $derived.by(() => {
		const opened = openedQuestion;
		return opened ? [opened, ...questionList.filter((question) => question.key !== opened.key)] : questionList;
	});

	type Row =
		| Segment
		/** `questions`: the cards shown there by their time, the target's among them. */
		| { kind: 'placed'; key: 'placed'; seq: number | null; questions?: InboxQuestion[] }
		| { kind: 'timed'; key: string; questions: InboxQuestion[] }
		| { kind: 'ask'; key: string; ask: BoardAsk }
		| { kind: 'notice'; key: string; notice: ResidentNotice };
	const steadyAsks = steady<BoardAsk[]>();
	const askList = $derived(steadyAsks(asks));
	const steadyNotices = steady<ResidentNotice[]>();
	const givenNotices = $derived(steadyNotices(notices));
	const arrivedNotices = $derived(new Set(givenNotices.filter((notice) => notice.pending && hasArrived(notice, view?.items ?? [], givenNotices)).map((notice) => notice.id)));
	const noticeList = $derived(givenNotices.filter((notice) => notice.pending !== 'unsure' && !arrivedNotices.has(notice.id)));
	const shownNotices = $derived(view ? noticesInView(view, noticeList) : []);
	const newestNotice = $derived(shownNotices.findLast((notice) => !notice.pending)?.id ?? null);
	$effect(() => {
		const newest = newestNotice;
		untrack(() => onnotice?.(newest));
		return () => untrack(() => onnotice?.(null));
	});
	$effect(() => {
		const ids = [...arrivedNotices];
		if (ids.length) untrack(() => onarrived?.(ids));
	});
	/** The asks shown above the conversation until it is read, newest first: only those still waited
	 *  on, as the others would show there and then drop to their place (#812, #885). Once its read
	 *  failed, every one with a button for the user, as none has a place to come to. */
	const asksShownBeforeRead = $derived(askList.filter((ask) => (problem ? askTakesAction(ask.state) : askShownBeforeRead(ask.state))).toReversed());
	/** The segments as shown, newest first. The target's text, or the newest place for a question
	 *  whose message is still to come, is one item, so its card stays put when the message comes.
	 *  Each board ask, and each question no message asked, is shown under the segment that starts
	 *  after it was asked, or first. */
	const shown = $derived.by((): Row[] => {
		if (!view) return [];
		const places = datedPlaces(view.items, askList, timed, shownNotices);
		const breaks = new Set([...places.keys()].filter((seq) => seq !== null));
		let rows: Row[] = segments(view.items, breaks).toReversed();
		const datedRows = (seq: number | null): Row[] =>
			(places.get(seq) ?? []).map((row) => {
				if (row.kind === 'ask') return { kind: 'ask', key: `a${row.ask.id}`, ask: row.ask };
				if (row.kind === 'notice') return { kind: 'notice', key: `n${row.notice.id}`, notice: row.notice };
				const { questions } = row;
				if (questions.some((question) => question.key === target?.key)) return { kind: 'placed', key: 'placed', seq: null, questions };
				// Keyed by its oldest question, so one more asked there leaves the cards as they are.
				return { kind: 'timed', key: `q${questions.at(-1)!.key}`, questions };
			});
		const newest = datedRows(null);
		if (card || questionCards) {
			if (place === 'pending') {
				// Asked since the controller's last report, so after every question shown by its time.
				const older = newest.findIndex((row) => row.kind === 'timed');
				newest.splice(older < 0 ? newest.length : older, 0, { kind: 'placed', key: 'placed', seq: null });
			} else rows = rows.map((row) => (row.kind === 'text' && row.item.seq === place ? { kind: 'placed', key: 'placed', seq: place } : row));
		}
		const first = (row: Row) => (row.kind === 'placed' ? row.seq : row.kind === 'text' ? row.item.seq : row.kind === 'tools' ? row.items[0].seq : null);
		return [...newest, ...rows.flatMap((row) => [row, ...datedRows(first(row))])];
	});
	/** The texts the inbox's reports carry, by `seq`, framed as the reports they are. */
	const reported = $derived.by(() => {
		const found = new Map<number, InboxReport>();
		if (!view) return found;
		for (const entry of reportList) {
			const seq = reportPlace(view, entry);
			if (typeof seq === 'number' && !found.has(seq)) found.set(seq, entry);
		}
		return found;
	});
	/** The inbox questions a text asked, by `seq`, shown as their cards in its place; an opened
	 *  question as it was opened. */
	const asking = $derived(view && questionCards ? askingInView(view, allQuestions) : new Map<number, InboxQuestion[]>());
	/** The questions no text asked, shown by their time; the opened one once it is judged so. */
	const timed = $derived.by(() => {
		if (!view || !questionCards) return [];
		const others = allQuestions.filter((question) => question !== openedQuestion);
		const timedOthers = timedQuestions(view, others, asking, reportAtLastPage);
		return openedQuestion && place === 'timed' ? [openedQuestion, ...timedOthers] : timedOthers;
	});
	/** What each text that asked questions says above its tag line, by `seq`; left out when nothing. */
	const askingNotes = $derived.by(() => {
		const found = new Map<number, string>();
		for (const item of view?.items ?? []) {
			const note = item.kind === 'assistant' && asking.has(item.seq) ? askingNote(item.text) : '';
			if (note) found.set(item.seq, note);
		}
		return found;
	});
	/** The `seq` of each reply shown as text that is mostly English: only these are translated,
	 *  never the user's messages or the questions' cards. A report, listed as text with its mark or
	 *  shown as its card, is translated like any reply. */
	const english = $derived.by(() => {
		const seqs = new Set<number>();
		if (!translating) return seqs;
		for (const row of shown) {
			if (row.kind === 'text' && row.item.kind === 'assistant' && !asking.has(row.item.seq) && isEnglish(row.item.text)) seqs.add(row.item.seq);
		}
		return seqs;
	});
	/** The words above the tag line that are mostly English, by `seq`: translated like a reply. */
	const englishNotes = $derived(translating ? new Map([...askingNotes].filter(([, note]) => isEnglish(note))) : new Map<number, string>());
	/** The message of an opened report's card, translated like the report's card in the conversation,
	 *  whether the card is placed at a text or shown above the conversation. A question's card is not
	 *  translated. */
	const placedText = $derived(translating && target && !isQuestion(target) ? target.message : null);
	const placedTranslation = $derived(placedText && isEnglish(placedText) ? (translated[placedText] ?? { status: 'pending' as const }) : null);
	// Newest first, what is loaded and not asked for yet; pushed and earlier parts as they come.
	$effect(() => {
		const texts = shown.flatMap((row) => (row.kind === 'text' && english.has(row.item.seq) ? [row.item.text] : []));
		texts.push(...englishNotes.values());
		if (placedTranslation && placedText) texts.unshift(placedText);
		untrack(() => translations.want(texts));
	});
	$effect(() => () => translations.stop());

	/** The cards at an opened question's place: every question its message asked, the last named on top. */
	const placedQuestions = $derived(
		target && isQuestion(target) ? ((typeof place === 'number' && asking.get(place)) || [target]) : []
	);
	/** Not found, or the record cannot be read: the target's card is shown above the conversation. */
	const unplaced = $derived(!!target && (place === null || (place === undefined && !!(problem || earlierFailed))));
	/** The target's question or report, as last seen. */
	let targetKey: string | undefined;
	// Each opening shows the words above an asking message's tag line folded again.
	$effect(() => {
		void targetId;
		void opens;
		notesOpen = {};
	});
	// While a copy of the opened question's card covers the page, its words are folded as on the copy.
	$effect(() => {
		void opens;
		const open = copyNote.open;
		if (copy && typeof place === 'number' && target && isQuestion(target)) untrack(() => (notesOpen[place] = open));
	});
	// Another question or report is judged on the pages already read.
	$effect(() => {
		const key = target?.key;
		if (key !== targetKey) targetAtLastPage = untrack(() => judgedId) ?? null;
		targetKey = key;
	});
	$effect(() => {
		if (unplaced && (problem || earlierFailed || targetAtLastPage === judgedId)) untrack(() => onunplaced?.());
	});
	/** The target and opening last scrolled to, so it is scrolled to once per opening, and again
	 *  when a revised question's asking message replaces the one before. */
	let scrolledFor: string | null = null;

	$effect(() => {
		const opening = targetId && `${targetId}:${opens}`;
		// A question's card above the conversation is only for the moment until it is lost: not
		// scrolled to.
		const due = typeof place === 'number' || place === 'pending' || place === 'timed' || (unplaced && !isQuestion(target!));
		if (!opening || !list || scrolledFor === opening || !due) return;
		scrolledFor = opening;
		align(list);
	});

	/** Stops keeping the report in place; set while it is kept. */
	let stopAligning = () => {};
	/** Whether the report's card, or the answered one, is being kept in place on purpose: the
	 *  reading place is not kept meanwhile. */
	let aligning = false;
	let holding = false;
	/** Where on screen the report's card was placed: where its copy was, if one was shown, moved with
	 *  a phone's folded strips since. */
	let keptAt: number | undefined;
	const USER_SCROLL = ['wheel', 'touchstart', 'keydown', 'pointerdown'] as const;

	/** The target's card: of several the card shows, the one marked `data-opened`. */
	function placedIn(within: HTMLElement): HTMLElement | null {
		const placed = within.querySelector<HTMLElement>('.placed');
		return placed?.querySelector<HTMLElement>('[data-opened]') ?? placed;
	}

	// The opened question's card going elsewhere by itself (to its time, its turn over without a
	// message, or to a message that came after all) stays where it is on screen, if it is in view.
	let placeBefore: { id: string | undefined; place: typeof place } | undefined;
	$effect.pre(() => {
		const before = placeBefore;
		placeBefore = { id: targetId || undefined, place };
		if (!before || before.id !== placeBefore.id || before.place === place || (before.place !== 'timed' && place !== 'timed')) return;
		untrack(() => void keepInPlace(() => list && placedIn(list)));
	});
	/** Keep what `find` gives where it is on screen through the update under way, if it is in view. */
	async function keepInPlace(find: () => HTMLElement | null | undefined) {
		const element = find();
		if (!element || aligning || holding) return;
		const { top, bottom } = element.getBoundingClientRect();
		const scroller = scrollerOf(element);
		const port = scroller?.getBoundingClientRect() ?? { top: 0, bottom: window.innerHeight };
		if (bottom <= port.top || top >= port.bottom) return;
		const focused = document.activeElement;
		await tick();
		const moved = find();
		if (!moved) return;
		makeRoom(moved, top);
		(scroller ?? window).scrollBy(0, moved.getBoundingClientRect().top - top);
		// Put elsewhere in the page, a text box being typed in loses the focus.
		if (focused instanceof HTMLElement && focused !== document.activeElement && moved.contains(focused)) focused.focus({ preventScroll: true });
		readingPlace?.retake(moved);
	}

	/** Scroll to the report and keep it there for a moment, as parts above it may still change
	 *  height as they load, until the user scrolls or clicks. Starts on the next frame, after the
	 *  page has put its new content at the top. */
	function align(within: HTMLElement) {
		stopAligning();
		const until = performance.now() + 2500;
		let frame = 0;
		let last: number | undefined;
		keptAt = undefined;
		openedAt = undefined;
		const stop = (event?: Event) => {
			if (event?.target instanceof Node && copy?.contains(event.target)) return;
			aligning = false;
			// Kept still from then on as what is read, unless the user took over.
			if (!event) readingPlace?.retake(placedIn(within));
			cancelAnimationFrame(frame);
			for (const type of USER_SCROLL) removeEventListener(type, stop, true);
			// The user took over before the card was placed: the copy must not stay over the page.
			if (event && last === undefined) onplaced?.();
		};
		const step = () => {
			const element = placedIn(within);
			const top = element?.getBoundingClientRect().top;
			if (element && top !== last) {
				if (last === undefined) keptAt = copy?.firstElementChild?.getBoundingClientRect().top;
				makeRoom(element, keptAt);
				element.scrollIntoView({ block: 'start' });
				if (keptAt !== undefined) (scrollerOf(element) ?? window).scrollBy(0, element.getBoundingClientRect().top - keptAt);
				if (last === undefined) onplaced?.();
				last = element.getBoundingClientRect().top;
				openedAt = last - stripsHeight();
			}
			if (performance.now() < until) frame = requestAnimationFrame(step);
			else stop();
		};
		for (const type of USER_SCROLL) addEventListener(type, stop, { capture: true, passive: true });
		aligning = true;
		frame = requestAnimationFrame(step);
		stopAligning = stop;
	}
	$effect(() => () => stopAligning());

	/** As high as a phone's folded strips are together. */
	let strips = $state<HTMLElement>();
	const stripsHeight = () => strips?.offsetHeight ?? 0;
	/** How far below the strips on screen the opened card was placed; none until it was. */
	let openedAt: number | undefined;
	/** How far, in CSS pixels, a card may be from a place and still be at it. */
	const AT_PLACE = 2;
	// Strips coming or going under the phone's bar would cover the opened card, or leave it too low,
	// as the browser keeps what is read where it is. The card goes with them while it is where it
	// was placed; where the user has scrolled it, the view stays. Told by where the card is, so what
	// has already moved it, such as the room the bar keeps for them, is not added to.
	$effect(() => {
		if (!strips) return;
		const sensor = strips;
		let height = sensor.offsetHeight;
		let frame = 0;
		const observer = new ResizeObserver(() => {
			// Another tab of the page is shown: no height to go by.
			if (!sensor.getClientRects().length || sensor.offsetHeight === height) return;
			const from = height;
			height = sensor.offsetHeight;
			cancelAnimationFrame(frame);
			const card = list && placedIn(list);
			if (!card || openedAt === undefined) return;
			// What places the view meanwhile decides where the card is.
			if (aligning || holding || atStep) {
				openedAt = card.getBoundingClientRect().top - height;
				return;
			}
			const [was, at] = [openedAt + from, openedAt + height];
			const follow = () => {
				const card = list && placedIn(list);
				const top = card?.getBoundingClientRect().top;
				if (!card || top === undefined || (Math.abs(top - was) > AT_PLACE && Math.abs(top - at) > AT_PLACE)) return;
				// The room for it there from now on too, as parts of the conversation come.
				if (keptAt !== undefined) keptAt = at;
				if (Math.abs(top - at) > AT_PLACE) {
					makeRoom(card, at);
					// Measured again: the page may have scrolled back with less room.
					(scrollerOf(card) ?? window).scrollBy(0, card.getBoundingClientRect().top - at);
				}
				readingPlace?.retake(card);
			};
			follow();
			// The browser may keep what is read where it was only after this.
			frame = requestAnimationFrame(follow);
		});
		observer.observe(sensor);
		return () => {
			observer.disconnect();
			cancelAnimationFrame(frame);
		};
	});

	/** Empty space after the conversation, only while a report is shown in it, or once an answered
	 *  card was kept in place. */
	let tail = $state<HTMLElement>();
	/** The question whose card was last kept in place in this conversation; the room after the
	 *  conversation is kept for it. */
	let held = $state<string | null>(null);
	/** Empty space before the conversation, once a card was kept in place: what is above it got
	 *  shorter while the page was at its top and could not scroll back. Taken out once scrolled
	 *  past, the page scrolled so that nothing on screen moves. */
	let head = $state<HTMLElement>();
	/** Stops keeping the answered card in place; set while it is kept. */
	let stopHolding = () => {};

	const cardOf = (key: string) => list?.querySelector<HTMLElement>(`[data-content="${CSS.escape(key)}"]`);

	/** What ends keeping a card in place: scrolling, a click anywhere but the conversation's cards,
	 *  and a key anywhere but their options and text boxes, where the user may go on to answer the
	 *  next one; other keys may scroll. */
	const HOLD_ENDS = ['wheel', 'touchmove', 'pointerdown', 'keydown'] as const;

	/** Keep the card of a question just answered where it is on screen while its answer is sent and
	 *  the card turns into the answered one, a while after too, until the user scrolls or clicks
	 *  elsewhere: the card gets shorter, and with little after it the page would scroll back; with
	 *  its question recorded it is shown again. Going on to another card keeps that one in place
	 *  instead, so the answered one getting shorter above it does not move it, whether or not the
	 *  browser keeps what has focus in place by itself. The room needed is made after the
	 *  conversation. What changes height above the conversation, such as a 待決 bar gaining the
	 *  line that says its answer failed, moves the conversation and the card with it: kept in
	 *  place, it would scroll the page's top out of view. */
	function hold(event: SubmitEvent) {
		const card = (event.target as Element).closest<HTMLElement>('[data-content]');
		const sent = card?.dataset.content;
		if (!card || !sent) return;
		stopHolding();
		let key = (held = sent);
		let at = card.getBoundingClientRect().top;
		/** Where the conversation starts, apart from scrolling: it moves only with what is above it. A
		 *  box scrolling inside the conversation does not move its start. */
		const start = (element: HTMLElement) => {
			const scroller = scrollerOf(element);
			const top = list?.getBoundingClientRect().top ?? 0;
			if (scroller && list && (scroller === list || list.contains(scroller))) return top;
			return top + (scroller ? scroller.scrollTop : window.scrollY);
		};
		const screenTop = () => list?.getBoundingClientRect().top ?? 0;
		let from = start(card);
		let shown = screenTop();
		let until = performance.now() + HOLD_MS;
		let frame = 0;
		const stop = (event?: Event) => {
			const target = event?.target instanceof Element && list?.contains(event.target) ? event.target : null;
			const choosing = event?.type === 'pointerdown' || (event?.type === 'keydown' && !!target?.matches('input, textarea'));
			const next = target && choosing ? target.closest<HTMLElement>('[data-content]') : null;
			if (next?.dataset.content) {
				key = held = next.dataset.content;
				at = next.getBoundingClientRect().top;
				from = start(next);
				shown = screenTop();
				return;
			}
			holding = false;
			if (!event) readingPlace?.retake(cardOf(key));
			cancelAnimationFrame(frame);
			for (const type of HOLD_ENDS) removeEventListener(type, stop, true);
		};
		const step = () => {
			if (answering.sending[sent] || answering.sending[key]) until = performance.now() + HOLD_MS;
			const element = cardOf(key);
			const top = element?.getBoundingClientRect().top;
			if (element) {
				// Grown above and pushed down on screen: followed, as far as it pushed. Shrinking above is
				// made up for by what shrank (the 待決 bars) or kept as before.
				const grew = start(element) - from;
				const pushed = screenTop() - shown;
				if (grew > 0 && pushed > 0) at += Math.min(grew, pushed);
			}
			if (element && top !== undefined && Math.abs(top - at) >= 1) {
				makeRoom(element, at);
				(scrollerOf(element) ?? window).scrollBy(0, element.getBoundingClientRect().top - at);
				// Moved up past where the page can scroll back to.
				const short = at - element.getBoundingClientRect().top;
				if (head && short >= 1) head.style.height = `${head.offsetHeight + short}px`;
			}
			const now = cardOf(key);
			if (now) from = start(now);
			shown = screenTop();
			if (performance.now() < until) frame = requestAnimationFrame(step);
			else stop();
		};
		for (const type of HOLD_ENDS) addEventListener(type, stop, { capture: true, passive: true });
		holding = true;
		frame = requestAnimationFrame(step);
		stopHolding = stop;
	}
	$effect(() => () => stopHolding());

	/** Keeps what the user reads in place while the cards around it change height. */
	let readingPlace: ReadingPlace | undefined;
	$effect(() => {
		if (!list) return;
		const conversation = list;
		readingPlace = keepReadingPlace(conversation, () => scrollerOf(conversation), () => aligning || holding);
		return () => readingPlace?.stop();
	});

	// The space before the conversation goes once it is scrolled out of view above.
	$effect(() => {
		if (!head) return;
		const absorb = () => {
			if (!head?.offsetHeight) return;
			const scroller = scrollerOf(head);
			if (head.getBoundingClientRect().bottom > (scroller ? scroller.getBoundingClientRect().top : 0)) return;
			// What follows stays where it is, whether or not the browser keeps it there by itself.
			const next = head.nextElementSibling;
			const was = next?.getBoundingClientRect().top;
			head.style.height = '';
			if (next && was !== undefined) (scroller ?? window).scrollBy(0, next.getBoundingClientRect().top - was);
		};
		addEventListener('scroll', absorb, { capture: true, passive: true });
		return () => removeEventListener('scroll', absorb, true);
	});

	// Earlier parts loaded under the placed card, or the card kept in place, take the place of the
	// room made for it.
	$effect(() => {
		void view;
		const placed = untrack(() => tail && list && placedIn(list));
		const kept = untrack(() => !placed && tail && held && cardOf(held));
		if (placed) makeRoom(placed, keptAt);
		else if (kept) makeRoom(kept, kept.getBoundingClientRect().top);
	});

	/** The nearest box the element scrolls in; null when it scrolls with the page. */
	function scrollerOf(element: HTMLElement): HTMLElement | null {
		let scroller: HTMLElement | null = element.parentElement;
		while (scroller && !/(auto|scroll)/.test(getComputedStyle(scroller).overflowY)) scroller = scroller.parentElement;
		return scroller;
	}

	/** Let the report's card reach the top of the visible area, or `at` on screen, however little
	 *  follows it: the space after the conversation grows to what is missing (none when enough
	 *  follows). */
	function makeRoom(element: HTMLElement, at?: number) {
		if (!tail || !element.offsetParent) return;
		const scroller = scrollerOf(element);
		const page = !scroller;
		const port = page ? window.innerHeight : scroller!.clientHeight;
		const portTop = page ? 0 : scroller!.getBoundingClientRect().top;
		// Measured with the space at a full screen, so the content overflows: a container's scroll
		// height never reports less than its own height, which would hide how short the content is.
		// The scroll position too, as a page the content got too short for may scroll back with it.
		tail.style.height = `${port}px`;
		const scrolled = page ? window.scrollY : scroller!.scrollTop;
		const height = page ? document.documentElement.scrollHeight : scroller!.scrollHeight;
		// What follows the card's top, without the space.
		const below = height - port - (scrolled + element.getBoundingClientRect().top - portTop);
		const margin = at === undefined ? parseFloat(getComputedStyle(element).scrollMarginTop) || 0 : at - portTop;
		tail.style.height = `${Math.max(0, Math.ceil(port - margin - below))}px`;
	}
	/** The step a pd request or a task proposal asked for in this conversation, until it is placed. */
	const pdTarget = $derived(pdLooking.target?.id === id ? pdLooking.target : null);
	/** Whose conversation `view` holds: for a moment after another is opened, still the last one's. */
	let viewOf = $state<string | null>(null);
	const pdView = $derived(viewOf === id ? view : null);
	const pdFound = $derived(pdTarget && pdView ? stepPlace(pdView, pdTarget) : undefined);
	/** The step, marked once found; `unsure` when the conversation may not be the right one. */
	let pdHit = $state<{ seq: number; unsure: boolean; proposal: boolean } | null>(null);
	// Earlier parts until the step is found or lies too far back; then it is shown, or, when
	// none fits or the earlier parts cannot be read, the newest part with a word why.
	$effect(() => {
		if (pdTarget && pdView && pdFound === undefined && !loadingEarlier && !earlierFailed) untrack(() => void loadEarlier());
	});
	$effect(() => {
		if (!pdTarget || !pdView) return;
		const seq = pdFound === undefined && earlierFailed ? null : pdFound;
		if (seq === undefined) return;
		const look = pdTarget;
		const unreadable = pdFound === undefined ? earlierFailed : null;
		pdLooking.done();
		untrack(() => void showPdRun(seq, look, unreadable !== null));
	});
	async function showPdRun(seq: number | null, look: PdLook, unreadable: boolean) {
		if (seq === null) {
			pdHit = null;
			list?.scrollIntoView({ block: 'start' });
			readingPlace?.retake();
			toasts.show('failed', stepMissText(look, unreadable));
			return;
		}
		const group = shown.find((row) => row.kind === 'tools' && row.items.some((tool) => tool.seq === seq));
		if (group) opened[group.key] = true;
		pdHit = { seq, unsure: look.unsure, proposal: look.command === null };
		await tick();
		list?.querySelector('[data-pd-hit]')?.scrollIntoView({ block: 'center' });
		readingPlace?.retake();
		atStep = true;
	}

	/** The step marked and the operations shown as one line that it is in. */
	const pdHitIn = $derived.by(() => {
		const seq = pdHit?.seq;
		const key = shown.find((row) => row.kind === 'tools' && row.items.some((tool) => tool.seq === seq))?.key;
		return seq === undefined || key === undefined ? null : { seq, key };
	});
	let pdHitBefore: typeof pdHitIn = null;
	/** Whether the step was jumped to and the user has not scrolled, clicked or typed since. */
	let atStep = false;
	$effect(() => {
		const leave = () => (atStep = false);
		for (const type of USER_SCROLL) addEventListener(type, leave, { capture: true, passive: true });
		return () => {
			for (const type of USER_SCROLL) removeEventListener(type, leave, true);
		};
	});
	// Until then, the step stays where it is on screen whatever comes around it. A card shown by its
	// time among those operations splits them: the step's part may be another line then, open as
	// the one before was.
	$effect.pre(() => {
		void shown;
		const before = pdHitBefore;
		const now = (pdHitBefore = pdHitIn);
		if (!before || !now || before.seq !== now.seq) return;
		untrack(() => {
			if (atStep) void keepInPlace(() => list?.querySelector<HTMLElement>('[data-pd-hit]'));
			if (before.key !== now.key) opened[now.key] = opened[before.key];
		});
	});

	// A sent-log entry's text: earlier parts until it is found or lies too far back, then it is
	// marked as a pick in 「我說過的話」 is; when it is not there, the newest part with a word why.
	const sentFound = $derived(sentLook && pdView ? sentPlace(pdView, sentLook) : undefined);
	// A new jump tries the earlier parts again, as a pick in 「我說過的話」 does.
	$effect.pre(() => {
		if (sentLook) untrack(() => (earlierFailed = null));
	});
	$effect(() => {
		if (sentLook && pdView && sentFound === undefined && !loadingEarlier && !earlierFailed) untrack(() => void loadEarlier());
	});
	$effect(() => {
		if (!sentLook) return;
		let why: string;
		if (pdView && typeof sentFound === 'number') {
			const seq = sentFound;
			untrack(() => {
				onsentdone?.();
				void reveal(seq);
			});
			return;
		} else if (pdView && sentFound === null) why = sentMissText(pdView, sentLook);
		else if (pdView && earlierFailed) why = `更早的對話讀不到（${earlierFailed}）`;
		else if (!pdView && problem) why = `對話紀錄讀不到（${problem}）`;
		else return;
		untrack(() => {
			onsentdone?.();
			list?.scrollIntoView({ block: 'start' });
			readingPlace?.retake();
			toasts.show('failed', `對話紀錄裡找不到這句話：${why}。`);
		});
	});

	// Earlier parts until the report's text is found or the conversation starts.
	$effect(() => {
		if (target && view && place === undefined && !loadingEarlier && !earlierFailed) untrack(() => void loadEarlier());
	});

	$effect(() => {
		const controllerId = id;
		view = null;
		viewOf = null;
		pdHit = null;
		usage = null;
		problem = null;
		opened = {};
		originals = {};
		notesOpen = {};
		markdown.clear();
		translatedMarkdown.clear();
		// Another conversation, or this one opened again: what failed may be tried again.
		untrack(() => translations.retry());
		loadingEarlier = false;
		earlierFailed = null;
		// Another controller's conversation: the room made for the last report or card goes.
		if (untrack(() => tail)) tail!.style.height = '';
		untrack(() => stopHolding());
		held = null;
		queued = [];
		steered = null;
		if (!controllerId) {
			view = { items: [], before: null, skipped: 0 };
			viewOf = controllerId;
			return;
		}
		const source = new EventSource(transcriptUrl(feed, controllerId, 'events'));
		untrack(() => (switching.watched[controllerId] = (switching.watched[controllerId] ?? 0) + 1));
		source.addEventListener('transcript', (event) => {
			const update: TranscriptUpdate = JSON.parse((event as MessageEvent).data);
			if (update.ok) {
				view = withLatest(view, update.page);
				queued = update.page.queuedMessages ?? [];
				if (steered !== JSON.stringify(queued)) steered = null;
				viewOf = controllerId;
				targetAtLastPage = untrack(() => judgedId) ?? null;
				reportAtLastPage = untrack(() => controller.lastReportAt);
				// The command line's label shows what the latest turn used.
				switching.current[controllerId] = update.page.current ?? null;
				usage = update.page.usage ?? null;
				problem = null;
			} else {
				if (update.reason !== problem) toasts.show('failed', `對話紀錄讀不到：${update.reason}`);
				problem = update.reason;
				queued = [];
			}
		});
		// Leaving the page or opening another controller ends both reads on the server too.
		return () => {
			source.close();
			earlier.cancel();
			switching.watched[controllerId] -= 1;
		};
	});

	/** The message picked in 「我說過的話」 while earlier parts are loaded until it is there. */
	let jumping = $state<number | null>(null);
	/** The message just scrolled to, marked for a moment. */
	let flashed = $state<number | null>(null);
	let markTimer: ReturnType<typeof setTimeout> | undefined;
	const MARK_MS = 2_200;
	// Another conversation: nothing is being looked for.
	$effect(() => {
		void id;
		untrack(() => {
			jumping = null;
			flashed = null;
		});
	});
	$effect(() => () => clearTimeout(markTimer));
	// Earlier parts until the picked message is loaded, then it is shown.
	$effect(() => {
		if (jumping === null || !view) return;
		const first = view.items[0]?.seq;
		if (first !== undefined && first <= jumping) {
			const seq = jumping;
			untrack(() => void reveal(seq));
		} else if (view.before === null) {
			jumping = null;
			untrack(() => toasts.show('failed', '這一則不在對話紀錄裡了。'));
		} else if (!loadingEarlier && !earlierFailed) untrack(() => void loadEarlier());
	});
	async function reveal(seq: number) {
		jumping = null;
		await tick();
		const element = list?.querySelector<HTMLElement>(`[data-seq="${seq}"]`);
		if (!element) {
			toasts.show('failed', '這一則不在對話紀錄裡了。');
			return;
		}
		element.scrollIntoView({ block: 'center' });
		// Parts above it that settle after the jump must not carry it off.
		requestAnimationFrame(() => element.scrollIntoView({ block: 'center' }));
		readingPlace?.retake(element);
		flashed = seq;
		clearTimeout(markTimer);
		markTimer = setTimeout(() => (flashed = null), MARK_MS);
	}
	/** The list of what the user said mounts a moment after the page itself, so it does not add to
	 *  the time before the page's own buttons work. */
	let mineReady = $state(false);
	onMount(() => {
		const timer = setTimeout(() => (mineReady = true), 0);
		return () => clearTimeout(timer);
	});
	/** Changes when the conversation gets a new item, for the list of what the user said. */
	const latestSeq = $derived(view?.items.at(-1)?.seq ?? -1);

	async function loadEarlier(): Promise<void> {
		const requested = view?.before;
		if (requested === null || requested === undefined || loadingEarlier) return;
		const controllerId = id;
		loadingEarlier = true;
		earlierFailed = null;
		const result = await earlier.read(controllerId, requested, feed);
		// Cancelled with its controller: what shows now belongs to another one.
		if (result.kind === 'cancelled') return;
		loadingEarlier = false;
		// The page is reloading already.
		if (result.kind === 'unpaired') return;
		if (controllerId !== id || !view) return;
		if (result.kind === 'failed') earlierFailed = '沒有收到看板伺服器的回應。';
		else if (result.update.ok) view = withEarlier(view, result.update.page, requested);
		else earlierFailed = result.update.reason;
		if (earlierFailed) toasts.readFailed(`更早的紀錄載入失敗：${earlierFailed}`);
	}

	// The unread reports shown are watched while they are, each as the element it is now.
	const seeing = $derived(!!onseen);
	let seenWatch = $state.raw<ReturnType<typeof watchSeen> | null>(null);
	$effect(() => {
		if (!seeing) return;
		const watcher = watchSeen((key) => onseen?.(key));
		seenWatch = watcher;
		return () => {
			watcher.stop();
			seenWatch = null;
		};
	});
	$effect(() => {
		void shown;
		void reported;
		if (!seenWatch || !list) return;
		const elements = [...list.querySelectorAll<HTMLElement>('[data-report-key]')];
		seenWatch.sync(elements.map((element) => ({ key: element.dataset.reportKey!, element, unread: element.dataset.unread === 'true' })));
	});

	// Watched again after every load, so an end that is still in view loads the next part. After a
	// failure only the button retries.
	$effect(() => {
		if (!end || view?.before == null || earlierFailed) return;
		const observer = new IntersectionObserver((entries) => {
			if (entries.some((entry) => entry.isIntersecting)) void loadEarlier();
		});
		observer.observe(end);
		return () => observer.disconnect();
	});
</script>

<!-- What an asking message says above its tag line, folded in its first card until opened, and
     shown and translated as the replies are. -->
{#snippet askingNoteFold(seq: number)}
	{@const note = askingNotes.get(seq) ?? ''}
	{@const translation = englishNotes.has(seq) ? (translated[note] ?? { status: 'pending' as const }) : null}
	<div class="asking-note" data-translation={translation?.status}>
		<button class="fold" aria-expanded={!!notesOpen[seq]} onclick={() => (notesOpen[seq] = !notesOpen[seq])}>主控的說明 {notesOpen[seq] ? '▾' : '▸'}</button>
		{#if notesOpen[seq]}
			<div class="note-body">
				{#if translation?.status === 'pending'}
					<p class="meta translating" role="status"><span class="spinning" aria-hidden="true"><LoaderCircle size="1em" /></span>翻譯中</p>
				{/if}
				{#if translation?.status === 'pending' && translation.partial}
					<div class="text md" lang="zh-Hant-TW" data-partial>{@html translatedMarkdown.html(seq, translation.partial, tracker)}</div>
				{:else if translation?.status === 'done'}
					<div class="text md" lang="zh-Hant-TW">{@html translatedMarkdown.html(seq, translation.text, tracker)}</div>
					<button class="fold original-toggle" aria-expanded={!!originals[`n${seq}`]} onclick={() => (originals[`n${seq}`] = !originals[`n${seq}`])}>
						{originals[`n${seq}`] ? '收起原文' : '看原文'}
					</button>
					{#if originals[`n${seq}`]}
						<div class="text md original" lang="en">{@html markdown.html(seq, note, tracker)}</div>
					{/if}
				{:else}
					<div class="text md">{@html markdown.html(seq, note, tracker)}</div>
					{#if translation?.status === 'failed'}
						<p class="untranslated">翻譯失敗，顯示原文（{translation.reason}）</p>
					{/if}
				{/if}
			</div>
		{/if}
	</div>
{/snippet}

<div class="frame">
<section class="history" data-block="transcript" bind:this={list} onsubmitcapture={hold}>
	<div class="strips" bind:this={strips} aria-hidden="true"></div>
	{#if held}<div class="head" bind:this={head} aria-hidden="true"></div>{/if}
	<!-- Until the conversation is read, where they were asked is not known: those still waited on above it. -->
	{#if !view}
		{#each asksShownBeforeRead as ask (ask.id)}
			<BoardAskCard {ask} />
		{/each}
	{/if}
	{#if unplaced && card}
		<!-- With `onunplaced`, the page shows the question alone instead, and says so. -->
		{#if target && isQuestion(target) && !onunplaced}<p class="empty">找不到提出這題的原訊息。</p>{/if}
		<div class="placed">{@render card(placedTranslation)}</div>
	{/if}
	{#if view}
		{#if view.skipped}
			<p class="note">有 {view.skipped} 行紀錄讀不出來，已略過。</p>
		{/if}
		{#if shown.length || cards.length}
			<ol>
				{#each cards as message, index (queued.length - index)}
					<li class="said notice queued" data-kind="user">
						<p class="meta"><span class="program pending">列隊中</span></p>
						<div class="text plain">{message.text}</div>
						{#if message.steerable}
							<button class="steer" disabled={steering === id} aria-busy={steering === id} onclick={() => steer(message)}>
								{steering === id ? '送出中…' : STEER_LABEL[message.steerScope]}
							</button>
						{/if}
					</li>
				{/each}
				{#each shown as segment, index (segment.key)}
					{#if segment.kind === 'placed'}
						<!-- The guides are items of their own, so the list's gap falls on both sides of them. -->
						{#if index > 0}
							<li class="guide"><ArrowUp size="1em" />較新的訊息</li>
						{/if}
						<!-- `cards` is one list wherever they go, so what is being typed in one keeps the focus. -->
						<!-- The opened report is watched too: marked unread on it, it counts again only after leaving the screen.
						     Question cards shown there are not a report, whatever their message is. -->
						{@const cards = segment.questions ?? placedQuestions}
						{@const placedReport = segment.seq === null || (questionCards && placedQuestions.length) ? undefined : reported.get(segment.seq)}
						<li class="placed" data-seq={segment.seq ?? undefined} data-report-key={placedReport?.key} data-unread={placedReport ? placedReport.readAt === null && !placedReport.archived : undefined}>
							{#if questionCards && cards.length}
								{#snippet placedNote()}{@render askingNoteFold(segment.seq!)}{/snippet}
								{@render questionCards(cards, segment.seq !== null && askingNotes.has(segment.seq) ? placedNote : undefined)}
							{:else}{@render card?.(placedTranslation)}{/if}
						</li>
						{#if index < shown.length - 1 || view.before !== null}
							<li class="guide"><ArrowDown size="1em" />較早的訊息</li>
						{/if}
					{:else if segment.kind === 'timed'}
						<li class="asking">{@render questionCards?.(segment.questions, undefined)}</li>
					{:else if segment.kind === 'ask'}
						<li class="ask"><BoardAskCard ask={segment.ask} /></li>
					{:else if segment.kind === 'notice'}
						<li class="said notice" data-notice={segment.notice.id} data-kind={segment.notice.from === 'you' ? 'user' : 'assistant'}>
							<p class="meta">
								<span class="program" class:pending={segment.notice.pending}>{segment.notice.pending ? '尚未處理' : '程式通知'}</span>
								<span>{segment.notice.from === 'you' ? '你' : (speakers?.agent ?? '')}</span>
								<time datetime={segment.notice.at}>{formatTime(segment.notice.at)}</time>
							</p>
							<CopyButton text={segment.notice.text} />
							<div class="text plain">{segment.notice.text}</div>
						</li>
					{:else if segment.kind === 'text' && questionCards && asking.has(segment.item.seq)}
						{@const seq = segment.item.seq}
						{#snippet note()}{@render askingNoteFold(seq)}{/snippet}
						<li class="asking" data-seq={seq}>{@render questionCards(asking.get(seq)!, askingNotes.has(seq) ? note : undefined)}</li>
					{:else if segment.kind === 'text' && reportCard && reported.get(segment.item.seq)?.tag === 'DONE'}
						{@const translation = english.has(segment.item.seq) ? (translated[segment.item.text] ?? { status: 'pending' as const }) : null}
						{@const report = reported.get(segment.item.seq)!}
						<li class="report" data-seq={segment.item.seq} data-report-key={report.key} data-unread={report.readAt === null && !report.archived}>{@render reportCard(report, translation)}</li>
					{:else if segment.kind === 'text'}
						{@const marked = reported.get(segment.item.seq)}
						{@const translation = english.has(segment.item.seq) ? (translated[segment.item.text] ?? { status: 'pending' }) : null}
						<li class="said" class:flashed={flashed === segment.item.seq} data-seq={segment.item.seq} data-report-key={marked?.key} data-unread={marked ? marked.readAt === null && !marked.archived : undefined} class:reported={!!marked} class:done={marked?.tag === 'DONE'} class:unread={marked?.readAt === null} data-kind={segment.item.kind} data-translation={translation?.status}>
							<p class="meta">
								{#if marked}<span class="label">{itemLabel(marked)}</span>{/if}
								{#if segment.item.kind === 'user' && segment.item.via === 'line' && !speakers}<span class="relayed"><Bot size="1.1em" aria-hidden="true" />{LINE_RELAY_NAME}</span>{:else}<span class:speaker={!!speakers} title={speakers ? (segment.item.kind === 'user' ? (speakers.user ?? undefined) : speakers.agent) : segment.item.kind === 'user' ? undefined : `@${controller.hcomName}`}>{segment.item.kind === 'user' ? (speakers?.user ?? '你') : (speakers?.agent ?? `@${lastSegment(controller.hcomName)}`)}</span>{/if}
								{#if segment.item.time}
									<time datetime={segment.item.time}>{formatTime(segment.item.time)}</time>
								{/if}
								{#if translation?.status === 'pending'}
									<span class="translating" role="status"><span class="spinning" aria-hidden="true"><LoaderCircle size="1em" /></span>翻譯中</span>
								{/if}
							</p>
							<CopyButton text={segment.item.text} />
							{#if translation?.status === 'pending' && translation.partial}
								<!-- Codex is still writing it: its complete sentences so far, in place of the original. -->
								<div class="text md" lang="zh-Hant-TW" data-partial>{@html translatedMarkdown.html(segment.item.seq, translation.partial, tracker)}</div>
							{:else if translation?.status === 'done'}
								<div class="text md" lang="zh-Hant-TW">{@html translatedMarkdown.html(segment.item.seq, translation.text, tracker)}</div>
								<button class="fold original-toggle" aria-expanded={!!originals[segment.key]} onclick={() => (originals[segment.key] = !originals[segment.key])}>
									{originals[segment.key] ? '收起原文' : '看原文'}
								</button>
								{#if originals[segment.key]}
									<div class="text md original" lang="en">{@html markdown.html(segment.item.seq, segment.item.text, tracker)}</div>
								{/if}
							{:else if segment.item.kind === 'user'}
								<!-- What the user attached from the board shows as the files themselves. -->
								{@const parts = splitAttachments(segment.item.text)}
								{#if parts.body.trim()}<div class="text md">{@html markdown.html(segment.item.seq, parts.body, tracker)}</div>{/if}
								<AttachmentList paths={parts.paths} />
							{:else}
								<div class="text md">{@html markdown.html(segment.item.seq, segment.item.text, tracker)}</div>
								{#if translation?.status === 'failed'}
									<p class="untranslated">翻譯失敗，顯示原文（{translation.reason}）</p>
								{/if}
							{/if}
						</li>
					{:else}
						<li class="tools">
							<button
								class="fold"
								aria-expanded={!!opened[segment.key]}
								onclick={() => (opened[segment.key] = !opened[segment.key])}
							>
								{toolsSummary(segment.items)}
							</button>
							{#if opened[segment.key]}
								<ul>
									{#each segment.items as tool (tool.seq)}
										<li class:failed={tool.error} class:pd-hit={pdHit?.seq === tool.seq} data-pd-hit={pdHit?.seq === tool.seq || undefined}
											>{toolLine(tool)}{#if pdHit?.seq === tool.seq && pdHit.unsure}<span class="unsure" title={pdHit.proposal ? '看板認不出提案者是哪一段對話，這一步可能不是那次送出' : 'pd 沒有查證呼叫者，這一步可能不是那個請求的'}
													>可能不準</span
												>{/if}</li
										>
									{/each}
								</ul>
							{/if}
						</li>
					{/if}
				{/each}
			</ol>
		{:else}
			<p class="empty">還沒有對話。</p>
		{/if}
		{#if view.before !== null}
			<!-- Scrolling it into view loads too; while a part is on its way it turns, so the end of the
			     list does not look stuck. -->
			<button class="earlier" bind:this={end} onclick={loadEarlier} disabled={loadingEarlier} aria-busy={loadingEarlier}>
				{#if loadingEarlier}<span class="spinning" aria-hidden="true"><LoaderCircle size="1em" /></span>載入中…{:else}載入更早{/if}
			</button>
		{/if}
	{:else if problem}
		<p class="failed">對話紀錄讀不到。</p>
	{:else}
		<p class="empty loading" role="status" aria-busy="true"><span class="spinning" aria-hidden="true"><LoaderCircle size="1em" /></span>讀取中…</p>
	{/if}
	{#if target || held}<div class="tail" bind:this={tail} aria-hidden="true"></div>{/if}
</section>
{#if mineReady && id && !speakers?.user}<MyMessages {feed} {id} version={latestSeq} revision={view?.revision} {jumping} failure={jumping === null ? null : earlierFailed} onpick={(seq) => { earlierFailed = null; jumping = seq; }} onretry={() => void loadEarlier()} />{/if}
</div>

<style>
	/* The conversation and, beside it, the list of what the user said. */
	.frame {
		display: flex;
		align-items: flex-start;
		gap: 0.6rem;
	}
	.frame > .history {
		flex: 1;
		min-width: 0;
	}
	@media (max-width: 760px) {
		.frame {
			display: block;
		}
	}
	.history {
		display: flex;
		flex-direction: column;
		gap: 0.35rem;
	}
	/* The message just picked in the list: a frame and a tint, so it shows without colour too. */
	.said.flashed {
		outline: 2px solid var(--accent);
		outline-offset: 2px;
		background: color-mix(in srgb, var(--accent) 18%, transparent);
	}
	/* Only measured: takes no room and is never seen. The height is set on a phone alone (+page.svelte). */
	.strips {
		position: fixed;
		top: 0;
		left: 0;
		width: 1px;
		height: var(--pd-banners-h, 0px);
		visibility: hidden;
		pointer-events: none;
	}
	/* Takes no room until it is given some: the list's gap after it is taken back. */
	.head {
		flex: none;
		margin-bottom: -0.35rem;
	}
	/* minmax(0, …): a wide code block or table must not widen the list past its column; it
	   scrolls sideways in its own box instead. */
	ol {
		display: grid;
		grid-template-columns: minmax(0, 1fr);
		gap: 0.4rem;
		margin: 0;
		padding: 0;
		list-style: none;
	}
	p {
		margin: 0;
	}
	/* Midway between the report and the text next to it, well apart from both. */
	.guide {
		margin-block: 1.3rem;
		display: flex;
		align-items: center;
		justify-content: center;
		gap: 0.3rem;
		font-size: max(0.75rem, var(--min-font, 0px));
		color: var(--muted);
	}
	/* A faint line across the column, the words in its middle. */
	.guide::before,
	.guide::after {
		content: '';
		flex: 1;
		border-top: 1px solid color-mix(in srgb, var(--text) 15%, var(--bg));
	}
	.guide::before {
		margin-right: 0.4rem;
	}
	.guide::after {
		margin-left: 0.4rem;
	}
	/* The newest text has no guide above it: as far from the heading as a guide would be, so
	   neither shows once it is scrolled to. */
	li.placed:first-child {
		margin-top: 1.7rem;
	}
	/* Some room around it when scrolled to, below the phone's fixed bar and the strips under it too;
	   what is above it stays just out of view. The copy of its card starts as low (+page.svelte). */
	.placed,
	.placed :global([data-opened]) {
		scroll-margin-block: 1rem;
	}
	@media (max-width: 760px) {
		.placed,
		.placed :global([data-opened]) {
			scroll-margin-top: calc(5rem + var(--pd-banners-h, 0px));
		}
	}
	.said {
		position: relative;
		border: 1px solid var(--line);
		border-radius: var(--radius);
		padding: 0.5rem 0.7rem;
	}
	.said[data-kind='user'] {
		background: var(--surface);
	}
	/* A name of any length: one line, clear of the copy button. */
	.speaker {
		max-width: calc(100% - 2rem);
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	/* Sent for the user by the resident LINE agent: told from 你 by the icon too. */
	.relayed {
		display: inline-flex;
		align-items: center;
		gap: 0.25rem;
	}
	/* Said by the program, not in the client's record: a dashed frame and its label. */
	.said.notice {
		border-style: dashed;
	}
	.program {
		padding: 0 0.45rem;
		border: 1px solid var(--line);
		border-radius: var(--radius-pill);
	}
	.program.pending {
		border-color: var(--warn);
		color: var(--warn);
	}
	.plain {
		white-space: pre-wrap;
		overflow-wrap: anywhere;
	}
	/* Across the card's foot, a target for a thumb. */
	.steer {
		display: block;
		width: 100%;
		min-height: 44px;
		margin-top: 0.5rem;
		font-size: max(1rem, var(--min-font, 0px));
	}
	/* Waiting is not unavailable: no strike-through. */
	.said .steer[aria-busy='true'] {
		text-decoration: none;
	}
	/* A text an inbox report carries: framed green, with the report's label. */
	.said.reported {
		border-color: color-mix(in srgb, var(--ok) 60%, var(--bg));
	}
	.label {
		padding: 0 0.45rem;
		border-radius: var(--radius-pill);
		background: var(--ok);
		color: var(--bg);
	}
	:global(:root[data-theme='light']) .said.reported {
		border: 2px solid var(--text);
		padding: calc(0.5rem - 1px) calc(0.7rem - 1px);
	}
	:global(:root[data-theme='light']) .label {
		border: 1px solid var(--text);
		background: var(--bg);
		color: var(--text);
	}
	/* A finished report, read or not, is framed dark green; unread, its label is filled like the
	   one in the inbox list. */
	:global(:root[data-theme='light']) .said.reported.done {
		border-color: var(--ok);
	}
	:global(:root[data-theme='light']) .said.reported.done.unread .label {
		border-color: transparent;
		background: var(--ok);
		color: var(--bg);
	}
	.meta {
		display: flex;
		flex-wrap: wrap;
		gap: 0.2rem 0.8rem;
		font-size: max(0.75rem, var(--min-font, 0px));
		color: var(--muted);
		overflow-wrap: anywhere;
	}
	.text {
		overflow-wrap: anywhere;
	}
	.translating {
		display: inline-flex;
		align-items: center;
		gap: 0.25rem;
	}
	.original {
		margin-top: 0.3rem;
		padding-left: 0.6rem;
		border-left: 2px solid var(--line);
		color: var(--muted);
	}
	.untranslated {
		margin-top: 0.2rem;
		font-size: max(0.75rem, var(--min-font, 0px));
		color: var(--muted);
	}
	.asking-note {
		margin: 0 0 0.7rem;
	}
	.note-body {
		margin-top: 0.3rem;
		padding-left: 0.6rem;
		border-left: 2px solid var(--line);
	}
	.fold {
		padding: 0.1rem 0;
		border: 0;
		background: none;
		color: var(--muted);
		font: inherit;
		font-size: max(0.8rem, var(--min-font, 0px));
		text-align: left;
		cursor: pointer;
	}
	ul {
		display: grid;
		gap: 0.15rem;
		margin: 0.2rem 0 0.2rem 0.8rem;
		padding: 0;
		list-style: none;
		font-size: max(0.8rem, var(--min-font, 0px));
		color: var(--muted);
		overflow-wrap: anywhere;
	}
	.earlier {
		display: inline-flex;
		align-items: center;
		gap: 0.4rem;
		align-self: flex-start;
	}
	.loading {
		display: flex;
		align-items: center;
		gap: 0.4rem;
	}
	.spinning {
		display: inline-flex;
		color: var(--muted);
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
	.failed {
		color: var(--danger);
	}
	/* The `pd run` the pd window's 查看對話 asked for. */
	.pd-hit {
		margin: 0 -0.4rem;
		padding: 0.1rem 0.4rem;
		border-left: 3px solid var(--warn);
		border-radius: calc(var(--radius) - 4px);
		background: color-mix(in srgb, var(--warn) 14%, transparent);
		scroll-margin: 4rem;
	}
	:global(:root[data-theme='light']) .pd-hit {
		background: none;
		outline: 2px solid var(--warn);
	}
	.unsure {
		margin-left: 0.5rem;
		padding: 0 0.4rem;
		border: 1px solid var(--warn);
		border-radius: var(--radius-pill);
		font-size: max(0.75rem, var(--min-font, 0px));
		color: var(--warn);
	}
	.note,
	.empty {
		font-size: max(0.85rem, var(--min-font, 0px));
		color: var(--muted);
	}
</style>
