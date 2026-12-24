<script lang="ts">
	// What each person or group may use of a resident agent (#1068): one row each, one switch per
	// ability, all of it in the agent's own words. Read anew each time it is opened. One switch is sent
	// at a time, so an answer never meets a newer state of the same row.
	import Lock from '@lucide/svelte/icons/lock';
	import User from '@lucide/svelte/icons/user';
	import Users from '@lucide/svelte/icons/users';
	import { onMount } from 'svelte';
	import { request } from '#lib/board/api.ts';
	import { newId } from '#lib/board/new-id.ts';
	import type { ResidentAbility, ResidentPermissionResult, ResidentPermissions, ResidentSubject } from '#lib/board/resident-permissions.ts';
	import { testDevice } from '#lib/board/test-device.svelte.ts';
	import PreviewLock from './PreviewLock.svelte';
	import TestDenied from './TestDenied.svelte';

	let { id }: { id: string } = $props();

	const path = $derived(`/api/residents/${encodeURIComponent(id)}/permissions`);
	const testing = $derived(testDevice.view !== null);

	let shown = $state.raw<ResidentPermissions | null>(null);
	let loading = $state(false);
	let loadError = $state<string | null>(null);
	/** The switch sent and waited for. */
	let saving = $state<{ ref: string; ability: string; on: boolean } | null>(null);
	/** What became of the last one, beside its row. */
	let notice = $state<{ ref: string; failed: boolean; text: string } | null>(null);
	const adrift = $derived(notice && !shown?.subjects.some(({ ref }) => ref === notice?.ref) ? notice : null);

	const said = (body: unknown): string | null => {
		const { message, reason } = (body ?? {}) as { message?: unknown; reason?: unknown };
		const why = message ?? reason;
		return typeof why === 'string' ? why : null;
	};

	/** Reads the list; why it could not be read, or null. What is shown stays until a new one is in. */
	async function read(): Promise<string | null> {
		const answer = await request<ResidentPermissions>(path);
		if (!answer.ok) return (answer.kind === 'http' && said(answer.body)) || '沒有收到看板的回應';
		shown = answer.value;
		return null;
	}
	async function load() {
		loading = true;
		loadError = await read();
		loading = false;
	}
	onMount(load);

	async function change(subject: ResidentSubject, { key, label }: ResidentAbility) {
		if (saving) return;
		const on = !subject.abilities[key].on;
		saving = { ref: subject.ref, ability: key, on };
		notice = null;
		const answer = await request<ResidentPermissionResult>(path, {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ requestId: newId(), ref: subject.ref, ability: key, on, revision: subject.revision })
		});
		// Refused before the agent was asked: nothing changed. Any other missing answer leaves it open.
		const stopped = !answer.ok && answer.status !== undefined && answer.status >= 400 && answer.status < 500;
		const { result, reason, subject: now }: ResidentPermissionResult = answer.ok ? answer.value : { result: stopped ? 'refused' : 'unknown', reason: stopped ? said(answer.body) : null, subject: null };
		const known = now && shown && shown.abilities.every((ability) => Object.hasOwn(now.abilities, ability.key));
		if (known) shown = { ...shown!, subjects: shown!.subjects.map((each) => (each.ref === now.ref ? now : each)) };
		const unread = known ? null : await read();
		const done = result === 'changed' || result === 'unchanged';
		const text = done
			? `已${on ? '開啟' : '關閉'}${label}`
			: result === 'conflict'
				? (reason ?? '狀態已在別處變更，沒有覆寫')
				: result === 'refused'
					? `變更失敗：${reason ?? '沒有說明原因'}`
					: `無法確認${label}是否已變更`;
		notice = { ref: subject.ref, failed: !done, text: `${text}${unread ? `；無法讀取最新狀態：${unread}` : result === 'conflict' || result === 'unknown' ? '；目前顯示最新狀態' : ''}` };
		saving = null;
	}

	/** Why switches of a row cannot be changed, the ones with the same reason together. */
	function reasons(subject: ResidentSubject, abilities: ResidentAbility[]): { why: string; labels: string }[] {
		const groups = new Map<string, string[]>();
		for (const { key, label } of abilities) {
			const { canChange, reason } = subject.abilities[key];
			const why = reason ?? (canChange ? null : '無法變更');
			if (why) groups.set(why, [...(groups.get(why) ?? []), label]);
		}
		return [...groups].map(([why, labels]) => ({ why, labels: labels.join('、') }));
	}
</script>

