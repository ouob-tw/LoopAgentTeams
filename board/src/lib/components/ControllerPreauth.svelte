<script lang="ts">
	import PreviewLock from './PreviewLock.svelte';
	// A controller's pre-authorization tab, in two parts: what its project's branches do without asking
	// (the branch table, or the old settings to look at while the project has none), and the rest: for
	// each action the project's setting and what it comes to once merged with the global file, which is
	// edited in the settings dialog. A result the global file decides opens the dialog there. Each
	// change is saved as it is made.
	import { untrack } from 'svelte';
	import { PreauthEditor, globalFile } from '#lib/board/preauth-editor.svelte.ts';
	import { ALLOW_CHOICES, ALWAYS_KINDS, BRANCH_ACTIONS, OTHER_ACTIONS, outcomeOf, standingOf, valueOf, type PreauthAction, type PreauthOrigin } from '#lib/board/preauth.ts';
	import { openSettings } from '#lib/board/settings-link.ts';
	import { FROM_LABEL, MODE_LABEL, type UnattendedView } from '#lib/board/unattended.ts';
	import PreauthAllow from './PreauthAllow.svelte';
	import PreauthBranches from './PreauthBranches.svelte';
	import TestDenied from './TestDenied.svelte';
	import { testDevice } from '#lib/board/test-device.svelte.ts';
	import PreauthNotices from './PreauthNotices.svelte';
	import SpendLimits from './SpendLimits.svelte';

	let { controller, unattended }: { controller: string; unattended: UnattendedView } = $props();

	// One editor for one controller: the tab is mounted anew for another.
	const editor = new PreauthEditor(untrack(() => controller));
	export const opened = () => editor.opened();

	const settings = $derived(editor.settings);
	const broken = $derived(!!settings?.problems.length);
	const form = $derived(editor.form);
	/** The project file can be edited, unless there is none or it has errors. */
	const editable = $derived(!!form && !editor.layer?.problems.length);

	$effect(() => {
		if (globalFile.saves) untrack(() => void editor.opened());
	});

	/** What is in effect for one action; nothing when a file has errors, as then none of it counts. */
	const inEffect = (name: string): Record<string, PreauthOrigin> => settings?.effective.actions[name] ?? {};
	/** The project's own choice in words, where it is not to be changed here. */
	const chosen = (name: string) => ALLOW_CHOICES.find(({ value }) => value === (form?.actions[name].allow ?? 'inherit'))!.label;
</script>

