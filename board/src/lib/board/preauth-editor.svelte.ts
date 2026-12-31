// One pre-authorization file being edited: what was read, the form, and saving each change as it is
// made. The form follows the file when it loads or saves, so a change made elsewhere meanwhile is
// refused at saving rather than lost.
import { request } from './api.ts';
import { SWITCHES, changesFrom, formFrom, revertedForm, type AllowChoice, type PreauthForm, type PreauthLayer, type PreauthScope, type BranchSwitch, type LockChange, type PreauthSettings, type SiteLocks, type SwitchAction, type TableChange } from './preauth.ts';

export interface PreauthRefusal {
	reason?: string;
	problems?: string[];
	current?: string | null;
	toUndo?: string[];
	message?: string;
}

const SAVED_MARK_MS = 2_000;
/** No answer by then counts as none; the write may still have gone through. */
const ANSWER_MS = 10_000;
/** With less than this left of it, a press still waiting its turn is not sent any more. */
const LEAST_MS = 500;
const UNCONFIRMED = '未能確認是否已寫入，請重新載入。';
const UNSENT = '前一項還沒有回應，這項未送出，請再按一次。';

/** How ending a lock went. `refused`: with why, and whether the locks shown may be out of date.
 *  `unknown`: it may have been done. */
export type LockOutcome = { state: 'done' | 'unknown' } | { state: 'refused'; reason: string; reread: boolean };

/** Saves of the global file, which change what a controller's page shows as in effect. */
export const globalFile = $state({ saves: 0 });

export class PreauthEditor {
	readonly scope: PreauthScope;
	readonly #url: string;
	readonly #controller: string | undefined;
	settings = $state.raw<PreauthSettings | null>(null);
	/** The file the form was read from; a save names its hash. */
	layer = $state.raw<PreauthLayer | null>(null);
	form = $state<PreauthForm | null>(null);
	refusal = $state.raw<PreauthRefusal | null>(null);
	busy = $state(false);
	/** A save went through a moment ago. */
	savedMark = $state(false);
	#saving = false;
	/** When the first change made during a save runs out of time; null while there is none. */
	#again: number | null = null;
	#saves = 0;
	#markTimer: ReturnType<typeof setTimeout> | undefined;

	/** Without a controller this edits the global file; with one, its project's. */
	constructor(controller?: string) {
		this.scope = controller ? 'project' : 'global';
		this.#controller = controller;
		this.#url = controller ? `/api/preauth?controller=${encodeURIComponent(controller)}` : '/api/preauth';
	}

