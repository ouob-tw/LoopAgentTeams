// The demos the 示意頁 tab lists, read from `GET /api/demo-share` and kept by the page: the tab's
// count, the list, the detail and the settings shortcut all show this one copy. A failed read is its
// own state ("failed"), never an empty list, so a deep link to a demo is not taken for a deleted one.
import { request } from './api.ts';
import type { DemoPage } from './demo-pages.ts';

class DemoPages {
	pages = $state.raw<DemoPage[] | null>(null);
	/** `failed`: the list could not be read; `pages` is what an earlier read gave, if any. */
	status = $state<'idle' | 'loading' | 'ready' | 'failed'>('idle');
	/** The demo whose switch is being saved. */
	saving = $state<string | null>(null);
	/** Why the last save did not go through. */
	saveError = $state<string | null>(null);
	#read = 0;

	get sharedCount(): number {
		return this.pages?.filter((page) => page.shared).length ?? 0;
	}

	/** Read the list again. Resolves once this read is over (or a later one has taken over). */
	async load(): Promise<void> {
		const mine = ++this.#read;
		this.status = 'loading';
		const result = await request<{ demos: DemoPage[] }>('/api/demo-share');
		if (mine !== this.#read) return;
		if (result.ok && Array.isArray(result.value.demos)) {
			this.pages = result.value.demos;
			this.status = 'ready';
		} else if (!(!result.ok && result.unpaired)) this.status = 'failed';
	}

	/** Turn a demo's share on or off; false, with the list as it was, when it did not go through. */
	async setShared(name: string, shared: boolean): Promise<boolean> {
		if (this.saving !== null) return false;
		this.saving = name;
		this.saveError = null;
		++this.#read;
		const result = await request<{ demos: DemoPage[] }>('/api/demo-share', {
			method: 'PUT',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ name, shared })
		});
		this.saving = null;
		if (result.ok && Array.isArray(result.value.demos)) {
			// Each row keeps its place, so the one just switched stays under the finger; the facts
			// that follow the share (keeping time, address) come from the server.
			const fresh = new Map(result.value.demos.map((page) => [page.name, page]));
			this.pages = (this.pages ?? result.value.demos).map((page) => fresh.get(page.name) ?? page);
			this.status = 'ready';
			return true;
		}
		if (!(!result.ok && result.unpaired)) this.saveError = '沒有改到，請檢查網路後再按一次。';
		return false;
	}
}

export const demoPages = new DemoPages();
