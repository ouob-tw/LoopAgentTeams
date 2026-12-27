<script lang="ts">
	// A closed agent's 接回, under its information card where a running agent's 關閉 sits: a plain
	// agent is resumed in a new Herdr tab; a controller's opens the wake's model and effort first and
	// is woken like one. It goes without a message: one typed in the command line brings the agent back
	// with it. A stuck earlier resume may be given up here. How it goes shows over the button until the
	// agent is back in Herdr and its page becomes the agent's.
	import { testDevice } from '#lib/board/test-device.svelte.ts';
	import TestDenied from './TestDenied.svelte';
	import { lastSegment } from '#lib/board/agents.ts';
	import { agentControl } from '#lib/board/agent-control.svelte.ts';
	import { closedResumeText, type ClosedAgent } from '#lib/board/closed-agents.ts';
	import { messaging } from '#lib/board/messaging.svelte.ts';
	import { request } from '#lib/board/api.ts';
	import type { LaunchList } from '#lib/board/launch.ts';
	import { modelShort, type ClientOptions, wakeChoice } from '#lib/board/models.ts';
	import { switching } from '#lib/board/switching.svelte.ts';
	import { toasts } from '#lib/board/toasts.svelte.ts';
	import type { Controller } from '#lib/board/types.ts';
	import { ABANDON_CONFIRM_TEXT } from '#lib/board/wake.ts';
	import EventWaitNote from './EventWaitNote.svelte';
	import ModelPicker from './ModelPicker.svelte';

	let {
		agent,
		controllers
	}: {
		agent: ClosedAgent;
		/** The controllers on and off the roster, for a closed controller's wake options. */
		controllers: Controller[];
	} = $props();

	// By session ID, so what one closed agent's page holds is never another's opened meanwhile.
	/** Agents whose 接回 has been asked for and not answered yet. */
	let asking = $state<Record<string, true>>({});
	/** Controllers whose wake options are open. */
	let waking = $state<Record<string, true>>({});
	// A controller's wake options. '' keeps the current model or effort.
	let model = $state<Record<string, string>>({});
	let effort = $state<Record<string, string>>({});
	/** The resume attempt that stopped the last wake and may be given up. */
	let abandonable = $state<Record<string, string>>({});

	const id = $derived(agent.id);
	const resume = $derived(agentControl.resumeOf(agent));
	const busy = $derived(asking[id] || resume?.state === 'resuming');
	const controller = $derived(controllers.find((candidate) => candidate.id === id));
	const agy = $derived(agent.client === 'agy');
	const agyPlain = $derived(!agent.controller && agy);
	const chosen = $derived(agy
		? { model: agentControl.closedAgyChoices[id]?.model ?? '', effort: agentControl.closedAgyChoices[id]?.effort ?? '' }
		: { model: model[id] ?? '', effort: effort[id] ?? '' });
	const chooses = $derived(agent.controller || agyPlain);
	let agyOptions = $state<ClientOptions | null>(null);
	let optionsFailed = $state(false);

	async function readAgyOptions() {
		optionsFailed = false;
		const result = await request<LaunchList>('/api/launches', { signal: AbortSignal.timeout(20_000) });
		if (result.ok) agyOptions = result.value.modelOptions.agy;
		else optionsFailed = true;
	}

	async function bringBack(agent: ClosedAgent) {
		const id = agent.id;
		const wake = agent.controller && !agy ? wakeChoice(switching.status[id], model[id], effort[id]) : {};
		asking[id] = true;
		const outcome = await agentControl.resumeClosed(agent, wake);
		delete asking[id];
		if (agent.controller) void messaging.load(id);
		if (outcome.ok) {
			for (const option of [model, effort, abandonable, waking]) delete option[id];
			toasts.show('ok', `已開始接回 @${lastSegment(agent.hcomName)}。${outcome.reason ?? ''}`);
			return;
		}
		if (outcome.abandon) abandonable[id] = outcome.abandon;
		toasts.show('failed', `沒有接回 @${lastSegment(agent.hcomName)}：${outcome.reason}`);
	}

	async function abandon(agent: ClosedAgent) {
		const id = agent.id;
		const result = await messaging.abandon(id, abandonable[id]);
		if (result.ok) delete abandonable[id];
		toasts.show(result.ok ? 'ok' : 'failed', result.ok ? '已放棄前一次接回，可以再按「接回」。' : (result.reason ?? '放棄失敗'));
	}

	function toggleWake() {
		if (waking[id]) delete waking[id];
		else {
			waking[id] = true;
			if (agyPlain) void readAgyOptions();
		}
	}
