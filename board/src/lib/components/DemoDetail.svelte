<script lang="ts">
	import PreviewLock from './PreviewLock.svelte';
	import { preview } from '#lib/board/preview.ts';
	// One demo's page in the 示意頁 tab: its title and name, when it was published and how long it is
	// kept, the share and 永久保存 switches, copy-address and open-in-new-tab buttons, and the page itself in a
	// frame. The frame shows `/demo-preview/<name>/`, which only a logged-in browser may read and
	// which the server sandboxes; the frame carries the same sandbox. Before it is put in, a HEAD
	// request checks the preview can be read; a failed one, or a frame that has not loaded in 10
	// seconds, shows what happened with 重試預覽 and 新分頁開啟, never an empty frame.
	import { request } from '#lib/board/api.ts';
	import { demoPages } from '#lib/board/demo-pages.svelte.ts';
	import { fullUrl, heading, keepText, stamp } from '#lib/board/demo-pages.ts';
	import { testDevice } from '#lib/board/test-device.svelte.ts';
	import { onDestroy } from 'svelte';

	let { name, timeZone, now }: { name: string; timeZone: string; now: number } = $props();

	/** How long the frame may take to load before the preview counts as failed. */
	const LOAD_TIMEOUT_MS = 10_000;
	const COPIED_MS = 2_500;

	const page = $derived(demoPages.pages?.find((each) => each.name === name) ?? null);
	const previewPath = $derived(`/demo-preview/${encodeURIComponent(name)}/`);

	let phase = $state<'checking' | 'loading' | 'ready' | 'failed'>('checking');
	/** Counts the tries, so a retry puts a new frame in. */
	let attempt = $state(0);
	let timer: ReturnType<typeof setTimeout> | undefined;
	let checking = 0;
	let aborter: AbortController | undefined;
	let destroyed = false;

	/** Stop whatever the last try still waits for: its timer and its HEAD request. */
	function stop() {
		clearTimeout(timer);
		aborter?.abort();
		aborter = undefined;
	}

	/** Check that the preview can be read, then let the frame load it. The ten seconds start with the
	 *  check: a HEAD that never answers fails the preview too. */
	async function check(forName: string) {
		stop();
		const mine = ++checking;
		phase = 'checking';
		const control = (aborter = new AbortController());
		timer = setTimeout(() => {
			if (mine !== checking || destroyed) return;
			control.abort();
			if (phase === 'checking' || phase === 'loading') phase = 'failed';
		}, LOAD_TIMEOUT_MS);
		const result = await request(`/demo-preview/${encodeURIComponent(forName)}/`, { method: 'HEAD', cache: 'no-store', signal: control.signal }, async () => null);
		if (mine !== checking || destroyed) return;
		if (!result.ok) {
			clearTimeout(timer);
			if (!result.unpaired) phase = 'failed';
			return;
		}
		attempt++;
		phase = 'loading';
	}
	function loaded() {
		if (phase !== 'loading') return;
		clearTimeout(timer);
		phase = 'ready';
	}
	// A page found in the list starts its preview; another demo starts over.
	let started: string | null = null;
	$effect(() => {
		const target = page ? name : null;
		if (target === started) return;
		started = target;
		stop();
		checking++;
		copied = null;
		if (target !== null) void check(target);
	});

	let copied = $state<'done' | 'refused' | null>(null);
	let copiedTimer: ReturnType<typeof setTimeout> | undefined;
	let address = $derived(page ? fullUrl(page.shareUrl, location.origin) : '');
	async function copy() {
		clearTimeout(copiedTimer);
		try {
			await navigator.clipboard.writeText(address);
			if (destroyed) return;
			copied = 'done';
			copiedTimer = setTimeout(() => (copied = null), COPIED_MS);
		} catch {
			if (!destroyed) copied = 'refused';
		}
	}
	onDestroy(() => {
		destroyed = true;
		checking++;
		stop();
		clearTimeout(copiedTimer);
	});

	async function toggle(event: Event & { currentTarget: HTMLInputElement }, what: 'shared' | 'keep') {
		const box = event.currentTarget;
		const ok = await demoPages.change(name, what === 'keep' ? { keep: box.checked } : { shared: box.checked });
		if (!ok) box.checked = !box.checked;
	}
</script>

