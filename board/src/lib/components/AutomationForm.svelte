<script lang="ts">
	import { preview } from '#lib/board/preview.ts';
	import PreviewLock from './PreviewLock.svelte';
	// Adding or editing a task. The schedule type shows only its own fields: a month's days, a
	// week's days (Monday to Sunday, never past Sunday) or every how many days, with the day the
	// blocks count from once that is 2 or more (#692). A command and an agent task each show their
	// own fields. The board checks everything on saving and answers field by field; each answer
	// shows under its field and nothing is written.
	import X from '@lucide/svelte/icons/x';
	import Plus from '@lucide/svelte/icons/plus';
	import {
		AGENT_EFFORTS,
		AGY_AUTOMATION_EFFORTS,
		dateOf,
		everyDaysOf,
		grantHours,
		HOURLY_AGENT_NOTICE,
		defaultReviewClient,
		effortName,
		weekdayName,
		type AgentClient,
		type AgentEffort,
		type AutomationTask,
		type FixedCheck,
		type ScheduleType,
		type TaskModels
	} from '#lib/board/automation.ts';
	import { readModels, saveTask, type FieldErrors } from '#lib/board/automation-actions.ts';
	import { SCOPE_KEYS, SCOPE_LABEL, type UnattendedScope } from '#lib/board/unattended.ts';
	import FolderTrustWarning from './FolderTrustWarning.svelte';

	let { task, onsaved, oncancel }: { task: AutomationTask | null; onsaved: (id: string) => void; oncancel: () => void } = $props();

	// The form starts from the task as it was opened; later pushes of it do not overwrite what is typed.
	// svelte-ignore state_referenced_locally
	const from = task;
	let name = $state(from?.name ?? '');
	let type = $state<ScheduleType>(from?.schedule.type ?? 'monthly');
	let minute = $state(String(from?.schedule.type === 'hourly' ? from.schedule.minute : 0));
	let fromDay = $state(String(from?.schedule.type === 'monthly' ? from.schedule.fromDay : 1));
	let toDay = $state(String(from?.schedule.type === 'monthly' ? from.schedule.toDay : 5));
	let fromWeekday = $state(from?.schedule.type === 'weekly' ? from.schedule.fromWeekday : 1);
	let toWeekday = $state(from?.schedule.type === 'weekly' ? from.schedule.toWeekday : 5);
	let everyDays = $state(String(from?.schedule.type === 'daily' ? everyDaysOf(from.schedule) : 1));
	// A new every-N-days schedule counts from today, as Asia/Taipei reads it.
	let startDate = $state((from?.schedule.type === 'daily' ? from.schedule.startDate : undefined) ?? dateOf(Date.now()));
	/** The start date box shows while N reads as 2 or more, or as anything that is not 1. */
	const showStartDate = $derived(everyDays.trim() !== '1');
	let time = $state(from?.time ?? '09:00');
	let maxRuns = $state(from?.maxRuns === undefined ? '' : String(from.maxRuns));
	let limitMinutes = $state(String(from?.limitMinutes ?? 60));
	let kind = $state<'command' | 'agent'>(from?.kind ?? 'command');
	let command = $state(from?.command?.command ?? '');
	let folder = $state(from?.command?.folder ?? from?.agent?.folder ?? '');
	let checks = $state<FixedCheck[]>(from?.command?.checks.map((check) => ({ ...check })) ?? []);
	let client = $state<AgentClient>(from?.agent?.client ?? 'claude');
	let model = $state(from?.agent?.model ?? '');
	let effort = $state<AgentEffort>(from?.agent ? from.agent.effort : 'medium');
	let brief = $state(from?.agent?.brief ?? '');
	// How the agent reports: in its final reply (口頭), or as a demo web page it links (#708).
	let report = $state<'oral' | 'demo'>(from?.agent?.report ?? 'oral');
	// An agent task may open a LAT controller in unattended mode, with the grant filled here (#625).
	let unattended = $state(from?.agent?.unattended !== undefined);
	let goal = $state(from?.agent?.unattended?.goal ?? '');
	let doneText = $state(from?.agent?.unattended?.done.join('\n') ?? '');
	let scope = $state<UnattendedScope>({ ...(from?.agent?.unattended?.scope ?? { ticket_confirmation: true, assume_defaults: true, prototype_decide: true }) });
	/** The grant's time limit: the task's limit in whole hours, once the limit reads as one. */
	const hours = $derived(/^\d+$/.test(limitMinutes.trim()) && Number(limitMinutes) > 0 ? `${grantHours(Number(limitMinutes))} 小時` : '上限');
	let review = $state(from?.review.enabled ?? false);
	/** Once the switch is set by hand, picking the other kind leaves it alone. */
	let reviewTouched = $state(from !== null);
	let checklist = $state(from?.review.checklist.join('\n') ?? '');
	let reviewClient = $state<AgentClient>(from?.review.client ?? defaultReviewClient('command'));
	let reviewModel = $state(from?.review.model ?? '');
	let reviewEffort = $state<AgentEffort>(from ? from.review.effort : 'medium');
	/** Once the checker's client is chosen by hand, the task's own client no longer moves it. */
	let reviewPicked = $state(from !== null);
	/** The models to offer and the checker's own ones, as the host's settings give them now. */
	let models = $state<TaskModels | null>(null);
	let modelsFailed = $state(false);
	const reviewDefault = (of: AgentClient) => (of !== 'agy' && models && !('failure' in models.review) ? models.review[of] : '');
	const levels = (of: AgentClient): readonly AgentEffort[] =>
		of === 'agy' ? [null, ...(models?.agyEfforts ?? AGY_AUTOMATION_EFFORTS)] : AGENT_EFFORTS;
	$effect(() => {
		void readModels().then((read) => {
			models = read;
			modelsFailed = !read;
			// Nothing typed meanwhile, nor saved with the task.
			if (!reviewModel) reviewModel = reviewDefault(reviewClient);
		});
	});
	const modelNotice = $derived(modelsFailed ? '無法讀取模型清單，請直接輸入模型名稱' : (models?.notice ?? null));
	/** The checker follows the task: the other client than its agent, until chosen by hand. */
	function followTask() {
		if (reviewPicked) return;
		if (reviewClient === 'agy') reviewEffort = 'medium';
		reviewClient = defaultReviewClient(kind, client);
		reviewModel = reviewDefault(reviewClient);
	}
	function pickReviewClient(next: AgentClient) {
		reviewPicked = true;
		if (next !== reviewClient) {
			reviewModel = reviewDefault(next);
			if (next === 'agy' || reviewClient === 'agy') reviewEffort = next === 'agy' ? null : 'medium';
		}
		reviewClient = next;
	}

	let errors = $state<FieldErrors>({});
	let failure = $state<string | null>(null);
	let saving = $state(false);
	/** Saved, but its client has not trusted the folder (#703): the form says so before it goes to the task. */
	let untrusted = $state<{ id: string; client: AgentClient; folder: string } | null>(null);

	const TYPES: { type: ScheduleType; text: string }[] = [
		{ type: 'monthly', text: '每月' },
		{ type: 'weekly', text: '每週' },
		{ type: 'daily', text: '每 N 天' },
		{ type: 'hourly', text: '每小時' }
	];
	const WEEKDAYS = [1, 2, 3, 4, 5, 6, 7] as const;

	function pickKind(next: 'command' | 'agent') {
		kind = next;
		// An agent task is checked by default, a command task is not.
		if (!reviewTouched) review = next === 'agent';
		followTask();
	}
	function pickClient(next: AgentClient) {
		if (next !== client && (next === 'agy' || client === 'agy')) {
			model = '';
			effort = next === 'agy' ? null : 'medium';
		}
		client = next;
		followTask();
	}

	async function save(event: SubmitEvent) {
		event.preventDefault();
		saving = true;
		failure = null;
		const schedule = type === 'hourly' ? { type, minute } : type === 'monthly' ? { type, fromDay, toDay }
			: type === 'weekly' ? { type, fromWeekday, toWeekday } : { type, everyDays, ...(showStartDate ? { startDate } : {}) };
		const limit = maxRuns.trim();
		const body = {
			name,
			schedule,
			...(type === 'hourly' ? {} : { time }),
			...(limit ? { maxRuns: /^\d+$/.test(limit) ? Number(limit) : limit } : {}),
			limitMinutes,
			kind,
			...(kind === 'command' ? { command: { command, folder, checks } } : { agent: { client, model, effort, folder, brief, report, unattended: unattended ? { goal, done: doneText.split('\n'), scope } : null } }),
			review: { enabled: review, checklist: checklist.split('\n'), client: reviewClient, model: reviewModel, effort: reviewEffort }
		};
		const saved = await saveTask(task?.id ?? null, body);
		saving = false;
		if (saved.ok && saved.value.folderUntrusted && saved.value.agent) {
			untrusted = { id: saved.value.id, client: saved.value.agent.client, folder: saved.value.agent.folder };
			return;
		}
		if (saved.ok) return onsaved(saved.value.id);
		errors = saved.errors ?? {};
		failure = saved.errors ? '有欄位要修正，請看標紅的地方。' : saved.message;
	}
