// Resolve a conversation's requested pair from the same sent log used by the model picker.
import { fixedModel, modelArgs, type CurrentSettings, type ModelChoice } from '../board/models.ts';
import { wakeSettingsApplied } from '../board/wake.ts';
import type { BoardConfig } from './config.ts';
import { readCurrent } from './helper.ts';
import { listHerdrAgents, readScreen } from './herdr.ts';
import { nativeComposerEmpty, nativePaneEvidence, type NativeClient, type NativePaneChoice } from './native-model-screen.ts';
import { appendTo, peerRecords, readLines } from './sent-log.ts';
import { appendStep, switchesOf } from './switch-record.ts';
import { wakesOf } from './wake-record.ts';

const receiptTime = (entry: { nativeAt?: string; nativeFinishedAt?: string; time: string }) =>
	entry.nativeAt ?? entry.nativeFinishedAt ?? entry.time;

type ProcessIdentity = { pid: number; ticks: number };
type SettingEvent = {
	order: string;
	time: string;
	pair: ModelChoice;
	switchId?: string;
	pending?: boolean;
	unprovenModel?: true;
};

export function recordedModelChoice(config: BoardConfig, client: NativeClient, sessionId: string, runs?: ProcessIdentity[]) {
	const now = config.now();
	const own = readLines(config.stateDir, now);
	const lines = runs ? own : [...own, ...peerRecords(config).lines()]
		.sort((left, right) => Date.parse(left.time) - Date.parse(right.time));
	const wakes = wakesOf(lines, now, config.launchWaitMs);
	const receipts: SettingEvent[] = switchesOf(lines, wakes).filter((entry) => {
		if (entry.controllerId !== sessionId || entry.client !== client) return false;
		if (runs && (entry.state !== 'done' || entry.nativeRuns?.length !== runs.length ||
			!runs.every((run) => entry.nativeRuns!.some((seen) => seen.pid === run.pid && seen.ticks === run.ticks)))) return false;
		return entry.nativePair ? entry.state === 'sent' || entry.state === 'done' :
			entry.route === 'in-place' && entry.state === 'done' && !entry.to.model && !!entry.to.effort;
	}).map((entry) => ({
		order: entry.nativeAt ?? entry.time,
		time: receiptTime(entry),
		pair: entry.nativePair ?? { model: null, effort: entry.to.effort },
		switchId: entry.id,
		pending: entry.state === 'sent',
		unprovenModel: entry.nativePair ? undefined : entry.nativeModelUnproven
	}));
	for (const line of lines)
		if (line.kind === 'native-resume-settings' && line.client === client && line.sessionId === sessionId)
			receipts.push({ order: line.time, time: line.time, pair: line.pair });
	for (const wake of wakes)
		if (wake.controllerId === sessionId && wake.resumeClient === client && wake.nativeSettings &&
			wakeSettingsApplied(wake))
			receipts.push({ order: wake.nativeSettings.time, time: wake.nativeSettings.time, pair: wake.nativeSettings.pair });
	receipts.sort((left, right) => Date.parse(left.order) - Date.parse(right.order));
	const latest = receipts.at(-1);
	if (!latest) return null;
	return {
		events: receipts.filter((event) => !event.pending || event === latest),
		pair: latest.pair,
		time: latest.time, switchId: latest.switchId, pending: !!latest.pending,
		nativeSwitch: receipts.some((event) => !!event.switchId)
	};
}