{#snippet result(text: string, note: string, fromGlobal: boolean, anchor: string, tone = '')}
	{#if fromGlobal}
		<button class="to-global" aria-label={`${text}，${note}，到設定修改`} onclick={() => openSettings(anchor)}>
			{#if text}<b class={tone}>{text}</b>{' '}{/if}<small>{note}</small>
		</button>
	{:else}
		{#if text}<b class={tone}>{text}</b>{' '}{/if}<small>{note}</small>
	{/if}
{/snippet}

{#snippet valueRow(label: string, name: string, origin: PreauthOrigin | undefined)}
	{@const value = valueOf(origin)}
	<tr class="sub">
		<td class="action">{label}</td>
		<td data-label="專案"></td>
		<td class="result" data-label="結果">{#if !broken}{@render result(value.text, value.note, value.fromGlobal, name)}{/if}</td>
	</tr>
{/snippet}

{#snippet actionRows(action: PreauthAction, fixed: boolean)}
	{@const values = inEffect(action.name)}
	{@const outcome = outcomeOf(action.name, values, broken)}
	<tr class="main" data-action={action.name}>
		<td class="action">{action.label}</td>
		<td data-label="專案">
			{#if form && fixed}<span>{chosen(action.name)}</span>
			{:else if form}<PreauthAllow label={action.label} value={form.actions[action.name].allow} onpick={(choice) => editor.setAllow(action.name, choice)} />{/if}
		</td>
		<td class="result" data-label="結果">{@render result(outcome.text, outcome.note, outcome.fromGlobal, action.name, outcome.asks ? 'asks' : 'goes')}</td>
	</tr>
	{#if action.branches}{@render valueRow('分支', action.name, values.branches)}{/if}
	{#if action.target}{@render valueRow('測試環境', action.name, values.target)}{/if}
	{#each broken ? [] : standingOf(action.name, values) as entry (entry.place)}
		<tr class="sub always">
			<td class="action">自動同意</td>
			<td data-label="專案">
				<div class="entry">
					<span><b>{entry.place || action.label}</b> <small>來自 {entry.source}</small></span>
					<button aria-label={`關閉自動同意：${action.label} ${entry.place}`.trim()} disabled={form?.actions[action.name].close.includes(entry.place)} onclick={() => editor.closeAlways(action.name, entry.place)}>關閉</button>
				</div>
			</td>
			<td class="result" data-label="結果">
				{@render result(entry.inEffect ? '不問直接做' : '會問你', entry.inEffect ? `自動放過：${entry.kinds.map((kind) => ALWAYS_KINDS[kind] ?? kind).join('、')}` : '目前未生效', false, action.name, entry.inEffect ? 'goes' : 'asks')}
			</td>
		</tr>
	{/each}
	<!-- A time window is not edited here, but the result depends on it. -->
	{#if values.hours}{@render valueRow('時段', action.name, values.hours)}{/if}
	{#if values.timezone}{@render valueRow('時區', action.name, values.timezone)}{/if}
{/snippet}

{#snippet actionTable(actions: PreauthAction[], fixed: boolean)}
	<table>
		<thead><tr><th>動作</th><th>專案</th><th>結果</th></tr></thead>
		<tbody>{#each actions as action (action.name)}{@render actionRows(action, fixed)}{/each}</tbody>
	</table>
{/snippet}

<section class="project" aria-label="預先授權（專案）">
	<p class="note">「自動」與「不問直接做」仍要符合固定條件（測試通過等），不符合時還是會問你。</p>

	<PreauthNotices {editor} />

	{#if settings && !editor.layer}
		<p class="note">讀不到這個主控的專案資料夾，沒有專案設定。</p>
	{/if}

	<TestDenied />
	{#if settings && (editable || !editor.layer)}
		<PreviewLock>
			<div class="parts" inert={testDevice.view !== null}>
				{#if settings.schema_mode === 'branch_targets'}
					<section class="part" aria-label="分支部署與自動化表">
						<h3>分支部署與自動化表</h3>
						<PreauthBranches {editor} />
					</section>
				{:else}
					<section class="part" aria-label="分支動作（舊版設定）">
						<h3>分支動作（舊版設定）</h3>
						<p class="note" data-legacy>這個專案尚未改用分支部署表，這裡僅供檢視；要切換請主控處理。</p>
						{@render actionTable(BRANCH_ACTIONS, true)}
					</section>
				{/if}
				<section class="part rest" aria-label="其他預先授權">
					<div class="head">
						<h3>其他預先授權</h3>
						<button class="link" onclick={() => openSettings()}>全域設定請到「設定」</button>
					</div>
					{@render actionTable(OTHER_ACTIONS, false)}
					{#if editable}<SpendLimits {editor} />{/if}
				</section>
			</div>
		</PreviewLock>
	{/if}

	<section class="unattended" aria-label="無人模式">
		<h4>無人模式</h4>
		{#if unattended.state === 'active' || unattended.state === 'none'}
			<p><b>{MODE_LABEL[unattended.mode]}</b> <small>來自{FROM_LABEL[unattended.layer]}</small></p>
		{/if}
		<button onclick={() => openSettings('unattended')}>無人模式設定</button>
	</section>

	<section class="advisor" aria-label="參謀範圍">
		<h4><button class="to-global" onclick={() => openSettings('advisor')}>參謀範圍（全域）</button></h4>
		{#if settings?.project_advisor}<p class="note warn">專案檔的 [advisor] 不生效</p>{/if}
		{#if settings && !broken}
			{#each [{ title: '參謀可自行定案', origin: settings.effective.advisor.may_settle }, { title: '參謀仍要問', origin: settings.effective.advisor.must_ask }] as { title, origin } (title)}
				<div>
					<h5>{title}</h5>
					{#if Array.isArray(origin?.value) && origin.value.length}
						<ul>
							{#each origin.value as item}<li>{item}</li>{/each}
						</ul>
					{:else}
						<p class="note">未設定</p>
					{/if}
				</div>
			{/each}
		{/if}
	</section>
</section>

<style>
	.project,
	.parts,
	.part {
		display: flex;
		flex-direction: column;
		gap: 0.6rem;
		min-width: 0;
	}
	.project {
		container-type: inline-size;
		font-size: max(1rem, var(--min-font, 0px));
		line-height: 1.6;
	}
	.parts {
		gap: 1.5rem;
	}
	.rest {
		padding-top: 1rem;
		border-top: 2px solid var(--line);
	}
	.head {
		display: flex;
		flex-wrap: wrap;
		gap: 0.4rem;
		align-items: center;
		justify-content: space-between;
	}
	h3 {
		margin: 0;
		font-size: max(1.15rem, var(--min-font, 0px));
	}
	h4,
	h5 {
		margin: 0;
		font-size: inherit;
	}
	h5 {
		color: var(--muted);
	}
	button {
		min-height: 44px;
		font-size: inherit;
	}
	.note {
		margin: 0;
		color: var(--muted);
	}
	.warn {
		color: var(--warn);
	}
	.link {
		padding: 0;
		background: none;
		border: 0;
		color: var(--accent);
	}
	.link:hover {
		text-decoration: underline;
	}
	table {
		width: 100%;
		border-collapse: collapse;
	}
	th {
		padding: 0.25rem 0.5rem;
		border-bottom: 1px solid var(--line);
		text-align: left;
		color: var(--muted);
	}
	td {
		padding: 0.35rem 0.5rem;
		vertical-align: top;
	}
	.main td {
		padding-top: 0.5rem;
		border-top: 1px solid var(--line);
	}
	tbody .main:first-child td {
		border-top: 0;
	}
	.sub td {
		padding-top: 0.1rem;
	}
	.action {
		font-weight: 700;
		white-space: nowrap;
	}
	.sub .action {
		padding-left: 1rem;
		font-weight: 400;
		color: var(--muted);
	}
	.result {
		min-width: 7.5rem;
		overflow-wrap: anywhere;
	}
	.result b {
		display: block;
		font-weight: 400;
	}
	.result b.goes,
	.result b.asks {
		font-weight: 700;
	}
	.result b.goes {
		color: var(--ok);
	}
	.result b.asks {
		color: var(--warn);
	}
	small {
		font-size: inherit;
		color: var(--muted);
	}
	.result small {
		display: block;
	}
	.entry {
		display: flex;
		gap: 0.5rem;
		align-items: center;
		justify-content: space-between;
	}
	.entry span {
		min-width: 0;
		overflow-wrap: anywhere;
	}
	.entry b {
		font-weight: 400;
	}
	.entry small {
		white-space: nowrap;
	}
	.entry button {
		flex: none;
	}
	.to-global {
		padding: 0;
		background: none;
		border: 0;
		font-weight: inherit;
		text-align: left;
		text-decoration: underline dotted var(--accent);
		text-underline-offset: 3px;
	}
	.to-global:hover {
		color: var(--accent);
	}
	.unattended {
		display: flex;
		flex-wrap: wrap;
		gap: 0.4rem 1rem;
		align-items: center;
		padding-top: 0.75rem;
		border-top: 1px solid var(--line);
	}
	.unattended p {
		margin: 0;
	}
	.unattended button {
		margin-left: auto;
	}
	.advisor {
		display: flex;
		flex-direction: column;
		gap: 0.6rem;
		padding-top: 0.75rem;
		border-top: 1px solid var(--line);
	}
	ul {
		margin: 0;
		padding-left: 1.1rem;
		overflow-wrap: anywhere;
	}

	/* At a phone's width each action is a block of labelled lines. */
	@container (max-width: 520px) {
		table,
		tbody,
		tr,
		td {
			display: block;
		}
		thead {
			display: none;
		}
		.main {
			margin-top: 0.6rem;
			padding-top: 0.6rem;
			border-top: 1px solid var(--line);
		}
		tbody .main:first-child {
			margin-top: 0;
			padding-top: 0;
			border-top: 0;
		}
		.main td,
		.sub td,
		td {
			padding: 0.15rem 0;
			border: 0;
		}
		.sub {
			margin-top: 0.3rem;
			padding-left: 0.75rem;
		}
		.sub .action {
			padding-left: 0;
		}
		td[data-label] {
			display: flex;
			gap: 0.5rem;
			align-items: baseline;
		}
		td[data-label]:empty {
			display: none;
		}
		td[data-label]::before {
			content: attr(data-label);
			flex: none;
			width: 2.4rem;
			color: var(--muted);
		}
		td[data-label] > :global(*) {
			flex: 1;
			min-width: 0;
		}
		.result b,
		.result small {
			display: inline;
			margin-right: 0.4rem;
		}
	}
</style>