</script>

{#snippet error(field: string)}
	{#if errors[field]}<p class="error" data-error={field}>{errors[field]}</p>{/if}
{/snippet}

{#snippet choices(id: string, of: AgentClient)}
	<datalist {id}>{#each models?.models[of] ?? [] as option (option)}<option value={option}></option>{/each}</datalist>
	{#if modelNotice}<p class="fixed" data-model-notice>{modelNotice}</p>{/if}
{/snippet}

{#if untrusted}
	<!-- Saved already: the fields give way to the warning and one way on, so nothing typed now is
	     lost unsaved and a second press cannot add the task twice. -->
	<div class="form" data-saved={untrusted.id}>
		<h2>{task ? `編輯：${task.name}` : '新增任務'}</h2>
		<p class="saved">已儲存。</p>
		<FolderTrustWarning client={untrusted.client} folder={untrusted.folder} />
		<div class="actions">
			<button type="button" class="primary" onclick={() => onsaved(untrusted!.id)}>看任務</button>
		</div>
	</div>
{:else}
<form class="form" onsubmit={save} novalidate>
	<h2>{task ? `編輯：${task.name}` : '新增任務'}</h2>

	<label for="automation-name">名稱</label>
	<input id="automation-name" name="name" type="text" bind:value={name} aria-invalid={!!errors.name} />
	{@render error('name')}

	<span class="label" id="automation-when">什麼時候跑</span>
	<div class="seg" role="group" aria-labelledby="automation-when">
		{#each TYPES as option (option.type)}
			<button type="button" data-schedule={option.type} aria-pressed={type === option.type} onclick={() => (type = option.type)}>{option.text}</button>
		{/each}
	</div>
	{#if type === 'hourly'}
		<label for="automation-minute">第幾分鐘</label>
		<input id="automation-minute" class="minute" name="minute" type="text" inputmode="numeric" bind:value={minute} aria-invalid={!!errors.minute} aria-describedby={errors.minute ? 'automation-minute-error' : undefined} />
		{#if errors.minute}<p class="error" id="automation-minute-error" data-error="minute">{errors.minute}</p>{/if}
		{#if kind === 'agent'}<p class="fixed">{HOURLY_AGENT_NOTICE}</p>{/if}
	{:else}
		<div class="when">
			<div class="row" class:fields={type === 'daily'}>
				{#if type === 'monthly'}
					<span>每月</span>
					<input class="num" name="fromDay" type="text" inputmode="numeric" aria-label="從幾號" bind:value={fromDay} aria-invalid={!!errors.days} />
					<span>到</span>
					<input class="num" name="toDay" type="text" inputmode="numeric" aria-label="到幾號" bind:value={toDay} aria-invalid={!!errors.days} />
					<span>日</span>
				{:else if type === 'weekly'}
					<span>每週</span>
					<select name="fromWeekday" aria-label="從星期幾" bind:value={fromWeekday} aria-invalid={!!errors.weekdays}>
						{#each WEEKDAYS as day (day)}<option value={day}>星期{weekdayName(day)}</option>{/each}
					</select>
					<span>到</span>
					<select name="toWeekday" aria-label="到星期幾" bind:value={toWeekday} aria-invalid={!!errors.weekdays}>
						{#each WEEKDAYS as day (day)}<option value={day}>星期{weekdayName(day)}</option>{/each}
					</select>
				{:else}
					<!-- A grid, so each box's answer starts right under that box whatever the width. -->
					<span class="l-every">每</span>
					<input class="num b-every" name="everyDays" type="text" inputmode="numeric" aria-label="每幾天" bind:value={everyDays} aria-invalid={!!errors.everyDays} />
					<span class="u-every">天</span>
					{@render error('everyDays')}
					{#if showStartDate}
						<span class="l-start">起算日</span>
						<input class="date b-start" name="startDate" type="text" inputmode="numeric" aria-label="從哪天起算" placeholder="2026-11-22" bind:value={startDate} aria-invalid={!!errors.startDate} />
						{@render error('startDate')}
					{/if}
				{/if}
				<!-- The label and its box wrap together. -->
				<span class="at">
					<span class="l-time">時間</span>
					<input class="clock b-time" name="time" type="text" inputmode="numeric" aria-label="時間" placeholder="09:30" bind:value={time} aria-invalid={!!errors.time} />
				</span>
			</div>
		</div>
		{@render error('days')}
		{@render error('weekdays')}
		{@render error('schedule')}
		{@render error('time')}
		<p class="fixed">這期成功後就不再跑。</p>
	{/if}

	<label for="automation-max-runs">最大次數</label>
	<input id="automation-max-runs" name="maxRuns" type="text" inputmode="numeric" autocomplete="off" placeholder="不限次數" bind:value={maxRuns} aria-invalid={!!errors.maxRuns} aria-describedby={errors.maxRuns ? 'automation-max-runs-error' : undefined} />
	{#if errors.maxRuns}<p class="error" id="automation-max-runs-error" data-error="maxRuns">{errors.maxRuns}</p>{/if}

	<span class="label" id="automation-kind">這個任務是</span>
	<div class="seg" role="group" aria-labelledby="automation-kind">
		<button type="button" data-kind="command" aria-pressed={kind === 'command'} onclick={() => pickKind('command')}>跑一個指令</button>
		<button type="button" data-kind="agent" aria-pressed={kind === 'agent'} onclick={() => pickKind('agent')}>請 Agent 做</button>
	</div>
	{@render error('kind')}

	{#if kind === 'command'}
		<label for="automation-command">指令</label>
		<input id="automation-command" name="command" class="mono" type="text" bind:value={command} aria-invalid={!!errors.command} />
		{@render error('command')}
	{:else}
		<span class="label" id="automation-client">用哪一家</span>
		<div class="seg" role="group" aria-labelledby="automation-client">
			<button type="button" data-client="claude" aria-pressed={client === 'claude'} onclick={() => pickClient('claude')}>Claude</button>
			<button type="button" data-client="codex" aria-pressed={client === 'codex'} onclick={() => pickClient('codex')}>Codex</button>
			<button type="button" data-client="agy" aria-pressed={client === 'agy'} onclick={() => pickClient('agy')}>Antigravity</button>
		</div>
		{@render error('client')}
		<label for="automation-model">模型</label>
		<input id="automation-model" name="model" type="text" list="automation-models" autocomplete="off" placeholder={client === 'agy' ? '留空用預設模型' : undefined} bind:value={model} aria-invalid={!!errors.model} />
		{@render choices('automation-models', client)}
		{@render error('model')}
		<span class="label" id="automation-effort">強度</span>
		<div class="seg" role="group" aria-labelledby="automation-effort">
			{#each levels(client) as level (level)}
				<button type="button" data-effort={level ?? 'default'} aria-pressed={effort === level} onclick={() => (effort = level)}>{effortName(level)}</button>
			{/each}
		</div>
		{@render error('effort')}
	{/if}

	<label for="automation-folder">工作資料夾</label>
	<input id="automation-folder" name="folder" class="mono" type="text" placeholder="~/project" bind:value={folder} aria-invalid={!!errors.folder} />
	{@render error('folder')}

	{#if kind === 'agent'}
		<label for="automation-brief">任務說明檔（放在那個專案裡）</label>
		<input id="automation-brief" name="brief" class="mono" type="text" bind:value={brief} aria-invalid={!!errors.brief} />
		{@render error('brief')}
		<span class="label" id="automation-report">回報方式</span>
		<div class="seg" role="group" aria-labelledby="automation-report">
			<button type="button" data-report="oral" aria-pressed={report === 'oral'} onclick={() => (report = 'oral')}>口頭</button>
			<button type="button" data-report="demo" aria-pressed={report === 'demo'} onclick={() => (report = 'demo')}>DEMO 網頁</button>
		</div>
		{@render error('report')}
	{:else}
		<span class="label">固定檢查（便宜，不用 Agent）</span>
		{#each checks as check, index (index)}
			<div class="check" data-check={index}>
				<select aria-label="檢查什麼" value={check.type} onchange={(event) => (checks[index] = event.currentTarget.value === 'file' ? { type: 'file', path: '' } : { type: 'output', text: '' })}>
					<option value="file">檔案存在</option>
					<option value="output">輸出含某字</option>
				</select>
				{#if check.type === 'file'}
					<input class="mono" type="text" aria-label="檔案路徑" placeholder="backup/db.sql.gz" bind:value={check.path} />
				{:else}
					<input class="mono" type="text" aria-label="要找的字" placeholder="OK" bind:value={check.text} />
				{/if}
				<button type="button" class="icon" aria-label="拿掉這項檢查" onclick={() => checks.splice(index, 1)}><X size="1.1em" /></button>
			</div>
		{/each}
		<button type="button" class="more" onclick={() => checks.push({ type: 'file', path: '' })}><Plus size="1.1em" />加一項檢查</button>
		{@render error('checks')}
	{/if}

	<label for="automation-limit">最久跑多久（分鐘）</label>
	<input id="automation-limit" name="limitMinutes" class="clock" type="text" inputmode="numeric" bind:value={limitMinutes} aria-invalid={!!errors.limitMinutes} />
	{@render error('limitMinutes')}

	{#if kind === 'agent'}
		<label class="switch">
			<input type="checkbox" name="unattended" bind:checked={unattended} />
			開 LAT 主控，用無人模式跑
		</label>
		{#if unattended}
			<label for="automation-goal">這一輪的目標</label>
			<textarea id="automation-goal" name="goal" class="short" bind:value={goal} aria-invalid={!!errors.unattendedGoal}></textarea>
			{@render error('unattendedGoal')}
			<label for="automation-done">怎麼算做完（一行一條）</label>
			<textarea id="automation-done" name="done" class="tall" bind:value={doneText} aria-invalid={!!errors.unattendedDone}></textarea>
			{@render error('unattendedDone')}
			<fieldset class="scope">
				<legend class="label">參謀可以替你決定的事</legend>
				{#each SCOPE_KEYS as key (key)}
					<label class="tick"><input type="checkbox" name={key} bind:checked={scope[key]} /><span>{SCOPE_LABEL[key]}</span></label>
				{/each}
			</fieldset>
			<p class="fixed" data-stop>什麼時候停：額度用完，或跑滿 {hours}。</p>
		{/if}
	{/if}

	<label class="switch">
		<input type="checkbox" name="review" bind:checked={review} onchange={() => (reviewTouched = true)} />
		跑完後請 Agent 檢查
	</label>
	{#if review}
		<span class="label" id="automation-review-client">檢查用哪一家</span>
		<div class="seg" role="group" aria-labelledby="automation-review-client">
			<button type="button" data-review-client="claude" aria-pressed={reviewClient === 'claude'} onclick={() => pickReviewClient('claude')}>Claude</button>
			<button type="button" data-review-client="codex" aria-pressed={reviewClient === 'codex'} onclick={() => pickReviewClient('codex')}>Codex</button>
			<button type="button" data-review-client="agy" aria-pressed={reviewClient === 'agy'} onclick={() => pickReviewClient('agy')}>Antigravity</button>
		</div>
		{@render error('reviewClient')}
		<label for="automation-review-model">檢查用的模型</label>
		<input id="automation-review-model" name="reviewModel" type="text" list="automation-review-models" autocomplete="off" placeholder={reviewClient === 'agy' ? '留空用預設模型' : undefined} bind:value={reviewModel} aria-invalid={!!errors.reviewModel} />
		{@render choices('automation-review-models', reviewClient)}
		{@render error('reviewModel')}
		<span class="label" id="automation-review-effort">檢查的強度</span>
		<div class="seg" role="group" aria-labelledby="automation-review-effort">
			{#each levels(reviewClient) as level (level)}
				<button type="button" data-review-effort={level ?? 'default'} aria-pressed={reviewEffort === level} onclick={() => (reviewEffort = level)}>{effortName(level)}</button>
			{/each}
		</div>
		{@render error('reviewEffort')}
	{/if}
	<label for="automation-checklist">驗收清單（一行一條）</label>
	<textarea id="automation-checklist" name="checklist" bind:value={checklist} aria-invalid={!!errors.checklist}></textarea>
	{@render error('checklist')}

	<p class="hint">設定存在看板的設定資料夾，只記下各專案裡說明檔的位置。</p>
	{#if failure}<p class="error" role="alert">{failure}</p>{/if}
	<div class="actions">
		<button type="submit" class="primary" disabled={saving || preview.on}>儲存</button>
			<PreviewLock />
		<button type="button" onclick={oncancel}>取消</button>
	</div>
</form>
{/if}

<style>
	.form {
		display: flex;
		flex-direction: column;
		min-width: 0;
		line-height: 1.6;
		max-width: 46rem;
	}
	h2 {
		margin: 0 0 0.2rem;
		font-size: max(1.15rem, var(--min-font, 0px));
		overflow-wrap: anywhere;
	}
	label,
	.label {
		display: block;
		margin: 0.7rem 0 0.2rem;
		font-weight: 700;
	}
	input[type='text'],
	textarea {
		width: 100%;
		box-sizing: border-box;
	}
	input[type='text'],
	select {
		min-height: 44px;
		box-sizing: border-box;
	}
	textarea {
		min-height: 5.5rem;
		resize: vertical;
	}
	.mono {
		font-family: var(--mono);
	}
	.seg,
	.row,
	.actions {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 0.4rem 0.5rem;
	}
	/* The board's chosen and main buttons are 600, which Chinese fonts draw as 400 or 700. */
	button.primary,
	button[aria-pressed='true'] {
		font-weight: 700;
	}
	.seg button,
	.actions button,
	.more,
	.icon {
		min-height: 48px;
	}
	/* One-character choices (低/中/高) are still a finger wide. */
	.seg button {
		min-width: 48px;
	}
	.row {
		margin-top: 0.4rem;
	}
	.row input.num,
	input.minute {
		width: 4.5rem;
	}
	.row input.clock,
	input.clock {
		width: 7rem;
	}
	.row input.date {
		width: 9.5rem;
	}
	/* Every N days: one line of label and box pairs, each answer under its own box (#692 QA); on a
	   narrow column one pair a line, the boxes lined up. */
	.when {
		container-type: inline-size;
	}
	.row.fields {
		display: grid;
		grid-template-columns: repeat(7, auto) 1fr;
		justify-content: start;
		gap: 0.25rem 0.5rem;
	}
	.fields .at {
		display: contents;
	}
	.fields > :not(.error),
	.fields .at > * {
		grid-row: 1;
	}
	.fields .error {
		grid-row: 2;
		margin: 0;
	}
	.fields [data-error='everyDays'] {
		grid-column: 2 / -1;
	}
	.fields [data-error='startDate'] {
		grid-column: 5 / -1;
	}
	/* 天 and 起算日 side by side read as one word without a wider gap. */
	.fields .l-start {
		margin-inline-start: 0.5rem;
	}
	@container (width < 32rem) {
		.row.fields {
			grid-template-columns: auto auto auto 1fr;
		}
		.fields .l-start,
		.fields .l-time {
			grid-column: 1;
			margin: 0;
		}
		.fields .b-start,
		.fields .b-time {
			grid-column: 2 / -1;
			justify-self: start;
		}
		.fields [data-error='everyDays'] {
			grid-row: 2;
		}
		.fields .l-start,
		.fields .b-start {
			grid-row: 3;
		}
		.fields [data-error='startDate'] {
			grid-row: 4;
			grid-column: 2 / -1;
		}
		.fields .l-time,
		.fields .b-time {
			grid-row: 5;
		}
	}
	.at {
		display: inline-flex;
		align-items: center;
		gap: 0.5rem;
	}
	.fixed {
		margin: 0.4rem 0 0;
	}
	.check {
		display: flex;
		gap: 0.4rem;
		align-items: center;
		margin-bottom: 0.4rem;
		min-width: 0;
	}
	.check select {
		flex: none;
	}
	.check input {
		flex: 1;
		min-width: 0;
	}
	.icon {
		display: inline-flex;
		align-items: center;
		justify-content: center;
		min-width: 48px;
		padding: 0.4rem;
	}
	.more {
		display: inline-flex;
		align-items: center;
		gap: 0.3rem;
		align-self: flex-start;
	}
	.switch {
		display: flex;
		align-items: center;
		min-height: 44px;
		gap: 0.6rem;
		margin-top: 1rem;
	}
	.switch input,
	.tick input {
		width: 24px;
		height: 24px;
		flex: none;
	}
	/* The goal and done boxes grow with what is typed, so nothing hides behind a scroll on a phone. */
	textarea.short,
	textarea.tall {
		field-sizing: content;
	}
	textarea.short {
		min-height: 4.5rem;
	}
	textarea.tall {
		min-height: 8.5rem;
	}
	.scope {
		margin: 0.7rem 0 0;
		padding: 0;
		border: 0;
		min-width: 0;
	}
	.scope legend {
		margin: 0 0 0.2rem;
		padding: 0;
	}
	.tick {
		display: flex;
		align-items: center;
		min-height: 44px;
		gap: 0.6rem;
		margin: 0;
		font-weight: 400;
	}
	.hint {
		margin: 0.8rem 0 0;
		color: var(--muted);
	}
	.error {
		margin: 0.25rem 0 0;
		color: var(--danger);
		font-weight: 700;
	}
	[aria-invalid='true'] {
		border-color: var(--danger);
		border-width: 2px;
	}
	.actions {
		margin-top: 0.8rem;
	}
	.form[data-saved] {
		gap: 0.6rem;
	}
	.saved {
		margin: 0;
		font-weight: 700;
	}
</style>