	#changes() {
		return this.layer && this.form ? changesFrom(this.layer, this.form, this.scope) : {};
	}

	/** One request at a time: each names the hash the one before it left. */
	#queue: Promise<unknown> = Promise.resolve();
	#waiting = 0;

	#inTurn<T>(job: () => Promise<T>): Promise<T> {
		this.#waiting++;
		const turn = this.#queue.then(job).finally(() => this.#waiting--);
		this.#queue = turn.catch(() => {});
		return turn;
	}

	/** As #inTurn, for a press: the time runs from the press, its wait included. Null when it ran out before
	 *  its turn; it is not sent later then. */
	#timely<T>(job: (until: number) => Promise<T>): Promise<T | null> {
		const until = performance.now() + ANSWER_MS;
		let waiting = true;
		const tooLate = new Promise<null>((resolve) => {
			setTimeout(() => {
				if (!waiting) return;
				waiting = false;
				resolve(null);
			}, ANSWER_MS);
		});
		const turn = this.#inTurn(async () => {
			const go = waiting && until - performance.now() >= LEAST_MS;
			waiting = false;
			return go ? job(until) : null;
		});
		return Promise.race([turn, tooLate]);
	}

	/** The hash each of this page's own writes left, by the one it was made on. */
	#written = new Map<string, string>();

	#wrote(before: string, after: string | undefined) {
		if (!after || after === before) return;
		this.#written.set(before, after);
		this.#written.delete(after);
	}

	/** The hash for a change made while the page showed `seen`: past this page's own writes since, but
	 *  not past anyone else's, which the page may have read but the user had not seen. */
	#latest(seen: string): string {
		let sha256 = seen;
		for (let next = this.#written.get(sha256); next; next = this.#written.get(sha256)) sha256 = next;
		return sha256;
	}

	#put(changes: unknown, until: number, sha256?: string) {
		return request<PreauthSettings>(this.#url, {
			method: 'PUT',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ layer: this.scope, controller: this.#controller, sha256, changes }),
			signal: AbortSignal.timeout(Math.max(1, Math.round(until - performance.now())))
		});
	}

	/** The file as it was just read. This page's writes before it lead nowhere from here: someone may have
	 *  put an earlier content back, which has its earlier hash. */
	#read(loaded: PreauthSettings) {
		this.#written.clear();
		this.#show(loaded);
	}

	#show(loaded: PreauthSettings) {
		this.settings = loaded;
		this.layer = loaded.layers[this.scope] ?? null;
		this.form = this.layer && formFrom(this.layer);
		this.refusal = null;
	}

	/** What a write answered: text not yet saved stays in the form for its own save. */
	#take(written: PreauthSettings) {
		if (!Object.keys(this.#changes()).length) return this.#show(written);
		this.settings = written;
		this.layer = written.layers[this.scope] ?? null;
		this.refusal = null;
	}

	#mark() {
		this.savedMark = true;
		clearTimeout(this.#markTimer);
		this.#markTimer = setTimeout(() => (this.savedMark = false), SAVED_MARK_MS);
	}

	/** An answer without a body is no board's: what is between may give up on a write that went through. */
	#refused(result: { kind: string; body?: unknown }, noAnswer: string) {
		this.refusal = (result.kind === 'http' && (result.body as PreauthRefusal | null)) || { reason: noAnswer };
	}

	/** Read the file again, dropping any text not yet saved. */
	async reload() {
		this.busy = true;
		const result = await this.#inTurn(() => request<PreauthSettings>(this.#url, { signal: AbortSignal.timeout(ANSWER_MS) }));
		this.busy = false;
		if (result.ok) this.#read(result.value);
		else if (!result.unpaired) this.#refused(result, '讀不到設定，請檢查網路後再試。');
	}

	/** Called when the dialog or tab opens. Text not yet saved stays, also text typed while it reads,
	 *  and keeps the hash it was typed from; only what is in effect is brought up to date. A read
	 *  that a save overtook is dropped: it would bring back the older file's hash. Whether what is
	 *  shown was read now. */
	async opened(): Promise<boolean> {
		const saves = this.#saves;
		const result = await request<PreauthSettings>(this.#url);
		if (saves !== this.#saves || this.#waiting) return false;
		if (!result.ok) {
			if (!result.unpaired) this.#refused(result, '讀不到設定，請檢查網路後再試。');
		} else if (Object.keys(this.#changes()).length) {
			this.settings = result.value;
			this.refusal = null;
		} else {
			this.#read(result.value);
		}
		return result.ok;
	}

	setAllow(action: string, choice: AllowChoice) {
		const edited = this.form?.actions[action];
		if (!edited) return;
		// An unset global reads as 要問 already: pressing it says nothing new.
		if (this.scope === 'global' && choice === 'ask' && edited.allow === 'inherit') return;
		edited.allow = choice;
		void this.save();
	}

	setBranches(action: string, branches: string[]) {
		const edited = this.form?.actions[action];
		if (!edited) return;
		edited.branches = branches;
		void this.save();
	}

	/** Save what differs from the file. Saves run one at a time, each naming the hash the one before
	 *  it left, so quick changes do not refuse one another. A refusal puts back what it sent; a change
	 *  made meanwhile still gets its own try, and a later success does not hide the refusal. */
	async save() {
		const until = performance.now() + ANSWER_MS;
		if (this.#saving) {
			this.#again ??= until;
			return;
		}
		this.#saving = true;
		await this.#inTurn(() => this.#saveAll(until));
		this.#saving = false;
		// Changed after the last look, while the turn was ending.
		if (this.#again !== null) void this.save();
	}

	async #saveAll(first: number) {
		let refusal: PreauthRefusal | null = null;
		let next: number | null = first;
		do {
			const until: number = next;
			this.#again = null;
			const changes = this.#changes();
			if (!this.layer || !Object.keys(changes).length) break;
			if (until - performance.now() < LEAST_MS) {
				this.form = formFrom(this.layer);
				refusal ??= this.refusal ?? { reason: UNSENT };
				break;
			}
			this.#saves++;
			// A mark left from the last save must not stand beside this one's failure.
			this.savedMark = false;
			const sent = $state.snapshot(this.form)!;
			const before = this.layer.sha256;
			const result = await this.#put(changes, until, before);
			next = this.#again;
			if (!result.ok) {
				this.form = revertedForm(formFrom(this.layer), sent, $state.snapshot(this.form)!);
				if (!result.unpaired) this.#refused(result, UNCONFIRMED);
				refusal = this.refusal;
				continue;
			}
			this.#wrote(before, result.value.layers[this.scope]?.sha256);
			// Text typed while this was on its way stays in the form for its own save.
			if (JSON.stringify(this.form) === JSON.stringify(sent)) {
				this.#show(result.value);
			} else {
				this.settings = result.value;
				this.layer = result.value.layers[this.scope] ?? null;
				this.refusal = null;
			}
			if (this.scope === 'global') globalFile.saves++;
			this.#mark();
		} while (next !== null);
		this.refusal ??= refusal;
	}

	/** Switches on their way, by `<branch> <key>`, and what each is being set to. */
	switching = $state<Record<string, boolean>>({});
	/** Standing yeses being closed, by `<branch> <action>`. */
	closing = $state<Record<string, true>>({});

	/** Pressing 要問 also ends the standing yeses, even where the switch is off already. */
	async setSwitch(branch: string, key: BranchSwitch, on: boolean) {
		const id = `${branch} ${key}`;
		const row = this.layer?.branch_targets?.[branch];
		const { action } = SWITCHES.find((item) => item.key === key)!;
		if (!row || id in this.switching) return;
		if (row[key] === on && (on || !row.always.some((entry) => entry.action === action))) return;
		this.switching[id] = on;
		await this.#change({ branch_targets: { [branch]: { [key]: on } } });
		delete this.switching[id];
	}

	async closeBranchAlways(branch: string, action: SwitchAction) {
		const id = `${branch} ${action}`;
		if (id in this.closing) return;
		this.closing[id] = true;
		await this.#change({ close_branch_always: { branch, action } });
		delete this.closing[id];
	}

	async #change(change: TableChange) {
		const seen = this.layer?.sha256;
		if (!seen) return;
		const sent = await this.#timely(async (until) => {
			this.#saves++;
			this.savedMark = false;
			const before = this.#latest(seen);
			const result = await this.#put(change, until, before);
			if (result.ok) {
				this.#wrote(before, result.value.layers[this.scope]?.sha256);
				this.#take(result.value);
				this.#mark();
			} else if (!result.unpaired) {
				this.#refused(result, UNCONFIRMED);
			}
			return true;
		});
		// What went before it may have left its own reason, which says more.
		if (!sent) this.refusal ??= { reason: UNSENT };
	}

	/** Release, repair or reset a site lock. Only the locks shown change with it: the settings read with
	 *  the answer may hold someone else's change, which an edit on its way here must still run into. */
	async changeLock(change: LockChange): Promise<LockOutcome> {
		const outcome = await this.#timely(async (until): Promise<LockOutcome> => {
			this.#saves++;
			const result = await this.#put(change, until);
			const showLocks = (site_locks: SiteLocks | null | undefined) => {
				if (site_locks && this.settings) this.settings = { ...this.settings, site_locks };
				return !!site_locks;
			};
			if (result.ok) {
				showLocks(result.value.site_locks);
				return { state: 'done' };
			}
			const body = result.kind === 'http' ? (result.body as (PreauthRefusal & { site_locks?: SiteLocks }) | null) : null;
			const fresh = showLocks(body?.site_locks);
			const reason = body?.reason ?? body?.message;
			// A server error without the locks, or an answer that is not the board's, tells nothing of what was done.
			if (!reason || (!fresh && (result.status ?? 0) >= 500)) return { state: 'unknown' };
			return { state: 'refused', reason, reread: !fresh };
		});
		return outcome ?? { state: 'refused', reason: UNSENT, reread: false };
	}
}