</script>

<section class="controls" aria-label="操作">
	{#if resume}
		<p class={resume.state === 'failed' ? 'failed' : 'progress'}>{closedResumeText(resume)}</p>
	{/if}
	{#if agent.eventWait}
		<!-- Only its event task brings it back; the server refuses the rest too. -->
		<EventWaitNote task={agent.eventWait} />
	{:else}
	<TestDenied />
	<div class="actions">
		<button
			type="button"
			data-action="resume"
			disabled={busy || testDevice.view !== null}
			aria-expanded={chooses ? !!waking[id] : undefined}
			title={agent.controller ? '以主控喚醒接回，先選喚醒選項' : '接回同一段對話，開在原工作區的新分頁'}
			onclick={() => (chooses ? toggleWake() : void bringBack(agent))}>{busy ? '接回中…' : '接回'}</button
		>
	</div>
	{#if abandonable[id]}
		<p class="failed">{ABANDON_CONFIRM_TEXT}</p>
		<div class="actions">
			<button type="button" data-action="abandon" onclick={() => void abandon(agent)}>放棄前一次接回</button>
		</div>
	{/if}
	{#if chooses && waking[id]}
		<div class="wake" data-wake={id}>
			{#if agent.controller}
				<div class="pills">
					<ModelPicker {controller} {chosen} onchoose={(kind, value) => {
						if (agy) agentControl.chooseClosedAgy(id, kind, value);
						else (kind === 'model' ? model : effort)[id] = value;
					}} />
				</div>
			{:else if agyOptions}
				<label>模型
					<select value={agentControl.closedAgyChoices[id]?.model ?? ''} onchange={(event) => agentControl.chooseClosedAgy(id, 'model', event.currentTarget.value)} disabled={busy}>
						<option value="">沿用目前模型</option>
						{#each agyOptions.models as value (value)}<option {value}>{modelShort(value)}</option>{/each}
					</select>
				</label>
				<label>思考強度
					<select value={agentControl.closedAgyChoices[id]?.effort ?? ''} onchange={(event) => agentControl.chooseClosedAgy(id, 'effort', event.currentTarget.value)} disabled={busy}>
						<option value="">沿用目前強度</option>
						{#each agyOptions.efforts as value (value)}<option {value}>{value}</option>{/each}
					</select>
				</label>
			{:else}
				<p role="status">{optionsFailed ? '讀不到模型與思考強度。' : '讀取選項中…'}</p>
				{#if optionsFailed}<button type="button" onclick={readAgyOptions}>重新讀取</button>{/if}
			{/if}
			<button type="button" data-action="wake" disabled={busy || (agyPlain && !agyOptions)} onclick={() => void bringBack(agent)}>{busy ? '接回中…' : agent.controller ? '喚醒接回' : '接回對話'}</button>
		</div>
	{/if}
	{/if}
</section>

<style>
	.controls {
		display: flex;
		flex-direction: column;
		gap: 0.4rem;
	}
	.actions {
		display: flex;
		flex-wrap: wrap;
		gap: 0.4rem;
	}
	.failed,
	.progress {
		margin: 0;
		font-size: max(0.85rem, var(--min-font, 0px));
		overflow-wrap: anywhere;
	}
	.failed {
		color: var(--danger);
	}
	.progress {
		color: var(--muted);
	}
	.wake {
		display: flex;
		flex-direction: column;
		gap: 0.4rem;
		padding: 0.6rem;
		border: 1px solid var(--line);
		border-radius: var(--radius);
		background: var(--surface);
	}
	.wake .pills {
		display: flex;
		flex-wrap: wrap;
		gap: 0.4rem;
	}
	/* The parts are at the page's left and near its top here, not beside a send button: the menus
	   open rightwards and downwards, where the page has room and scrolls. They are placed against
	   the whole row, so they are never wider than it, however narrow the pane. */
	.wake .pills {
		position: relative;
	}
	.wake .pills :global(.picker) {
		position: static;
	}
	.wake .pills :global(.picker .menu) {
		top: calc(100% + 0.4rem);
		bottom: auto;
		left: 0;
		right: auto;
		min-width: min(13rem, 100%);
		max-width: min(22rem, 100%);
	}
	.wake label {
		display: grid;
		gap: 0.4rem;
		min-width: 0;
	}
	.wake select {
		min-height: 44px;
		max-width: 100%;
		font-size: max(1rem, var(--min-font, 0px));
	}
	.wake button {
		min-height: 44px;
	}
</style>
