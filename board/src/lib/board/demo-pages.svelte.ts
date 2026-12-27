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
	/** Why the last save did not go through, and for which demo: another demo does not show it. */
	saveError = $state<{ name: string; message: string } | null>(null);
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

	/** Turn a demo's share, or its keeping for good, on or off; false, with the list as it was, when it
	 *  did not go through. */
	async change(name: string, to: { shared: boolean } | { keep: boolean }): Promise<boolean> {
		if (this.saving !== null) return false;
		this.saving = name;
		this.saveError = null;
		++this.#read;
		const result = await request<{ demos: DemoPage[] }>('/api/demo-share', {
			method: 'PUT',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ name, ...to })
		});
		this.saving = null;
		if (result.ok && Array.isArray(result.value.demos)) {
			// The answer is the list as the server holds it now (order, added and removed demos too);
			// reads still on their way are older than it.
			++this.#read;
			this.pages = result.value.demos;
			this.status = 'ready';
			return true;
		}
		if (!(!result.ok && result.unpaired)) this.saveError = { name, message: '沒有改到，請檢查網路後再按一次。' };
		return false;
	}
}

export const demoPages = new DemoPages();
