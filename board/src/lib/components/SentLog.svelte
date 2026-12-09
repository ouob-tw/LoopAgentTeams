<script lang="ts">
	// What the user sent to this controller from the board, on any logged-in device: messages typed
	// into its client, answers to its questions, the launch that started it, its wakes, its
	// model switches and the interrupts of its turn.
	import { lastSegment } from '#lib/board/agents.ts';
	import { AGENT_ACTION_LABEL } from '#lib/board/agent-actions.ts';
	import { ANSWER_STATE_TEXT, ANSWER_VIA_TEXT, type AnswerVia } from '#lib/board/answers.ts';
	import { formatTime } from '#lib/board/format.ts';
	import { CLIENT_LABEL, LAUNCH_STATE_TEXT, latCommand, launchSettingsText } from '#lib/board/launch.ts';
	import { renderTitle } from '#lib/board/markdown.ts';
	import { messaging } from '#lib/board/messaging.svelte.ts';
	import { toasts } from '#lib/board/toasts.svelte.ts';
	import { choiceText, settingsText, SWITCH_STATE_TEXT } from '#lib/board/models.ts';
	import type { Controller } from '#lib/board/types.ts';
	import { RESUME_CLOSE_TEXT, RESUME_OVERDUE_TEXT, wakeText } from '#lib/board/wake.ts';
	import { sentLook, type SentLook } from '#lib/board/sent-jump.ts';
	import Bot from '@lucide/svelte/icons/bot';
	import MessageSquareShare from '@lucide/svelte/icons/message-square-share';
	import SentText from './SentText.svelte';

	let {
		controller,
		onjump
	}: {
		controller: Controller;
		/** Called with what an entry typed into the conversation, by its 查看對話 button. */
		onjump?: (look: SentLook) => void;
	} = $props();

	const entries = $derived(messaging.sent[controller.id]);
	// Each new board data hands this component a new `controller` object, so the log is read again
	// then: that is when an answer goes from sent to recorded.
	$effect(() => void messaging.load(controller.id));

	// Shown while the problem lasts, without pushing the log down.
	$effect(() => {
		const id = controller.id;
		toasts.standRead(`sent-read:${id}`, messaging.loadFailed[id] ? `@${lastSegment(controller.hcomName)} 的送出紀錄讀取失敗。` : null);
		const logError = messaging.logError[id];
		toasts.stand(`sent-write:${id}`, 'failed', logError ? `送出紀錄寫入失敗，答覆的狀態可能不是最新的：${logError}` : null);
		return () => {
			toasts.standRead(`sent-read:${id}`, null);
			toasts.stand(`sent-write:${id}`, 'failed', null);
		};
	});
</script>

