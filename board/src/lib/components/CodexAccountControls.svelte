<script lang="ts">
	// A Codex account's settings in CPA on its 額度 card (ouob-tw/LoopAgentTeams-work#926): its weight
	// in CPA's weighted round robin, typed and saved with 儲存 (or Enter), and a switch for whether
	// CPA uses it. A weight that is not an integer 1–1000000 is held back with why. Turning off the
	// only account in use asks once more. Each change is read back from CPA by the server: once it
	// is saved, the new value stands until the next reading has it; when it fails, why is shown and
	// the controls show CPA's own state again. An account whose state is not known (CPA refused the
	// key and the tab shows kept data) shows the switch neither on nor off.
	import { changeText, weightProblem, type AccountChange, type AccountChangeResult, type QuotaAccount } from '#lib/board/quota.ts';

	let { account, live, othersOn, now }: { account: QuotaAccount; live: boolean; othersOn: boolean; now: number } = $props();

	const key = $derived(account.resetKey!);
	const cpaWeight = $derived(account.weight ?? null);
	/** null: the state is not known, so neither on nor off is shown. */
	const cpaOn = $derived(account.state?.kind === 'disabled' ? false : !account.state || account.state.kind === 'unknown' ? null : true);

	/** What CPA read back after a saved change, shown until a reading agrees (or a newer one disagrees for good). */
	let saved = $state<{ weight?: number | null; enabled?: boolean | null; until: number } | null>(null);
	const SAVED_MS = 30_000;
	$effect(() => {
		if (!saved) return;
		const agrees = (saved.weight === undefined || saved.weight === cpaWeight) && (saved.enabled === undefined || saved.enabled === cpaOn);
		if (agrees || now > saved.until) saved = null;
	});
	const weight = $derived(saved?.weight !== undefined ? saved.weight : cpaWeight);
	const on = $derived(saved?.enabled !== undefined ? saved.enabled : cpaOn);

	/** The weight as typed; null while it is CPA's. */
	let draft = $state<string | null>(null);
	const shownWeight = $derived(draft ?? (weight === null ? '' : String(weight)));
	const problem = $derived(draft === null ? null : weightProblem(draft));
	const dirty = $derived(draft !== null && draft.trim() !== (weight === null ? '' : String(weight)));

	let sending = $state<'weight' | 'enabled' | null>(null);
	let confirming = $state(false);
	/** The last change's answer, with which of the two it was about. */
	let result = $state<{ field: 'weight' | 'enabled'; answer: AccountChangeResult } | null>(null);

	async function send(change: AccountChange) {
		if (sending) return;
		sending = 'weight' in change ? 'weight' : 'enabled';
		// The last answer keeps its line until this one comes (the card does not shrink and grow), but
		// that line says the change is on its way instead.
		let answer: AccountChangeResult;
		try {
			const response = await fetch('/api/quota/account', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ resetKey: key, ...change })
			});
			const body = response.ok ? ((await response.json()) as AccountChangeResult) : null;
			answer = body && typeof body.code === 'string' ? body : { code: 'failed', reason: '看板沒有回應' };
		} catch {
			answer = { code: 'failed', reason: '看板連不上' };
		} finally {
			sending = null;
		}
		if (answer.code === 'last') {
			result = null;
			confirming = true;
			return;
		}
		result = { field: 'weight' in change ? 'weight' : 'enabled', answer };
		// Saved or not, the typed weight gives way: to what CPA read back, or to CPA's own state.
		if ('weight' in change) draft = null;
		if (answer.code === 'ok') saved = { ...('weight' in change ? { weight: answer.weight } : { enabled: answer.enabled }), until: Date.now() + SAVED_MS };
	}

	function save() {
		if (draft === null || problem || !dirty) return;
		void send({ weight: Number(draft.trim()) });
	}

	function toggle() {
		if (on === null) return;
		if (on && !othersOn) {
			result = null;
			confirming = true;
			return;
		}
		void send({ enabled: !on });
	}

	/** The switch's answer says what it did, so it is never read as the weight being saved. */
	const resultText = ({ field, answer }: { field: 'weight' | 'enabled'; answer: AccountChangeResult }) =>
		field === 'enabled' && answer.code === 'ok' ? (answer.enabled ? '已啟用' : '已停用') : changeText(answer);
	const tone = (answer: AccountChangeResult) => (answer.code === 'ok' ? 'ok' : answer.code === 'busy' || answer.code === 'gone' || answer.code === 'unsure' ? 'warn' : 'danger');
	const MARK = { ok: '✓', warn: '!', danger: '✕' } as const;
