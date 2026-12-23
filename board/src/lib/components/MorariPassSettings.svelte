<script lang="ts">
	import PreviewLock from './PreviewLock.svelte';
	import { preview } from '#lib/board/preview.ts';
	// One row of the settings' 通行證 (PassSettings.svelte): the Morari pass (ADR 0017) or the LINE
	// agent pass (ADR 0018). What it may do, whether there is one and it is on, its last use, and making, replacing or disabling it. A new pass shows once, until the dialog reads the
	// list again; the board keeps only its hash. A test device sees it and changes nothing.
	import Check from '@lucide/svelte/icons/check';
	import Copy from '@lucide/svelte/icons/copy';
	import ShieldCheck from '@lucide/svelte/icons/shield-check';
	import ShieldOff from '@lucide/svelte/icons/shield-off';
	import { request, type ApiResult } from '#lib/board/api.ts';
	import { TIME_ZONE } from '#lib/board/automation.ts';
	import { passUseText, type PassStatus } from '#lib/board/morari-pass.ts';
	import { testDevice } from '#lib/board/test-device.svelte.ts';

	/** Which pass, where it is kept, and who it is given to and stops. */
	const KINDS = {
		morari: { name: 'Morari', may: '操作看板，不含登入與 passkey 核准', api: '/api/morari-pass', holder: 'Morari', stopped: '助理' },
		line: { name: 'LINE agent', may: '看狀態、傳話、開主控、回答待決題', api: '/api/line-agent-pass', holder: 'LINE agent', stopped: ' LINE agent ' }
	} as const;
	let { kind }: { kind: keyof typeof KINDS } = $props();
	const pass = $derived(KINDS[kind]);

	let status = $state.raw<PassStatus | null>(null);
	/** The pass just made: shown until the dialog opens again. */
	let fresh = $state<string | null>(null);
	let copied = $state(false);
	let failure = $state('');
	let busy = $state(false);
	/** The change that waits for a confirmation. */
	let confirming = $state<'replace' | 'disable' | null>(null);
	let read = 0;
	const locked = $derived(preview.on || testDevice.view !== null);
	const JSON_BODY = { headers: { 'content-type': 'application/json' }, body: '{}' };

	/** Read the state again, forgetting a pass shown before; called when the dialog opens. */
	export async function load() {
		fresh = null;
		failure = '';
		confirming = null;
		const mine = ++read;
		const result = await request<PassStatus>(pass.api);
		if (mine !== read) return;
		if (result.ok) status = result.value;
		else if (!result.unpaired) failure = refusal(result);
	}

	function refusal(result: Extract<ApiResult<unknown>, { ok: false }>): string {
		if (result.kind !== 'http') return '沒有送出，請檢查網路後再按一次。';
		const body = result.body as { error?: string; reason?: string } | null;
		if (body?.error === 'test_device' && body.reason) return body.reason;
		if (body?.error === 'pass_unreadable') return '失敗：看板的通行證檔讀不出來，請看主機上看板的紀錄。';
		return `失敗：看板伺服器回報錯誤（${result.status}）。`;
	}

	async function create() {
		if (busy || locked) return;
		busy = true;
		failure = '';
		copied = false;
		read++;
		const result = await request<{ pass: string; status: PassStatus }>(pass.api, { method: 'POST', ...JSON_BODY });
		if (result.ok) {
			fresh = result.value.pass;
			status = result.value.status;
		} else if (!result.unpaired) failure = refusal(result);
		confirming = null;
		busy = false;
	}

	async function disable() {
		if (busy || locked) return;
		busy = true;
		failure = '';
		read++;
		const result = await request<PassStatus>(pass.api, { method: 'DELETE', ...JSON_BODY });
		if (result.ok) {
			status = result.value;
			fresh = null;
		} else if (!result.unpaired) failure = refusal(result);
		confirming = null;
		busy = false;
	}

	async function copy() {
		if (!fresh) return;
		try {
			await navigator.clipboard.writeText(fresh);
			copied = true;
		} catch {
			failure = '複製失敗，請自行選取通行證。';
		}
	}

	const dayAndTime = new Intl.DateTimeFormat('zh-TW', { timeZone: TIME_ZONE, month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
	const at = (iso: string) => dayAndTime.format(Date.parse(iso));
</script>

<PreviewLock />
<div class="pass" role="group" aria-label="{pass.name} 通行證" data-pass={kind}>
	<div class="head">
		<h5>{pass.name}</h5>
		{#if status && status.state !== 'none'}
			<p class="state" class:on={status.state === 'active'}>
				{#if status.state === 'active'}
					<ShieldCheck size="1em" aria-hidden="true" />啟用中
				{:else}
					<ShieldOff size="1em" aria-hidden="true" />已停用
				{/if}
			</p>
		{/if}
	</div>
	<p class="note" data-pass-may>{pass.may}</p>
	{#if status}
		{#if status.state !== 'none'}
			<div class="uses" data-pass-state={status.state}>
				<p class="note">
					產生 {at(status.createdAt!)}{#if status.disabledAt}・停用 {at(status.disabledAt)}{/if}
				</p>
				{#if status.lastUse}
					<p class="note">最近使用 {at(status.lastUse.at)}</p>
					<p class="note" data-pass-use>{passUseText(status.lastUse)}</p>
				{:else}
					<p class="note">還沒用過</p>
				{/if}
			</div>
		{/if}

		{#if fresh}
			<div class="fresh" role="group" aria-label="新的通行證">
				<div class="secret">
					<code data-pass-secret>{fresh}</code>
					<button class="copy" aria-label="複製通行證" title="複製" onclick={() => void copy()}>
						{#if copied}<Check size="1em" aria-hidden="true" />{:else}<Copy size="1em" aria-hidden="true" />{/if}
					</button>
				</div>
				<p class="warn">只顯示這一次，請現在填進 {pass.holder}。</p>
			</div>
		{/if}

		{#if confirming}
			<div class="confirm" role="group" aria-label={confirming === 'replace' ? '確認換新' : '確認停用'}>
				<p class="warn">{confirming === 'replace' ? `舊通行證會立刻失效，${pass.holder} 要改填新的。` : `停用後${pass.stopped}不能再操作看板。`}</p>
				<div class="choices">
					<button class="danger" disabled={busy} onclick={() => void (confirming === 'replace' ? create() : disable())}>
						{busy ? '處理中…' : confirming === 'replace' ? '確認換新' : '確認停用'}
					</button>
					<button disabled={busy} onclick={() => (confirming = null)}>取消</button>
				</div>
			</div>
		{:else}
			<div class="choices">
				{#if status.state === 'active'}
					<button disabled={locked || busy} onclick={() => (confirming = 'replace')}>換新</button>
					<button class="danger" disabled={locked || busy} onclick={() => (confirming = 'disable')}>停用</button>
				{:else}
					<button disabled={locked || busy} onclick={() => void create()}>{busy ? '產生中…' : status.state === 'none' ? '產生通行證' : '產生新通行證'}</button>
				{/if}
			</div>
		{/if}
	{/if}
	{#if failure}
		<p class="failed" role="alert">{failure}</p>
	{/if}
</div>

<style>
	.pass {
		padding: 0.5rem 0.6rem;
	}
	.head {
		display: flex;
		flex-wrap: wrap;
		gap: 0 0.8rem;
		align-items: center;
		justify-content: space-between;
	}
	h5 {
		margin: 0;
		font-size: max(1rem, var(--min-font, 0px));
	}
	.state {
		display: flex;
		gap: 0.4rem;
		align-items: center;
		margin: 0;
		color: var(--muted);
	}
	.state :global(svg) {
		flex: none;
	}
	.state.on {
		color: var(--ok);
	}
	.note {
		margin: 0.2rem 0 0;
		font-size: max(0.8rem, var(--min-font, 0px));
		color: var(--muted);
		overflow-wrap: anywhere;
	}
	.fresh {
		margin-top: 0.5rem;
	}
	.secret {
		display: flex;
		gap: 0.4rem;
		align-items: center;
		padding: 0.4rem 0.6rem;
		border: 1px solid var(--text);
		border-radius: var(--radius);
	}
	.secret code {
		flex: 1;
		min-width: 0;
		font-family: var(--mono);
		/* Fills each line: the pass has no words, and a break at its hyphen leaves a gap. */
		word-break: break-all;
		user-select: all;
	}
	.copy {
		display: inline-grid;
		flex: none;
		place-items: center;
		min-width: 2.75rem;
		min-height: 2.75rem;
		margin: -0.3rem -0.4rem;
		padding: 0;
		border: none;
		background: none;
		color: var(--muted);
	}
	.copy:hover {
		color: var(--text);
	}
	.warn {
		margin: 0.35rem 0;
		color: var(--warn);
		font-size: max(0.85rem, var(--min-font, 0px));
	}
	.choices {
		margin-top: 0.5rem;
		display: flex;
		flex-wrap: wrap;
		gap: 0.4rem;
		align-items: center;
	}
	button.danger {
		color: var(--danger);
		border-color: var(--danger);
	}
	.failed {
		margin: 0.35rem 0 0;
		color: var(--danger);
		font-size: max(0.85rem, var(--min-font, 0px));
	}
	:global(:root[data-theme='light']) .warn {
		font-weight: 700;
	}
	@media (max-width: 600px) {
		.pass,
		.secret {
			padding: 0.25rem 0.5rem;
		}
	}
</style>