<!-- Who sent it for the user, when not the user on the board. -->
{#snippet viaMark(via: AnswerVia | undefined)}
	{#if via}
		<span class="via" title="經 {ANSWER_VIA_TEXT[via]}送出"><Bot size="1.1em" aria-hidden="true" />{ANSWER_VIA_TEXT[via]}</span>
	{/if}
{/snippet}

<section class="sent">
	{#if entries?.length}
		<ol>
			{#each entries as entry (entry.id)}
				{@const look = sentLook(entry)}
				<li data-kind={entry.kind} data-entry={entry.id}>
					{#if entry.kind === 'answer'}
						<p class="meta">
							<time datetime={entry.time}>{formatTime(entry.time)}</time>
							<span>答覆 {entry.questionId} r{entry.revision}</span>
							{@render viaMark(entry.via)}
							<span class:failed={entry.state !== 'waiting' && entry.state !== 'recorded'}>
								{entry.state === 'recorded' ? '✓ ' : ''}{ANSWER_STATE_TEXT[entry.state]}
							</span>
						</p>
						<p class="title">{@html entry.title ? renderTitle(entry.title) : '（沒有標題）'}</p>
						<p class="text">{entry.answer}</p>
						{#if entry.note}<p class="text note">備註：{entry.note}</p>{/if}
					{:else if entry.kind === 'launch'}
						<p class="meta">
							<time datetime={entry.time}>{formatTime(entry.time)}</time>
							<span>從看板新建（{CLIENT_LABEL[entry.client]}）</span>
							{@render viaMark(entry.via)}
							<span>✓ {LAUNCH_STATE_TEXT.active}</span>
						</p>
						<p class="title">{entry.folder}</p>
						{#if launchSettingsText(entry)}
							<p class="title">{launchSettingsText(entry)}</p>
						{/if}
						<p class="text">{latCommand(entry.client, entry.text)}</p>
					{:else if entry.kind === 'switch'}
						<p class="meta">
							<time datetime={entry.time}>{formatTime(entry.time)}</time>
							<span>切換模型與思考強度{entry.route === 'restart' ? '（停止再接回）' : entry.route === 'inject' ? '（輸入框）' : ''}</span>
							{@render viaMark(entry.via)}
							{#if entry.state === 'refused' || entry.state === 'failed'}
								<span class="failed">✗ {entry.error}</span>
							{:else}
								<span class:failed={entry.open && entry.state !== 'resuming'}>{entry.open || entry.state === 'abandoned' ? '' : '✓ '}{SWITCH_STATE_TEXT[entry.state]}</span>
							{/if}
						</p>
						<p class="text">改為 {choiceText(entry.to)}</p>
						{#if entry.from}<p class="title">切換前 {settingsText(entry.from)}</p>{/if}
						{#if entry.open && entry.error}<p class="title failed">{entry.error}</p>{/if}
					{:else if entry.kind === 'wake'}
						<p class="meta">
							<time datetime={entry.time}>{formatTime(entry.time)}</time>
							<span>
								{entry.switchId ? '切換模型時接回' : '喚醒'}{entry.route === 'inject' ? '（輸入框）' : entry.route === 'resume' ? `（接回${entry.herdrWorkspaceLabel ? `，Herdr 工作區 ${entry.herdrWorkspaceLabel}` : ''}）` : ''}
							</span>
							{@render viaMark(entry.via)}
							{#if entry.outcome === 'failed' || entry.outcome === 'refused'}
								<span class="failed">✗ {entry.outcome === 'refused' ? entry.error : `沒有送達：${entry.error}`}</span>
							{:else}
								<span>✓ {wakeText(entry)}</span>
							{/if}
							{#if entry.closed}
								<span>{RESUME_CLOSE_TEXT[entry.closed]}</span>
							{:else if entry.overdue}
								<span class="failed">{RESUME_OVERDUE_TEXT}</span>
							{/if}
						</p>
						{#if entry.text}<SentText text={entry.text} />{/if}
						{#if entry.choice && (entry.choice.model || entry.choice.effort)}
							<p class="title">{choiceText(entry.choice)}{entry.carriedEffort ? `（思考強度沿用 ${entry.carriedEffort}）` : ''}</p>
						{/if}
					{:else if entry.kind === 'agent-action'}
						<p class="meta">
							<time datetime={entry.time}>{formatTime(entry.time)}</time>
							<span>{AGENT_ACTION_LABEL[entry.action]}{entry.route === 'herdr' ? '（Herdr）' : ''}</span>
							{@render viaMark(entry.via)}
							{#if entry.ok}
								<span>✓ 已送出 Esc</span>
							{:else}
								<span class="failed">✗ {entry.error}</span>
							{/if}
						</p>
					{:else}
						<p class="meta">
							<time datetime={entry.time}>{formatTime(entry.time)}</time>
							{@render viaMark(entry.via)}
							{#if entry.ok}
								<span>✓ 已送出</span>
							{:else}
								<span class="failed">✗ 沒有送達：{entry.error}</span>
							{/if}
						</p>
						<SentText text={entry.text} />
					{/if}
					{#if look}
						<button class="jump" title="跳到對話紀錄裡的這句話" onclick={() => onjump?.(look)}>
							<MessageSquareShare size="1.1em" aria-hidden="true" />查看對話
						</button>
					{/if}
				</li>
			{/each}
		</ol>
	{:else if entries}
		<p class="empty">還沒有傳過訊息或答覆。</p>
	{/if}
</section>

<style>
	.sent {
		display: flex;
		flex-direction: column;
		gap: 0.35rem;
	}
	ol {
		display: grid;
		gap: 0.5rem;
		margin: 0;
		padding: 0;
		list-style: none;
	}
	/* The jump to it in the conversation sits at the top right, beside the first line only (time
	   and state); everything else takes the row's whole width under the two. */
	li {
		display: grid;
		grid-template-columns: minmax(0, 1fr) auto;
		align-content: start;
		column-gap: 0.5rem;
		border: 1px solid var(--line);
		border-radius: var(--radius);
		padding: 0.5rem 0.7rem;
	}
	/* The other components' paragraphs and lists too. */
	li > :global(*) {
		grid-column: 1 / -1;
		min-width: 0;
	}
	li > .meta {
		grid-row: 1;
	}
	li:has(> .jump) > .meta {
		grid-column: 1;
		align-self: center;
	}
	li > .jump {
		grid-column: 2;
		grid-row: 1;
		align-self: start;
		margin-bottom: 0.2rem;
		display: inline-flex;
		align-items: center;
		justify-content: center;
		gap: 0.3rem;
		min-width: 44px;
		min-height: 44px;
		padding: 0.3rem 0.6rem;
		color: var(--accent);
		font-size: max(0.85rem, var(--min-font, 0px));
		white-space: nowrap;
	}
	p {
		margin: 0;
	}
	.meta {
		display: flex;
		flex-wrap: wrap;
		gap: 0.2rem 0.8rem;
		font-size: max(0.75rem, var(--min-font, 0px));
		color: var(--muted);
		overflow-wrap: anywhere;
	}
	.text {
		white-space: pre-wrap;
		overflow-wrap: anywhere;
	}
	.title {
		font-size: max(0.85rem, var(--min-font, 0px));
		color: var(--muted);
		overflow-wrap: anywhere;
	}
	.note {
		font-size: max(0.85rem, var(--min-font, 0px));
		color: var(--muted);
	}
	.failed {
		color: var(--danger);
	}
	/* Who sent it for the user: set apart from the time and state beside it, never wrapped inside. */
	.via {
		display: inline-flex;
		align-items: center;
		gap: 0.25rem;
		border: 1px solid currentColor;
		border-radius: 999px;
		padding: 0 0.45rem;
		color: var(--accent);
		white-space: nowrap;
	}
	.empty {
		font-size: max(0.85rem, var(--min-font, 0px));
		color: var(--muted);
	}
</style>