export function resolveModelChoice(
	recorded: ReturnType<typeof recordedModelChoice>,
	current: CurrentSettings | null,
	choice?: ModelChoice,
	live?: readonly NativePaneChoice[] | null,
	fallback?: ModelChoice
): ModelChoice {
	const events = [
		...(recorded?.events ?? []).map((event) => ({ time: event.time,
			fields: { ...event.pair, unprovenModel: event.unprovenModel } as NativePaneChoice, turn: false })),
		...(current ? [{ time: current.time, fields: current as NativePaneChoice, turn: true }] : []),
		...(live ?? []).map((fields) => ({ time: null, fields, turn: false })),
		...(choice ? [{ time: null, fields: choice as NativePaneChoice, turn: false }] : [])
	];
	const resolved: ModelChoice = { model: null, effort: null };
	for (const field of ['model', 'effort'] as const) {
		let receiptAt: string | null = null;
		let hasEvidence = false;
		for (const event of events) {
			const value = event.fields[field];
			const unknown = field === 'model' ? event.fields.unprovenModel : event.fields.unprovenEffort;
			if (!value && !unknown) continue;
			if (event.turn && hasEvidence && value !== resolved[field]) {
				const seenAt = Date.parse(receiptAt ?? '');
				const turnAt = Date.parse(event.time ?? '');
				if (!(turnAt > seenAt)) {
					if (!(seenAt > turnAt)) resolved[field] = null;
					continue;
				}
			}
			hasEvidence = true;
			receiptAt = event.time;
			resolved[field] = value;
		}
		if (!hasEvidence) resolved[field] = fallback?.[field] ?? null;
	}
	return resolved;
}

export function nativePairArgs(client: NativeClient, pair: ModelChoice, oldArgs: string[]): string[] {
	if (client === 'codex' && pair.model && fixedModel(oldArgs))
		return ['--model', pair.model, ...modelArgs(client, { model: null, effort: pair.effort })];
	return modelArgs(client, pair);
}

export function pairForSwitch(
	config: BoardConfig, client: NativeClient, sessionId: string, current: CurrentSettings | null, choice: ModelChoice,
	live: readonly NativePaneChoice[], runs: ProcessIdentity[]
) {
	// Claude operates on effort directly. A visible model may label the receipt, but no
	// inferred model is needed to apply or confirm the operation.
	const directEffort = client === 'claude' && !choice.model && !!choice.effort;
	const recorded = directEffort ? null : recordedModelChoice(config, client, sessionId, runs);
	const { model, effort } = resolveModelChoice(recorded, directEffort ? null : current, choice, live);
	return effort && (model || directEffort) ?
		{ model, effort, ...(!model && live.some((event) => event.unprovenModel) && { unprovenModel: true as const }) } : null;
}

export function settingsInArgs(client: NativeClient, args: string[]): CurrentSettings {
	let model: string | null = null;
	let effort: string | null = null;
	let fixed: string | null = null;
	for (let index = 0; index < args.length; index++) {
		const arg = args[index];
		if (arg === '--') break;
		if (arg === '--model' || arg === '-m') fixed = args[++index] ?? null;
		else if (arg.startsWith('--model=')) fixed = arg.slice('--model='.length);
		else if (arg === '--effort') effort = args[++index] ?? null;
		else if (arg.startsWith('--effort=')) effort = arg.slice('--effort='.length);
		else if (client === 'codex' && (arg === '-c' || arg === '--config' || arg.startsWith('--config='))) {
			const setting = arg.startsWith('--config=') ? arg.slice('--config='.length) : args[++index];
			const match = /^(model|model_reasoning_effort)=("[a-z0-9._-]+"|[a-z0-9._-]+)$/i.exec(setting ?? '');
			if (match?.[1] === 'model') model = match[2].replaceAll('"', '');
			if (match?.[1] === 'model_reasoning_effort') effort = match[2].replaceAll('"', '');
		}
	}
	return { model: fixed ?? model, effort, time: null };
}

export type NativeLaunchBaseline = { args: string[]; at: number | null };

export function resumeOverrides(
	client: NativeClient, recorded: ReturnType<typeof recordedModelChoice>, baseline: NativeLaunchBaseline | null,
	current: CurrentSettings | null
): ModelChoice {
	const saved = settingsInArgs(client, baseline?.args ?? []);
	const launchedAt = baseline?.at;
	const sinceLaunch = recorded && {
		...recorded,
		events: launchedAt == null ? recorded.events : recorded.events.filter((event) => Date.parse(event.order) >= launchedAt)
	};
	const chosen = resolveModelChoice(sinceLaunch, null);
	const resolved = resolveModelChoice(sinceLaunch, current);
	return {
		model: chosen.model && resolved.model !== saved.model ? resolved.model : null,
		effort: chosen.effort && resolved.effort !== saved.effort ? resolved.effort : null
	};
}

