<script lang="ts">
	// The limits on new charges two advisors may approve (#1047), in one pre-authorization file, with
	// what this month has used. Each change is saved as it is made. The tool itself has no default:
	// an unset global limit offers the amounts the user agreed to, and only a press writes them.
	import type { PreauthEditor } from '#lib/board/preauth-editor.svelte.ts';
	import { SPEND_FIELDS, SPEND_SUGGESTED, usd } from '#lib/board/preauth.ts';

	let { editor }: { editor: PreauthEditor } = $props();

	const project = $derived(editor.scope === 'project');
	const spend = $derived(editor.settings?.spend);
	const unset = $derived(!project && SPEND_FIELDS.some(({ key }) => editor.layer?.spend?.[key] === undefined));

	function saveOnEnter(event: KeyboardEvent) {
		if (event.key !== 'Enter' || event.isComposing) return;
		event.preventDefault();
		void editor.save();
	}
	function suggest() {
		if (!editor.form) return;
		for (const { key } of SPEND_FIELDS) editor.form.spend[key] ||= String(SPEND_SUGGESTED[key]);
		void editor.save();
	}
</script>

{#if editor.form}
	<div class="spend" data-anchor="spend">
		<div class="head">
			<h4>花費上限（US$）</h4>
			{#if spend}<p data-used>本月已用 <b>{spend.used_usd === null ? '無法讀取' : usd(spend.used_usd)}</b></p>{/if}
		</div>
		{#if spend?.unknown?.length}
			<details>
				<summary>另有 {spend.unknown.length} 筆金額不明</summary>
				<ul>
					{#each spend.unknown as title}<li>{title}</li>{/each}
				</ul>
			</details>
		{/if}
		<div class="fields">
			{#each SPEND_FIELDS as { key, label } (key)}
				<label>
					<span>{label}</span>
					<input
						inputmode="decimal"
						data-reload-safe
						aria-label={`${label}花費上限（美元）`}
						placeholder={project ? '沿用全域' : '未設定'}
						bind:value={editor.form.spend[key]}
						onblur={() => editor.save()}
						onkeydown={saveOnEnter}
					/>
				</label>
			{/each}
		</div>
		{#if project}
			<p class="note">只能比全域低。</p>
		{:else if unset}
			<p class="warn">未設定時，新費用都會問你。</p>
			<button onclick={suggest}>使用建議值 {usd(SPEND_SUGGESTED.per_case_usd)}／{usd(SPEND_SUGGESTED.per_month_usd)}</button>
		{/if}
	</div>
{/if}

<style>
	details {
		width: 100%;
		overflow-wrap: anywhere;
		font-size: max(1rem, var(--min-font, 0px));
	}
	summary {
		min-height: 44px;
		align-content: center;
		cursor: pointer;
	}
	.spend {
		display: flex;
		flex-direction: column;
		align-items: flex-start;
		gap: 0.4rem;
	}
	.head {
		display: flex;
		flex-wrap: wrap;
		gap: 0.2rem 1rem;
		align-items: baseline;
		justify-content: space-between;
		width: 100%;
	}
	h4,
	p,
	label {
		margin: 0;
		font-size: max(1rem, var(--min-font, 0px));
	}
	h4,
	.note {
		color: var(--muted);
	}
	.warn {
		color: var(--warn);
	}
	.fields {
		display: flex;
		gap: 0.75rem;
		width: 100%;
	}
	label {
		display: flex;
		flex: 1;
		flex-direction: column;
		gap: 0.2rem;
		min-width: 0;
	}
	input,
	button {
		min-height: 44px;
		font-size: max(1rem, var(--min-font, 0px));
	}
	input {
		width: 100%;
		padding: 0.3rem 0.5rem;
	}
</style>
