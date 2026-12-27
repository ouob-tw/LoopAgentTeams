// The board as the page sees it: the latest snapshot plus the state of the link to the server.
import { appearance } from './appearance.svelte.ts';
import { agentControl } from './agent-control.svelte.ts';
import { reloadPage } from './api.ts';
import { checkBuild } from './build-update.ts';
import { connectBoard, type Connection, type LinkState } from './client.ts';
import { messaging } from './messaging.svelte.ts';
import { toasts } from './toasts.svelte.ts';
import { reaches, withEarlier, withNewest, type ArchivePage } from './archive.ts';
import type { PdSnapshot } from './pd.ts';
import type { TrustConfirmation } from './trust-confirm.ts';
import type { ProposalsSnapshot } from './task-proposals.ts';
import { EMPTY_AUTOMATION, type AutomationSnapshot } from './automation.ts';
import { readAutomation } from './automation-actions.ts';
import { EMPTY_ALERTS, type AlertsSnapshot } from './alerts.ts';
import { EMPTY_RESIDENTS, type ResidentsSnapshot } from './residents.ts';
import { readAlerts } from './alert-actions.ts';
import type { QuotaSnapshot } from './quota.ts';
import { translatePref } from './translate-pref.svelte.ts';
import { heardSnapshot, unattendedUi } from './unattended-ui.svelte.ts';
import type { TranslateMode } from './translate-mode.ts';
import type { UsageStyle } from './usage.ts';
import { justRecorded } from './question-message.ts';
import type { BoardSnapshot, InboxQuestion } from './types.ts';
import { voiceCall } from './voice-call.svelte.ts';

/** One turn of the refresh icon: the page's `spin` animation. */
const TURN_MS = 1_000;
/** How long past the end of its turn the icon is given to end it by itself. The icon stops when its
 *  animation says a turn is over (`turnEnded`); this only stops one that has none to end: a button
 *  out of sight, or a page nobody is looking at. */
const TURN_GRACE_MS = 1_000;

export class LiveBoard {
	snapshot: BoardSnapshot;
	link = $state<LinkState>('connecting');
	refreshing = $state(false);
	/** Refreshes under way; the icon may stop only when none is. */
	#refreshesOpen = 0;
	#stopIcon: ReturnType<typeof setTimeout> | undefined;
	/** Counts the Herdr tab moves the server announced, so pages showing a position read it again. */
	tabMoves = $state(0);
	/** The 額度 tab's accounts as the server last read them; null until it sends them. */
	quota = $state.raw<QuotaSnapshot | null>(null);
	/** pd's waiting requests as the server last read them, and when this page got them (their
	 *  times count on from then); null until it sends them. */
	pd = $state.raw<{ snapshot: PdSnapshot; at: number } | null>(null);
	/** The 任務提案 waiting for the user as the server last sent them; null until it sends them. */
	proposals = $state.raw<ProposalsSnapshot | null>(null);
	/** Folder-trust questions waiting for the user (#775). */
	trust = $state.raw<TrustConfirmation[]>([]);
	/** The 自動化 tab's tasks as the server last sent them. */
	automation = $state.raw<AutomationSnapshot>(EMPTY_AUTOMATION);
	/** The automation red cards. */
	alerts = $state.raw<AlertsSnapshot>(EMPTY_ALERTS);
	/** The 常駐 Agent tab; revision 0 until the stream has sent it. */
	residents = $state.raw<ResidentsSnapshot>(EMPTY_RESIDENTS);
	/** The processed items loaded so far, newest first; null until loaded, 'failed' when the newest
	 *  page could not be read: then only the retry button, or opening the view again, reads it. */
	archive = $state<ArchivePage | 'failed' | null>(null);
	/** Loading the page after the loaded ones; after a failure only the button tries again. */
	archiveEarlier = $state<'idle' | 'loading' | 'failed'>('idle');
	/** Where the loaded archive stops while it goes on further back; null once it reaches the end. */
	get earlierFrom(): string | null {
		return typeof this.archive === 'object' ? (this.archive?.before ?? null) : null;
	}
	/** The answered questions of the controller whose conversation is shown, as last read; empty
	 *  for another controller until they are read. */
	answered = $state.raw<{ controllerId: string; questions: InboxQuestion[] }>({ controllerId: '', questions: [] });
	#connection: Connection | undefined;
	#archiveLoads = 0;
	#answeredLoads = 0;
	#answeredShown = 0;
	/** Questions shown as answered since they left the inbox recorded, as the inbox last had them:
	 *  kept while the board still has them recorded and the answered list read does not have them yet. */
	#recorded: InboxQuestion[] = [];