/** Both the dispatched resume and its copy use the same client overrides. */
export async function planNativeResume(
	config: BoardConfig, client: string, sessionId: string, baseline: () => Promise<NativeLaunchBaseline | null>,
	extraArgs: string[] = [], choice?: ModelChoice, live?: readonly NativePaneChoice[] | null
) {
	if (client !== 'claude' && client !== 'codex') return null;
	const recorded = recordedModelChoice(config, client, sessionId);
	const explicit = !!(choice?.model || choice?.effort);
	const snapshot = live !== undefined;
	if (!recorded && !explicit && !snapshot) return null;
	const [launch, current] = await Promise.all([
		baseline(),
		readCurrent(config, client, sessionId)
	]);
	const args = [...(launch?.args ?? []), ...extraArgs];
	const saved = settingsInArgs(client, args);
	const pair = explicit ? resolveModelChoice(recorded, current, choice, null, saved) : resumeOverrides(client, recorded, launch, current);
	const currentSettings = snapshot ? resolveModelChoice(recorded, current, undefined, live, saved) : undefined;
	return { resolved: { client: client as NativeClient, pair, recorded }, args: nativePairArgs(client, pair, args), currentSettings };
}

export async function observeNativeChoice(config: BoardConfig, sessionId: string): Promise<void> {
	for (const client of ['claude', 'codex'] as const) {
		try {
			const expected = recordedModelChoice(config, client, sessionId);
			if (!expected?.pending || !expected.switchId) continue;
			const current = await readCurrent(config, client, sessionId);
			if (!current?.time || Date.parse(current.time) <= Date.parse(expected.time) ||
				current.model !== expected.pair.model || current.effort !== expected.pair.effort) continue;
			const last = recordedModelChoice(config, client, sessionId);
			if (last?.pending && last.switchId === expected.switchId && last.time === expected.time)
				appendStep(appendTo(config.stateDir), expected.switchId, { state: 'done', error: null }, Date.parse(current.time));
		} catch { /* The observed state remains pending if its evidence cannot be read or written. */ }
	}
}

const quote = (word: string) => /^[\w./-]+$/.test(word) ? word : `'${word.replaceAll("'", "'\\''")}'`;

async function liveResumeSettings(config: BoardConfig, client: NativeClient, sessionId: string, pane: string) {
	const listing = await listHerdrAgents(config);
	if (!listing.ok) return null;
	const sessions = listing.agents.filter((agent) => agent.sessionId === sessionId);
	if (sessions.length !== 1 || sessions[0].pane !== pane || sessions[0].client !== client) return null;
	const screen = await readScreen(config, pane, 'recent', 40, 'ansi');
	return 'text' in screen && nativeComposerEmpty(client, screen.text) ? nativePaneEvidence(client, screen.text) : null;
}

export async function nativeResumeSnapshot(
	config: BoardConfig, client: string, sessionId: string, stored: () => Promise<NativeLaunchBaseline | null>, pane?: string | null
): Promise<{ resumeCommand?: string; currentSettings?: ModelChoice }> {
	try {
		const live = pane && (client === 'claude' || client === 'codex') ? await liveResumeSettings(config, client, sessionId, pane) : null;
		const resume = await planNativeResume(config, client, sessionId, stored, [], undefined, live);
		if (!resume?.currentSettings || (!resume.currentSettings.model && !resume.currentSettings.effort)) return {};
		return { resumeCommand: ['hcom', 'r', sessionId, '--go', ...resume.args].map(quote).join(' '), currentSettings: resume.currentSettings };
	} catch {
		return {};
	}
}
