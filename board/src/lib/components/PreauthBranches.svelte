<script lang="ts">
	// The branch table of a project with [branch_targets]: where each branch deploys, what it does
	// without asking, and the acceptance lock of a site that several branches share. A switch saves at
	// one press, and 要問 pressed again ends the standing yeses there; ending a lock takes two.
	import FileWarning from '@lucide/svelte/icons/file-warning';
	import LoaderCircle from '@lucide/svelte/icons/loader-circle';
	import Lock from '@lucide/svelte/icons/lock';
	import TriangleAlert from '@lucide/svelte/icons/triangle-alert';
	import type { PreauthEditor } from '#lib/board/preauth-editor.svelte.ts';
	import { ALWAYS_KINDS, SWITCHES, lockEnd, lockLook, resetEnd, type BranchTarget, type SiteLock, type SiteLocks } from '#lib/board/preauth.ts';
	import LockRelease from './LockRelease.svelte';
	import PreauthAllow from './PreauthAllow.svelte';

	let { editor }: { editor: PreauthEditor } = $props();

	const branches = $derived(Object.entries(editor.layer?.branch_targets ?? {}));
	const sites = $derived(editor.layer?.sites ?? {});
	const locks = $derived(editor.settings?.site_locks ?? null);
</script>

{#snippet lockRow(site: string, lock: SiteLock | undefined, all: SiteLocks)}
	{@const look = lockLook(lock, all)}
	<div class="lock" data-lock={look?.state ?? 'free'}>
		{#if look}
			<span class="badge" class:bad={look.bad} title={look.detail}>
				{#if look.state === 'deploying'}<LoaderCircle size="1em" aria-hidden="true" />{:else if look.bad}<TriangleAlert size="1em" aria-hidden="true" />{:else}<Lock size="1em" aria-hidden="true" />{/if}{look.text}
			</span>
			{#if look.holder}<span class="holder">{look.holder}</span>{/if}
		{/if}
		<LockRelease {editor} end={lockEnd(site, lock, all)} />
		{#if look?.detail}<details><summary>原因</summary><p>{look.detail}</p></details>{/if}
	</div>
{/snippet}

{#snippet switchOf(branch: string, row: BranchTarget, { key, action, label }: (typeof SWITCHES)[number])}
	{@const sent = editor.switching[`${branch} ${key}`]}
	{#if action === 'push' && row.push_always_asks}
		<span class="fixed"><Lock size="1em" aria-hidden="true" />一律要問</span>
	{:else if action === 'deploy' && !row.site}
		<span class="fixed" aria-label="無部署站點">—</span>
	{:else}
		<PreauthAllow
			label={`${branch} ${label}`}
			choices={['allow', 'ask']}
			words={{ allow: '自動' }}
			value={(sent ?? row[key]) ? 'allow' : 'ask'}
			busy={sent !== undefined}
			onpick={(choice) => editor.setSwitch(branch, key, choice === 'allow')}
		/>
	{/if}
	{@const standing = row.always.filter((entry) => entry.action === action)}
	{#if standing.length}
		<!-- One button for all of them: they are ended together. -->
		<div class="always" data-always={`${branch}/${action}`}>
			<div>
				{#each standing as entry (entry.id)}
					<details>
						<summary>{entry.in_effect ? '自動同意生效中' : '自動同意目前未生效'}（來自 {entry.source}）</summary>
						<p>自動放過：{entry.kinds.map((kind) => ALWAYS_KINDS[kind] ?? kind).join('、')}{#if entry.site}（{entry.site}）{/if}</p>
					</details>
				{/each}
			</div>
			<button aria-label={`${standing.length > 1 ? '全部關閉' : '關閉'}自動同意：${branch} ${label}`} disabled={`${branch} ${action}` in editor.closing} onclick={() => editor.closeBranchAlways(branch, action)}>{standing.length > 1 ? '全部關閉' : '關閉'}</button>
		</div>
	{/if}
{/snippet}

{#if locks}
	<div class="file" class:bad={locks.file_corrupt} data-lock-file>
		{#if locks.file_corrupt}
			<p role="alert"><FileWarning size="1.1em" aria-hidden="true" />{locks.file_sha256 ? '鎖檔已損毀，共用站點暫停部署。' : '無法讀取鎖檔，共用站點暫停部署。請主控檢查檔案權限。'}</p>
		{/if}
		<LockRelease {editor} end={resetEnd(locks)} />
	</div>
{/if}

<table>
	<thead><tr><th>分支與站點</th>{#each SWITCHES as { key, label } (key)}<th>{label}</th>{/each}</tr></thead>
	{#each branches as [branch, row] (branch)}
		{@const site = row.site === null ? undefined : sites[row.site]}
		{@const lock = row.site === null ? undefined : locks?.sites[row.site]}
		<tbody data-branch={branch}>
			<tr>
				<th scope="row">
					<span class="name">{branch}</span>
					{#if site}
						{#if /^https?:\/\//.test(site.url)}<a href={site.url} target="_blank" rel="noreferrer">{site.url.replace(/^https?:\/\//, '')}</a>{:else}<span class="url">{site.url}</span>{/if}
					{:else}
						<span class="url">無部署站點（里程碑）</span>
					{/if}
					<span class="tags">
						{#if site?.production}<span class="tag prod">正式站</span>{/if}
						{#if row.require_full_suite !== null}<span class="tag">{row.require_full_suite ? '整套測試' : '受影響測試'}</span>{/if}
						{#if row.hours}<span class="tag" title={row.timezone}>{row.hours} 以外會問你</span>{/if}
					</span>
				</th>
				{#each SWITCHES as item (item.key)}
					<td data-label={item.label}>{@render switchOf(branch, row, item)}</td>
				{/each}
			</tr>
			{#if row.site !== null && locks && lock}
				<tr class="sub"><td colspan="4">{@render lockRow(row.site, lock, locks)}</td></tr>
			{/if}
		</tbody>
	{/each}
</table>

<style>
	table {
		width: 100%;
		border-collapse: collapse;
		line-height: 1.6;
	}
	th {
		text-align: left;
		font-weight: 700;
	}
	thead th {
		padding: 0.25rem 0.5rem;
		border-bottom: 1px solid var(--line);
		color: var(--muted);
		white-space: nowrap;
	}
	tbody + tbody tr:first-child > * {
		border-top: 1px solid var(--line);
	}
	tbody th,
	td {
		padding: 0.5rem;
		vertical-align: top;
	}
	th[scope='row'] {
		width: 40%;
	}
	.name,
	a,
	.url {
		display: block;
		overflow-wrap: anywhere;
	}
	a,
	.url {
		font-weight: 400;
	}
	a {
		min-height: 44px;
		align-content: center;
		color: var(--accent);
	}
	.url {
		color: var(--muted);
	}
	.tags {
		display: flex;
		flex-wrap: wrap;
		gap: 0.3rem;
	}
	.tag {
		padding: 0 0.6rem;
		border: 1px solid var(--line);
		border-radius: var(--radius-pill);
		font-weight: 400;
		white-space: nowrap;
	}
	.prod {
		border-color: var(--warn);
		color: var(--warn);
		font-weight: 700;
	}
	.sub td {
		padding-top: 0;
	}
	button {
		min-height: 44px;
		font-size: max(1rem, var(--min-font, 0px));
	}
	.fixed {
		display: inline-flex;
		align-items: center;
		gap: 0.35em;
		min-height: 44px;
		color: var(--muted);
		white-space: nowrap;
	}
	.always {
		display: flex;
		flex-wrap: wrap;
		gap: 0.3rem 0.5rem;
		align-items: flex-start;
	}
	details {
		min-width: 0;
		overflow-wrap: anywhere;
	}
	summary {
		min-height: 44px;
		align-content: center;
		color: var(--warn);
		cursor: pointer;
	}
	details p {
		margin: 0;
	}
	.lock,
	.file {
		display: flex;
		flex-wrap: wrap;
		gap: 0.4rem 0.75rem;
		align-items: center;
	}
	.lock:not(:has(*)),
	.file:not(:has(*)) {
		display: none;
	}
	.file.bad {
		padding: 0.6rem 0.75rem;
		border: 1px solid var(--danger);
		border-radius: var(--radius);
	}
	.file p {
		margin: 0;
		line-height: 1.6;
	}
	.file p :global(svg) {
		margin-right: 0.35em;
		vertical-align: -0.15em;
		color: var(--danger);
	}
	.badge {
		display: inline-flex;
		align-items: center;
		gap: 0.35em;
		padding: 0.1rem 0.7rem;
		border: 1px solid var(--warn);
		border-radius: var(--radius-pill);
		color: var(--warn);
		font-weight: 700;
		white-space: nowrap;
	}
	.badge.bad {
		border-color: var(--danger);
		color: var(--danger);
	}
	.holder {
		overflow-wrap: anywhere;
	}

	/* Narrow, each branch is a block with one line per switch. */
	@container (max-width: 700px) {
		table,
		tbody,
		tr,
		td,
		tbody th {
			display: block;
		}
		thead {
			display: none;
		}
		tbody th,
		td {
			width: auto;
			padding: 0.2rem 0;
		}
		th[scope='row'] {
			width: auto;
		}
		tbody + tbody {
			margin-top: 0.75rem;
			padding-top: 0.75rem;
			border-top: 1px solid var(--line);
		}
		tbody + tbody tr:first-child > * {
			border-top: 0;
		}
		td[data-label] {
			display: flex;
			flex-wrap: wrap;
			gap: 0 0.75rem;
			align-items: center;
		}
		td[data-label]::before {
			content: attr(data-label);
			flex: none;
			width: 5rem;
			color: var(--muted);
		}
		.always {
			flex-basis: 100%;
			justify-content: space-between;
			flex-wrap: nowrap;
		}
		.always button {
			flex: none;
		}
	}
</style>