	constructor(initial: BoardSnapshot, pd: PdSnapshot | null = null, automation: AutomationSnapshot = EMPTY_AUTOMATION, alerts: AlertsSnapshot = EMPTY_ALERTS) {
		this.snapshot = $state(initial);
		heardSnapshot(initial.revision);
		this.automation = automation;
		this.alerts = alerts;
		if (pd) this.pd = { snapshot: pd, at: Date.now() };
	}

	/** Start listening; returns the function that stops it. */
	connect(): () => void {
		this.#connection = connectBoard({
			onSnapshot: (snapshot) => {
				const { controllerId, questions } = this.answered;
				const recorded = justRecorded(this.snapshot.inbox, snapshot, controllerId).filter(
					(item) => !questions.some((entry) => entry.key === item.key)
				);
				if (recorded.length) {
					this.#recorded.push(...recorded);
					this.answered = { controllerId, questions: [...questions, ...recorded] };
				}
				this.snapshot = snapshot;
				heardSnapshot(snapshot.revision);
			},
			onState: (state) => {
				const back = this.link === 'offline' && state === 'live';
				this.link = state;
				toasts.setLinkDown(state === 'offline');
				if (!back) return;
				// A deploy restarts the server: the page may now run an older build than it serves.
				checkBuild({ restarted: true });
				// What could not be read while it was down: a new snapshot may not come to read it again.
				// Not failed until this read says so, or its notice would show meanwhile.
				for (const owner of [agentControl, messaging]) {
					for (const [id, failed] of Object.entries(owner.loadFailed)) {
						if (!failed) continue;
						owner.loadFailed[id] = false;
						void owner.load(id);
					}
				}
			},
			onTabMoved: () => this.tabMoves++,
			onQuota: (quota) => (this.quota = quota),
			onPd: (snapshot) => (this.pd = { snapshot, at: Date.now() }),
			onProposals: (proposals) => (this.proposals = proposals),
			onTrust: (waiting) => (this.trust = waiting),
			onUsageStyle: (style) => (appearance.usageStyle = style),
			onResidents: (residents) => {
				if (residents.revision > this.residents.revision) this.residents = residents;
			},
			onAlerts: (alerts) => {
				if (alerts.revision > this.alerts.revision) this.alerts = alerts;
			},
			onAutomation: (automation) => {
				if (automation.revision > this.automation.revision) this.automation = automation;
			},
			onVoice: (voice) => voiceCall.told(voice),
			onTranslateMode: (mode) => (translatePref.mode = mode),
			onUnattendedSettings: () => unattendedUi.settingsChanges++,
			// Only a record this page has loaded is shown anywhere; others load when opened. A
			// controller's sent log has the interrupts of its turn.
			onAgentAction: (agentId) => {
				if (agentControl.log[agentId]) void agentControl.load(agentId);
				if (messaging.sent[agentId]) void messaging.load(agentId);
			},
			onUnpaired: reloadPage
		});
		return () => this.#connection?.close();
	}

	async mark(key: string, read: boolean): Promise<void> {
		if (!this.#connection) throw new Error('not connected');
		await this.#connection.mark(key, read);
	}

	/** Change how the usage line reads on every device. The page shows the new style only once the
	 *  board has saved it, so a style that was not saved is never shown; a failure is a toast. */
	async setUsageStyle(style: UsageStyle): Promise<void> {
		try {
			if (!this.#connection) throw new Error('not connected');
			await this.#connection.setUsageStyle(style);
		} catch {
			toasts.show('failed', '用量列樣式沒有存成功，請稍後再試。');
		}
	}

	/** Change whether conversations open translated on every device. As with the usage style, the page
	 *  follows only once the board has saved it; a failure is a toast. */
	async setTranslateMode(mode: TranslateMode): Promise<void> {
		try {
			if (!this.#connection) throw new Error('not connected');
			await this.#connection.setTranslateMode(mode);
		} catch {
			toasts.show('failed', '對話翻譯偏好沒有存成功，請稍後再試。');
		}
	}

	/** Read the tasks now, as after a change this page made: the stream may be down. */
	async reloadAutomation(): Promise<void> {
		const automation = await readAutomation();
		if (automation && automation.revision > this.automation.revision) this.automation = automation;
	}

	/** Read the red cards now, as after closing one: the stream may be down. */
	async reloadAlerts(): Promise<void> {
		const alerts = await readAlerts();
		if (alerts && alerts.revision > this.alerts.revision) this.alerts = alerts;
	}

	/** Read the newest page again, keeping the earlier pages already loaded below it. */
	async loadArchive(): Promise<void> {
		// Loads can overlap; only the answer to the latest one is kept.
		const load = ++this.#archiveLoads;
		const shown = () => (typeof this.archive === 'object' ? this.archive : null);
		let loaded: ArchivePage | 'failed' | null;
		try {
			loaded = (await this.#connection?.archive()) ?? null;
			// More reports were archived than one page holds: read on down to the ones already shown,
			// so none in between is left out.
			while (loaded?.before && load === this.#archiveLoads && !reaches(loaded, shown())) {
				loaded = withEarlier(loaded, await this.#connection!.archive(loaded.before));
			}
		} catch {
			loaded = 'failed';
		}
		if (load !== this.#archiveLoads) return;
		// The server's clock: reports it no longer keeps leave the earlier pages too.
		this.archive = loaded === null || loaded === 'failed' ? loaded : withNewest(shown(), loaded, Date.parse(this.snapshot.generatedAt));
	}

	/** Read this controller's answered questions again; a read that fails leaves what was shown.
	 *  Reads can overlap: an answer is shown unless a later read's was already, so one that is
	 *  slow to come back does not keep the earlier ones from showing. */
	async loadAnswered(controllerId: string): Promise<void> {
		const load = ++this.#answeredLoads;
		if (this.answered.controllerId !== controllerId) {
			this.answered = { controllerId, questions: [] };
			this.#recorded = [];
		}
		let questions: InboxQuestion[];
		try {
			questions = (await this.#connection?.answered(controllerId)) ?? [];
		} catch {
			return;
		}
		if (load < this.#answeredShown || this.answered.controllerId !== controllerId) return;
		this.#answeredShown = load;
		this.#recorded = this.#recorded.filter(
			(item) => this.snapshot.recordedKeys.includes(item.key) && !questions.some((question) => question.key === item.key)
		);
		this.answered = { controllerId, questions: [...questions, ...this.#recorded] };
	}

	#earlierLoad: Promise<void> | undefined;
	/** Add the page after the loaded ones. While one is being read, waits for that one. */
	loadEarlier(): Promise<void> {
		return (this.#earlierLoad ??= this.#readEarlier().finally(() => (this.#earlierLoad = undefined)));
	}
	async #readEarlier(): Promise<void> {
		const before = this.earlierFrom;
		if (!before) return;
		this.archiveEarlier = 'loading';
		let page: ArchivePage;
		try {
			page = (await this.#connection?.archive(before)) ?? { items: [], before };
		} catch {
			this.archiveEarlier = 'failed';
			toasts.readFailed('更早的已處理項目載入失敗，請按「載入更早」再試一次。');
			return;
		}
		this.archiveEarlier = 'idle';
		// The newest page was read again meanwhile and let these go: the page belongs to nothing shown.
		if (typeof this.archive === 'object' && this.archive?.before === before) this.archive = withEarlier(this.archive, page);
	}

	async refresh(): Promise<void> {
		this.refreshing = true;
		this.#refreshesOpen++;
		clearTimeout(this.#stopIcon);
		const started = performance.now();
		try {
			await this.#connection?.refresh();
		} catch {
			toasts.readFailed('重新整理失敗，請稍後再試。');
		} finally {
			this.#refreshesOpen--;
			if (this.#refreshesOpen === 0) {
				// The icon stops at the end of a turn, at least one, so a quick answer still shows: when its
				// animation ends the turn (`turnEnded`), not by a clock of this page, which the animation does
				// not follow when its first frame is late. Where nothing turns (reduced motion) the busy state
				// still lasts to the end of the same whole turn, so a quick answer is seen, with no grace.
				const elapsed = performance.now() - started;
				const reduced = typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
				const end = Math.max(1, Math.ceil(elapsed / TURN_MS)) * TURN_MS;
				this.#stopIcon = setTimeout(() => this.#stopRefreshing(), Math.max(1, end + (reduced ? 0 : TURN_GRACE_MS) - elapsed));
			}
		}
	}

	/** The refresh icon came to the end of a turn: it stops here once every refresh is answered. */
	turnEnded(): void {
		if (this.#refreshesOpen === 0) this.#stopRefreshing();
	}

	#stopRefreshing(): void {
		clearTimeout(this.#stopIcon);
		if (this.#refreshesOpen === 0) this.refreshing = false;
	}
}