</script>

<div class="settings" data-account-settings={account.email}>
	<div class="controls">
		<span class="weight">
			<label for="weight-{key}">權重</label>
			<input
				id="weight-{key}"
				type="text"
				inputmode="numeric"
				autocomplete="off"
				value={shownWeight}
				placeholder="?"
				disabled={!live || sending === 'weight'}
				aria-invalid={problem ? 'true' : undefined}
				aria-describedby={problem ? `weight-problem-${key}` : undefined}
				oninput={(event) => {
					draft = event.currentTarget.value;
					// A weight being typed is not the one saved: its old answer goes.
					if (result?.field === 'weight') result = null;
				}}
				onkeydown={(event) => {
					if (event.key === 'Enter') save();
					else if (event.key === 'Escape') draft = null;
				}}
			/>
			{#if dirty || sending === 'weight'}
				<!-- While it is sent a spinner takes the label's place in the same width (a longer label would push the switch to a new row on a phone); its name stays 儲存 through aria-label. -->
				<button type="button" class="save" aria-label="儲存" aria-busy={sending === 'weight'} disabled={!live || !!problem || !!sending} onclick={save}>
					<span class="stack"><span class:gone={sending === 'weight'}>儲存</span>{#if sending === 'weight'}<span class="spinner" aria-hidden="true"></span>{/if}</span>
				</button>
			{/if}
		</span>
		{#if on === null}
			<!-- Not known: shown as a word, not a switch a screen reader would call off. -->
			<span class="switch unknown">
				<span class="track" aria-hidden="true"><span class="knob"></span></span>
				<span class="word">狀態不明</span>
			</span>
		{:else}
			<button
				type="button"
				class="switch"
				class:on
				role="switch"
				aria-checked={on}
				aria-label="CPA 使用這個帳號"
				aria-busy={sending === 'enabled'}
				disabled={!live || !!sending || confirming}
				onclick={toggle}
			>
				<span class="track" aria-hidden="true"><span class="knob" class:spinner={sending === 'enabled'}></span></span>
				<span class="word">{on ? '啟用' : '停用'}</span>
			</button>
		{/if}
	</div>
	{#if problem}
		<p class="problem" id="weight-problem-{key}">⚠ {problem}</p>
	{/if}
	{#if confirming}
		<div class="confirm" role="group" aria-label="確認停用">
			<p class="warning">這是唯一啟用中的帳號，停用後所有 Codex Agent 都沒有帳號可用。</p>
			<div class="actions">
				<button
					type="button"
					class="danger"
					disabled={!!sending}
					onclick={() => {
						confirming = false;
						void send({ enabled: false, confirmLast: true });
					}}>確定停用</button
				>
				<button type="button" onclick={() => (confirming = false)}>取消</button>
			</div>
		</div>
	{/if}
	<span class="sr-only" role="status">{sending === 'weight' ? '儲存中' : sending === 'enabled' ? '切換中' : ''}</span>
	{#if result && sending}
		<p class="result pending" aria-hidden="true">{sending === 'weight' ? '儲存中…' : '切換中…'}</p>
	{:else if result}
		{@const level = tone(result.answer)}
		<p class="result {level}" role="status"><span aria-hidden="true">{MARK[level]}</span> {resultText(result)}</p>
	{/if}
</div>

<style>
	.settings {
		display: flex;
		flex-direction: column;
		gap: 0.35rem;
		min-width: 0;
		padding-top: 0.35rem;
		border-top: 1px solid var(--line);
	}
	/* The weight on the left, the switch on the right; on a narrow card the switch moves below. */
	.controls {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		justify-content: space-between;
		gap: 0.35rem 0.5rem;
	}
	.weight {
		display: flex;
		align-items: center;
		gap: 0.5rem;
	}
	label,
	.word,
	.problem,
	.warning,
	.result,
	input,
	button {
		font-size: max(1rem, var(--min-font, 0px));
	}
	label {
		color: var(--muted);
		white-space: nowrap;
	}
	input {
		box-sizing: border-box;
		/* 1000000 in full: seven digits, the padding and the borders. */
		width: calc(7.25ch + 1rem + 2px);
		min-height: 44px;
		padding: 0 0.5rem;
		border: 1px solid var(--line);
		border-radius: var(--radius);
		background: var(--bg);
		color: inherit;
		font-variant-numeric: tabular-nums;
		text-align: right;
	}
	input[aria-invalid='true'] {
		border-color: var(--warn);
	}
	button {
		min-height: 44px;
		min-width: 44px;
		border-radius: var(--radius);
	}
	.save {
		flex: none;
		padding: 0 0.6rem;
	}
	.switch {
		display: inline-flex;
		align-items: center;
		gap: 0.5rem;
		padding: 0 0 0 0.25rem;
		border: none;
		background: none;
		color: var(--muted);
		cursor: pointer;
	}
	.switch.on {
		color: var(--ok);
	}
	/* No frame or strike-through while it waits: the switch keeps its look, only faded. */
	/* Waiting for CPA is not unavailable: full strength with a spinner, no strike-through. */
	.settings button[aria-busy='true'] {
		text-decoration: none;
		opacity: 1;
		cursor: progress;
	}
	/* The label and the spinner on one spot: the button keeps the label's width. */
	.stack {
		display: inline-grid;
		place-items: center;
	}
	.stack > * {
		grid-area: 1 / 1;
	}
	.gone {
		visibility: hidden;
	}
	.spinner {
		box-sizing: border-box;
		width: 1.1rem;
		height: 1.1rem;
		border: 2px solid currentColor;
		border-right-color: transparent;
		border-radius: 50%;
		animation: spin 0.8s linear infinite;
	}
	.knob.spinner {
		border-color: var(--surface);
		border-right-color: transparent;
		background: none;
	}
	@keyframes spin {
		to {
			transform: rotate(360deg);
		}
	}
	/* Without motion the open ring stays, still unlike the plain knob or label. */
	@media (prefers-reduced-motion: reduce) {
		.spinner {
			animation: none;
		}
	}
	.switch.on .knob.spinner {
		animation-name: spin-on;
	}
	@keyframes spin-on {
		from {
			transform: translateX(1.1rem) rotate(0deg);
		}
		to {
			transform: translateX(1.1rem) rotate(360deg);
		}
	}
	.sr-only {
		position: absolute;
		width: 1px;
		height: 1px;
		overflow: hidden;
		clip-path: inset(50%);
		white-space: nowrap;
	}
	.result.pending {
		color: var(--muted);
	}
	.switch.unknown {
		min-height: 44px;
		opacity: var(--disabled-opacity);
	}
	.settings .switch:disabled {
		border: none;
		text-decoration: none;
		cursor: default;
		opacity: var(--disabled-opacity);
	}
	.settings .switch[aria-busy='true'] {
		opacity: 1;
	}
	.track {
		position: relative;
		flex: none;
		width: 2.6rem;
		height: 1.5rem;
		border-radius: var(--radius-pill);
		background: var(--muted);
		transition: background 0.15s;
	}
	.switch.on .track {
		background: var(--ok);
	}
	.knob {
		position: absolute;
		top: 0.2rem;
		left: 0.2rem;
		width: 1.1rem;
		height: 1.1rem;
		border-radius: 50%;
		background: var(--surface);
		transition: transform 0.15s;
	}
	.switch.on .knob {
		transform: translateX(1.1rem);
	}
	.word {
		white-space: nowrap;
	}
	.problem,
	.warning,
	.result {
		margin: 0;
		overflow-wrap: anywhere;
	}
	.problem,
	.warning {
		color: var(--warn);
	}
	.confirm {
		display: flex;
		flex-direction: column;
		gap: 0.4rem;
		padding: 0.5rem 0.6rem;
		border: 1px solid var(--warn);
		border-radius: var(--radius);
	}
	.actions {
		display: flex;
		flex-wrap: wrap;
		gap: 0.5rem;
	}
	.danger {
		color: var(--danger);
	}
	.result.ok {
		color: var(--ok);
	}
	.result.warn {
		color: var(--warn);
	}
	.result.danger {
		color: var(--danger);
	}
</style>