{#snippet result(said: { failed: boolean; text: string })}
	<p class={said.failed ? 'bad' : 'ok'} role={said.failed ? 'alert' : 'status'} data-permission-notice><span aria-hidden="true">{said.failed ? '✕' : '✓'}</span> {said.text}</p>
{/snippet}

<section aria-label="權限" data-permissions>
	{#if loadError}
		<p class="bad" role="alert">無法讀取權限：{loadError}</p>
		<button type="button" class="retry" disabled={loading} onclick={load}>重試</button>
	{:else if !shown}
		<p class="muted" role="status">讀取中…</p>
	{:else}
		{@const { abilities, subjects } = shown}
		<TestDenied />
		{#if adrift}{@render result(adrift)}{/if}
		{#if !subjects.length || !abilities.length}
			<p class="muted">沒有可設定的權限。</p>
		{:else}
			<PreviewLock>
				<ul>
					{#each subjects as subject, index (subject.ref)}
						{@const why = reasons(subject, abilities)}
						<li data-subject={subject.ref}>
							<div class="who">
								<span class="kind" title={subject.kind === 'group' ? '群組' : '個人'}>
									{#if subject.kind === 'group'}<Users size="1.1em" aria-hidden="true" />{:else}<User size="1.1em" aria-hidden="true" />{/if}
									<span class="sr-only">{subject.kind === 'group' ? '群組' : '個人'}</span>
								</span>
								<span class="named"><strong class="name" id="permission-name-{index}">{subject.name}</strong>{#if subject.tail}{' '}<span class="tail">…{subject.tail}</span>{/if}</span>
							</div>
							<div class="switches" role="group" aria-labelledby="permission-name-{index}">
								{#each abilities as ability (ability.key)}
									{@const cell = subject.abilities[ability.key]}
									{@const sent = saving?.ref === subject.ref && saving.ability === ability.key}
									{@const on = sent ? saving!.on : cell.on}
									<button
										type="button"
										class="switch"
										class:on
										role="switch"
										data-ability={ability.key}
										aria-checked={on}
										aria-busy={sent}
										aria-disabled={saving !== null}
										aria-describedby={why.length ? `permission-why-${index}` : undefined}
										disabled={!cell.canChange || testing}
										onclick={() => change(subject, ability)}
									>
										<span class="track" aria-hidden="true"><span class="knob" class:spinner={sent}></span></span>
										<span class="label">{ability.label}</span>
										{#if !cell.canChange}<Lock size="1em" aria-hidden="true" />{/if}
									</button>
								{/each}
							</div>
							{#if subject.problem || why.length || notice?.ref === subject.ref}
								<div class="notes">
									{#if notice?.ref === subject.ref}{@render result(notice)}{/if}
									{#if subject.problem}<p class="warn" data-problem><span aria-hidden="true">!</span> {subject.problem}</p>{/if}
									{#if why.length}
										<div id="permission-why-{index}">
											{#each why as each (each.why)}<p data-why>{each.labels}：{each.why}</p>{/each}
										</div>
									{/if}
								</div>
							{/if}
						</li>
					{/each}
				</ul>
			</PreviewLock>
		{/if}
	{/if}
</section>

<style>
	section {
		line-height: 1.6;
		overflow-wrap: anywhere;
	}
	p {
		margin: 0.2rem 0;
	}
	ul {
		margin: 0;
		padding: 0;
		list-style: none;
	}
	li {
		display: grid;
		grid-template-columns: 12rem minmax(0, 1fr);
		gap: 0 1rem;
		padding: 0.5rem 0;
		border-top: 1px solid var(--line);
	}
	.who {
		display: flex;
		align-items: center;
		gap: 0.4rem;
		min-width: 0;
		min-height: 44px;
	}
	.kind {
		position: relative;
		display: inline-flex;
		flex: none;
	}
	.named {
		min-width: 0;
	}
	.tail {
		white-space: nowrap;
		color: var(--muted);
	}
	.switches {
		display: grid;
		grid-template-columns: repeat(auto-fill, minmax(9.5rem, 1fr));
		gap: 0 0.6rem;
		align-content: start;
	}
	.notes {
		grid-column: 2;
	}
	.switch {
		display: flex;
		align-items: center;
		gap: 0.5rem;
		min-width: 0;
		min-height: 44px;
		padding: 0.2rem 0;
		border: 0;
		background: none;
		text-align: left;
	}
	.switch[aria-disabled='true'] {
		cursor: progress;
	}
	.label {
		min-width: 0;
	}
	/* On is a filled track, off an outline, and one that cannot be changed a dashed outline: told
	   apart without colour, by the knob's side too. */
	.track {
		position: relative;
		flex: none;
		width: 2.8rem;
		height: 1.6rem;
		border: 2px solid var(--text);
		border-radius: var(--radius-pill);
	}
	.knob {
		position: absolute;
		top: calc(50% - 0.5rem);
		left: 0.2rem;
		width: 1rem;
		height: 1rem;
		border-radius: 50%;
		background: var(--text);
	}
	.on .knob {
		left: auto;
		right: 0.2rem;
	}
	.on .track {
		border-color: var(--ok);
		background: var(--ok);
	}
	.on .knob {
		background: var(--bg);
	}
	/* The label stays as readable as any other; over the page-wide look of a disabled button. */
	li .switches .switch:disabled {
		border: 0;
		background: none;
		color: var(--text);
		opacity: 1;
		text-decoration: none;
	}
	.switch:disabled .track {
		border: 2px dashed var(--muted);
		background: none;
	}
	.switch:disabled .knob {
		background: var(--muted);
	}
	.knob.spinner {
		border: 2px solid var(--text);
		border-right-color: transparent;
		background: none;
		animation: spin 0.8s linear infinite;
	}
	.on .knob.spinner {
		border-color: var(--bg);
		border-right-color: transparent;
		background: none;
	}
	@keyframes spin {
		to {
			transform: rotate(360deg);
		}
	}
	/* Without motion the open ring stays, still unlike the plain knob. */
	@media (prefers-reduced-motion: reduce) {
		.spinner {
			animation: none;
		}
	}
	.retry {
		min-height: 44px;
	}
	.ok {
		color: var(--ok);
	}
	.warn {
		color: var(--warn);
	}
	.bad {
		color: var(--danger);
	}
	.muted {
		color: var(--muted);
	}
	.sr-only {
		position: absolute;
		top: 0;
		left: 0;
		width: 1px;
		height: 1px;
		overflow: hidden;
		clip-path: inset(50%);
		white-space: nowrap;
	}
	@media (max-width: 760px) {
		li {
			grid-template-columns: minmax(0, 1fr);
		}
		.notes {
			grid-column: 1;
		}
		.switches {
			grid-template-columns: repeat(auto-fill, minmax(8.5rem, 1fr));
		}
	}
</style>