<section class="demo" aria-label="示意頁 {name}">
	{#if demoPages.status === 'failed' && !page}
		<div class="problem" role="alert">
			<p>讀不到示意頁清單，請檢查網路後再試。</p>
			<button type="button" onclick={() => void demoPages.load()}>重新載入</button>
		</div>
	{:else if demoPages.pages === null}
		<p class="note">讀取中…</p>
	{:else if !page}
		<p class="problem" role="status">清單裡沒有 {name}，這一頁可能已經刪除。</p>
	{:else}
		<header>
			<h2>{heading(page)}</h2>
			{#if page.title}<p class="name">{page.name}</p>{/if}
			<p class="meta">
				{#if page.shared}<span class="badge">已公開</span>{/if}
				<span>發布於 {stamp(page.publishedAt, timeZone)}</span>
			</p>
			<p class="meta keep">{keepText(page, now, timeZone)}</p>
		</header>
		<div class="actions">
			<label class="switch">
				<input
					type="checkbox"
					role="switch"
					checked={page.shared}
					disabled={demoPages.saving !== null || preview.on || testDevice.view !== null}
					onchange={(event) => void toggle(event, 'shared')}
				/>
				<span>公開分享{testDevice.view ? '（測試用裝置只能看，不能改）' : ''}</span>
			</label>
			<label class="switch">
				<input
					type="checkbox"
					role="switch"
					checked={page.expiresAt === null}
					disabled={demoPages.saving !== null || preview.on || testDevice.view !== null}
					onchange={(event) => void toggle(event, 'keep')}
				/>
				<span>永久保存</span>
			</label>
			<PreviewLock />
			<button type="button" class="act copy" onclick={() => void copy()}>{copied === 'done' ? '已複製 ✓' : '複製網址'}</button>
			<a class="act" href="/demo/{encodeURIComponent(page.name)}/" target="_blank" rel="noopener noreferrer">新分頁開啟 ↗</a>
		</div>
		{#if demoPages.saveError?.name === name}<p class="problem" role="alert">{demoPages.saveError.message}</p>{/if}
		{#if copied === 'refused'}
			<p class="problem" role="alert">瀏覽器不讓這個頁面使用剪貼簿，請自己複製下面的網址：<input class="manual" readonly value={address} aria-label="對外網址" onfocus={(event) => event.currentTarget.select()} /></p>
		{/if}
		<p class="hint">沙盒預覽若顯示不完整，可改按「新分頁開啟 ↗」</p>
		<div class="preview">
			{#if phase === 'checking' || phase === 'loading'}
				<p class="loading" role="status">載入預覽中…</p>
			{/if}
			{#if phase === 'failed'}
				<div class="problem" role="alert">
					<p>無法載入預覽，請重試或改用新分頁開啟。</p>
					<span class="buttons">
						<button type="button" class="act" onclick={() => void check(name)}>重試預覽</button>
						<a class="act" href="/demo/{encodeURIComponent(page.name)}/" target="_blank" rel="noopener noreferrer">新分頁開啟 ↗</a>
					</span>
				</div>
			{:else if phase !== 'checking'}
				{#key attempt}
					<iframe
						title="{heading(page)} 的預覽"
						src={previewPath}
						sandbox="allow-scripts allow-popups"
						referrerpolicy="no-referrer"
						class:hidden={phase !== 'ready'}
						onload={loaded}
					></iframe>
				{/key}
			{/if}
		</div>
	{/if}
</section>

<style>
	.demo {
		display: flex;
		flex-direction: column;
		gap: 0.6rem;
		min-width: 0;
		line-height: 1.6;
	}
	h2 {
		margin: 0;
		font-size: max(1.2rem, var(--min-font, 0px));
		overflow-wrap: anywhere;
	}
	p {
		margin: 0;
	}
	.name,
	.meta,
	.note,
	.hint {
		color: var(--muted);
		overflow-wrap: anywhere;
	}
	.meta {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 0 0.6rem;
	}
	.badge {
		padding: 0 0.6rem;
		border: 1px solid var(--text);
		border-radius: var(--radius-pill);
		color: var(--text);
		font-weight: 700;
		white-space: nowrap;
	}
	.actions {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 0.5rem 0.8rem;
	}
	.switch {
		display: flex;
		align-items: center;
		gap: 0.5rem;
		min-height: 44px;
	}
	.switch input {
		width: 1.2rem;
		height: 1.2rem;
		margin: 0;
	}
	.act {
		display: inline-flex;
		align-items: center;
		justify-content: center;
		min-height: 44px;
		padding: 0 0.9rem;
		box-sizing: border-box;
		white-space: nowrap;
		color: var(--text);
		background: var(--surface);
		border: 1px solid var(--line);
		border-radius: var(--radius);
		text-decoration: none;
		font: inherit;
	}
	.problem {
		padding: 0.5rem 0.7rem;
		border: 2px solid var(--warn);
		border-radius: var(--radius);
		overflow-wrap: anywhere;
	}
	.problem p {
		margin-bottom: 0.4rem;
	}
	.problem button:not(.act) {
		min-height: 44px;
	}
	.buttons {
		display: flex;
		flex-wrap: wrap;
		gap: 0.5rem;
	}
	.manual {
		display: block;
		width: 100%;
		min-height: 44px;
		margin-top: 0.4rem;
		box-sizing: border-box;
	}
	.preview {
		display: flex;
		flex-direction: column;
		gap: 0.5rem;
		min-height: 20rem;
	}
	.loading {
		color: var(--muted);
	}
	iframe {
		flex: 1;
		width: 100%;
		min-height: 60vh;
		border: 1px solid var(--line);
		background: #fff;
	}
	iframe.hidden {
		position: absolute;
		width: 1px;
		height: 1px;
		min-height: 0;
		visibility: hidden;
		pointer-events: none;
	}
	/* E-ink light theme: solid text; the warning glyph and weight stay. */
	:global(:root[data-theme='light']) .name,
	:global(:root[data-theme='light']) .meta,
	:global(:root[data-theme='light']) .note,
	:global(:root[data-theme='light']) .hint,
	:global(:root[data-theme='light']) .loading {
		color: var(--text);
	}
</style>
