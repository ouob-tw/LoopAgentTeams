// One pre-authorization file being edited: what was read, the form, and saving each change as it is
// made. The form follows the file when it loads or saves, so a change made elsewhere meanwhile is
// refused at saving rather than lost.
import { request } from './api.ts';
import { changesFrom, formFrom, revertedForm, type AllowChoice, type PreauthForm, type PreauthLayer, type PreauthScope, type BranchSwitch, type LockChange, type PreauthSettings, type SiteLocks, type SwitchAction, type TableChange } from './preauth.ts';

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
const UNCONFIRMED = '未能確認是否已寫入，請重新載入。';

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
	#again = false;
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

	#put(changes: unknown, sha256?: string) {
		return request<PreauthSettings>(this.#url, {
			method: 'PUT',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ layer: this.scope, controller: this.#controller, sha256, changes }),
			signal: AbortSignal.timeout(ANSWER_MS)
		});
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

	#refused(result: { kind: string; body?: unknown }, noAnswer: string) {
		this.refusal = result.kind === 'http' ? ((result.body as PreauthRefusal | null) ?? {}) : { reason: noAnswer };
	}

	/** Read the file again, dropping any text not yet saved. */
	async reload() {
		this.busy = true;
		const result = await this.#inTurn(() => request<PreauthSettings>(this.#url));
		this.busy = false;
		if (result.ok) this.#show(result.value);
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
			this.#show(result.value);
		}
		return result.ok;
	}

	setAllow(action: string, choice: AllowChoice) {
		const edited = this.form?.actions[action];
		if (!edited) return;
		// An unset global reads as 要問 already: pressing it says nothing new.
		if (this.scope === 'global' && choice === 'ask' && edited.allow === 'inherit') return;
		// 要問 also ends the standing yeses, even where the setting said so already.
		if (this.scope === 'project' && choice === 'ask') {
			const open = (this.layer?.actions[action]?.always ?? []).filter((entry) => !entry.closed_at);
			edited.close = open.map((entry) => entry.branch ?? entry.target ?? '');
		}
		edited.allow = choice;
		void this.save();
	}

	setBranches(action: string, branches: string[]) {
		const edited = this.form?.actions[action];
		if (!edited) return;
		edited.branches = branches;
		void this.save();
	}

	/** Close the standing yes of an action at one branch or target. */
	closeAlways(action: string, place: string) {
		const edited = this.form?.actions[action];
		if (!edited || edited.close.includes(place)) return;
		edited.close = [...edited.close, place];
		void this.save();
	}

	/** Save what differs from the file. Saves run one at a time, each naming the hash the one before
	 *  it left, so quick changes do not refuse one another. A refusal puts back what it sent; a change
	 *  made meanwhile still gets its own try, and a later success does not hide the refusal. */
	async save() {
		if (this.#saving) {
			this.#again = true;
			return;
		}
		this.#saving = true;
		await this.#inTurn(() => this.#saveAll());
		this.#saving = false;
		// Changed after the last look, while the turn was ending.
		if (this.#again) void this.save();
	}

	async #saveAll() {
		let refusal: PreauthRefusal | null = null;
		do {
			this.#again = false;
			const changes = this.#changes();
			if (!this.layer || !Object.keys(changes).length) continue;
			this.#saves++;
			// A mark left from the last save must not stand beside this one's failure.
			this.savedMark = false;
			const sent = $state.snapshot(this.form)!;
			const result = await this.#put(changes, this.layer.sha256);
			if (!result.ok) {
				this.form = revertedForm(formFrom(this.layer), sent, $state.snapshot(this.form)!);
				if (!result.unpaired) this.#refused(result, UNCONFIRMED);
				refusal = this.refusal;
				continue;
			}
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
		} while (this.#again);
		this.refusal ??= refusal;
	}

	/** Switches on their way, by `<branch> <key>`, and what each is being set to. */
	switching = $state<Record<string, boolean>>({});
	/** Standing yeses being closed, by `<branch> <action>`. */
	closing = $state<Record<string, true>>({});

	async setSwitch(branch: string, key: BranchSwitch, on: boolean) {
		const id = `${branch} ${key}`;
		if (id in this.switching) return;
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

	#change(change: TableChange) {
		return this.#inTurn(async () => {
			this.#saves++;
			this.savedMark = false;
			const result = await this.#put(change, this.layer?.sha256);
			if (result.ok) {
				this.#take(result.value);
				this.#mark();
			} else if (!result.unpaired) {
				this.#refused(result, UNCONFIRMED);
			}
		});
	}

	/** Release, repair or reset a site lock. `refused`: nothing changed, and the locks shown are the
	 *  present ones when the answer brought them. `unknown`: no answer, so it may have been done. */
	changeLock(change: LockChange): Promise<{ state: 'done' | 'unknown' } | { state: 'refused'; reason: string }> {
		return this.#inTurn(async () => {
			this.#saves++;
			const result = await this.#put(change);
			if (result.ok) {
				this.#take(result.value);
				return { state: 'done' };
			}
			if (result.kind !== 'http') return { state: 'unknown' };
			const body = result.body as (PreauthRefusal & { site_locks?: SiteLocks }) | null;
			if (body?.site_locks && this.settings) this.settings = { ...this.settings, site_locks: body.site_locks };
			return { state: 'refused', reason: body?.reason ?? body?.message ?? '未變更，請重新讀取狀態' };
		});
	}
}
