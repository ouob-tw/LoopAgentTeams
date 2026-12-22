// Files attached to a message box, by the box's owner (the controllers' draft or an agent's), so
// files picked for one recipient never go to another opened meanwhile. Each starts uploading as
// soon as it is picked; the box shows it from the browser's own copy until it is sent or removed.
// They are not kept across a reload, but for those sent to a closed agent (bringing.ts).
import { request } from './api.ts';
import { attachmentKind, attachmentUrl, CHUNK_BYTES, type AttachmentKind } from './attachments.ts';
import type { KeptFile } from './bringing.ts';
import { holdsUnsent } from './build-update.ts';
import { holdsLoose } from './link-open.ts';

export interface Attachment {
	key: number;
	name: string;
	size: number;
	kind: AttachmentKind;
	/** The browser's own copy, for the preview. */
	preview: string;
	/** Bytes the board has received. */
	received: number;
	/** The full path on the board host once the whole file is there. */
	path: string | null;
	error: string | null;
}

/** An uploaded file the board no longer has. */
const GONE_TEXT = '已不在主機上，請移除後重新附上。';

/** Why a request failed, as the server worded it when it did. */
function failure(result: { message: string; body?: unknown }, fallback: string): string {
	const reason = (result.body as { reason?: unknown } | null | undefined)?.reason;
	return typeof reason === 'string' ? reason : `${fallback}（${result.message}）`;
}

class Attaching {
	byOwner = $state<Record<string, Attachment[]>>({});
	#next = 0;
	/** Told when the uploaded files of a box change by the user or a send (agent-boxes.svelte.ts). */
	changed: ((owner: string) => void) | null = null;

	list(owner: string): Attachment[] {
		return this.byOwner[owner] ?? [];
	}

	/** The paths to send, or why the message has to wait. */
	ready(owner: string): { ok: true; paths: string[] } | { ok: false; reason: string } {
		const list = this.list(owner);
		const gone = list.find((file) => file.error === GONE_TEXT);
		if (gone) return { ok: false, reason: `附件「${gone.name}」${GONE_TEXT}` };
		if (list.some((file) => file.error)) return { ok: false, reason: '有附件上傳失敗，請先移除。' };
		if (list.some((file) => !file.path)) return { ok: false, reason: '附件還在上傳，請稍候再送出。' };
		return { ok: true, paths: list.map((file) => file.path as string) };
	}

	add(owner: string, files: Iterable<File>): void {
		for (const file of files) {
			const key = ++this.#next;
			// Read back through the state, not `??= []`, whose value is the plain array before it is made reactive.
			this.byOwner[owner] ??= [];
			this.byOwner[owner].push({
				key,
				name: file.name || 'file',
				size: file.size,
				kind: attachmentKind(file.name),
				preview: URL.createObjectURL(file),
				received: 0,
				path: null,
				error: null
			});
			void this.#upload(owner, key, file);
		}
	}

	remove(owner: string, key: number): void {
		const list = this.list(owner);
		const file = list.find((item) => item.key === key);
		if (file) URL.revokeObjectURL(file.preview);
		this.byOwner[owner] = list.filter((item) => item.key !== key);
		this.changed?.(owner);
	}

	/** Show these files, which the board has, in the box in place of those of `had`, from the board where
	 *  this page has no copy of its own; any other one in the box stays. */
	show(owner: string, files: KeptFile[], had: KeptFile[]): void {
		const here = this.list(owner);
		if (!files.length && !had.length) return;
		const among = (list: KeptFile[], file: Attachment) => list.some((one) => one.path === file.path);
		for (const file of here) if (among(had, file) && !among(files, file)) URL.revokeObjectURL(file.preview);
		const shown = files.map(({ name, size, path }) => here.find((file) => file.path === path) ?? { key: ++this.#next, name, size, kind: attachmentKind(name), preview: attachmentUrl(path), received: size, path, error: null });
		this.byOwner[owner] = [...shown, ...here.filter((file) => !among(had, file) && !among(files, file))];
		void this.check(owner);
	}

	/** Mark the uploaded files the board no longer has (its upload folder was emptied), so
	 *  that they are attached again. One that cannot be told is left as it is. */
	async check(owner: string): Promise<void> {
		await Promise.all(
			this.list(owner).map(async ({ key, path, error }) => {
				if (!path || error) return;
				const response = await fetch(attachmentUrl(path), { headers: { range: 'bytes=0-0' }, cache: 'no-store' }).catch(() => null);
				void response?.body?.cancel();
				if (response?.status === 404) this.#fail(owner, key, GONE_TEXT);
			})
		);
	}

	/** Move the files of one box to another's, after its own. */
	move(from: string, to: string): void {
		if (!this.list(from).length) return;
		this.byOwner[to] = [...this.list(to), ...this.list(from)];
		this.byOwner[from] = [];
	}

	/** Forget the files that went out with a message; ones added while it was sending stay. */
	sent(owner: string, paths: string[]): void {
		for (const file of this.list(owner)) if (file.path && paths.includes(file.path)) this.remove(owner, file.key);
	}

	/** The live entry, if it was not removed meanwhile. */
	#find(owner: string, key: number): Attachment | undefined {
		return this.list(owner).find((item) => item.key === key);
	}

	async #upload(owner: string, key: number, file: File): Promise<void> {
		const started = await request<{ id: string; path: string }>('/api/uploads', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ name: file.name || 'file', size: file.size })
		});
		if (!started.ok) return this.#fail(owner, key, failure(started, '上傳失敗'));
		for (let offset = 0; offset < file.size; offset += CHUNK_BYTES) {
			if (!this.#find(owner, key)) return;
			const piece = await request(`/api/uploads/${started.value.id}?offset=${offset}`, {
				method: 'PUT',
				headers: { 'content-type': 'application/octet-stream' },
				body: file.slice(offset, offset + CHUNK_BYTES)
			});
			if (!piece.ok) return this.#fail(owner, key, failure(piece, '上傳中斷'));
			const entry = this.#find(owner, key);
			if (entry) entry.received = Math.min(file.size, offset + CHUNK_BYTES);
		}
		const entry = this.#find(owner, key);
		if (!entry) return;
		entry.path = started.value.path;
		this.changed?.(owner);
	}

	#fail(owner: string, key: number, reason: string): void {
		const entry = this.#find(owner, key);
		if (entry) entry.error = reason;
	}
}

export const attaching = new Attaching();
// A reload would drop them (see build-update.ts).
holdsUnsent(() => Object.values(attaching.byOwner).some((files) => files.length > 0));
// A page left through a link in the installed app loads again; files waiting to be sent cannot be
// put back, so the user is asked first (link-open.ts).
holdsLoose({
	label: '待送的附件',
	present: () => Object.values(attaching.byOwner).some((files) => files.length > 0),
	discard() {
		for (const [owner, files] of Object.entries(attaching.byOwner)) for (const file of [...files]) attaching.remove(owner, file.key);
		return true;
	}
});
