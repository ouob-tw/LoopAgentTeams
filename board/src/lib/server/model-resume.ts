// Resolve a conversation's requested pair from the same sent log used by the model picker.
import { fixedModel, modelArgs, type CurrentSettings, type ModelChoice } from '../board/models.ts';
import type { BoardConfig } from './config.ts';
import { readCurrent, readLaunchArgs } from './helper.ts';
import { listHerdrAgents, readScreen } from './herdr.ts';
import { nativeComposerEmpty, nativePaneSettings, type NativeClient } from './native-model-screen.ts';
import { appendTo, peerRecords, readLines } from './sent-log.ts';
import { appendStep, switchesOf } from './switch-record.ts';
import { wakesOf } from './wake-record.ts';

const receiptTime = (entry: { nativeAt?: string; nativeFinishedAt?: string; time: string }) =>
	entry.nativeAt ?? entry.nativeFinishedAt ?? entry.time;

type ProcessIdentity = { pid: number; ticks: number };

export function recordedModelChoice(config: BoardConfig, client: NativeClient, sessionId: string, runs?: ProcessIdentity[]) {
	const now = config.now();
	const own = readLines(config.stateDir, now);
	const lines = runs ? own : [...own, ...peerRecords(config).lines()]
		.sort((left, right) => Date.parse(left.time) - Date.parse(right.time));
	const wakes = wakesOf(lines, now, config.launchWaitMs);
	const receipts = switchesOf(lines, wakes).filter((entry) => {
		if (entry.controllerId !== sessionId || entry.client !== client) return false;
		if (runs && (entry.state !== 'done' || entry.nativeRuns?.length !== runs.length ||
			!runs.every((run) => entry.nativeRuns!.some((seen) => seen.pid === run.pid && seen.ticks === run.ticks)))) return false;
		return entry.nativePair ? entry.state === 'sent' || entry.state === 'done' :
			entry.route === 'in-place' && entry.state === 'done' && !entry.to.model && !!entry.to.effort;
	})
		.sort((left, right) => Date.parse(left.nativeAt ?? left.time) - Date.parse(right.nativeAt ?? right.time));
	const latest = receipts.at(-1);
	if (!latest) return null;
	// A successful effort-only operation says nothing about the model when there was no
	// model on screen. Keep the previous verified model and its own evidence time.
	const modelReceipt = latest.nativePair ? latest : receipts.findLast((entry) => entry.state === 'done' && entry.nativePair);
	return {
		pair: { model: modelReceipt?.nativePair?.model ?? null, effort: latest.nativePair?.effort ?? latest.to.effort },
		time: receiptTime(latest), modelTime: modelReceipt ? receiptTime(modelReceipt) : null,
		switchId: latest.id, pending: latest.state === 'sent'
	};
}

export function resolveModelChoice(
	recorded: ReturnType<typeof recordedModelChoice>,
	current: CurrentSettings | null,
	choice?: ModelChoice,
	live?: ModelChoice | null,
	fallback?: ModelChoice
): ModelChoice {
	const resolve = (field: 'model' | 'effort', receiptAt?: string | null) => {
		const selected = choice?.[field] ?? live?.[field];
		if (selected) return selected;
		const saved = recorded?.pair[field];
		const turn = current?.[field];
		if (!saved || !turn || saved === turn) return saved ?? turn ?? fallback?.[field] ?? null;
		const savedAt = Date.parse(receiptAt ?? '');
		const turnAt = Date.parse(current?.time ?? '');
		if (turnAt > savedAt) return turn;
		return savedAt > turnAt ? saved : null;
	};
	return { model: resolve('model', recorded?.modelTime), effort: resolve('effort', recorded?.time) };
}

export function nativePairArgs(client: NativeClient, pair: ModelChoice, oldArgs: string[]): string[] {
	if (client === 'codex' && pair.model && fixedModel(oldArgs))
		return ['--model', pair.model, ...modelArgs(client, { model: null, effort: pair.effort })];
	return modelArgs(client, pair);
}

export function pairForSwitch(
	config: BoardConfig, client: NativeClient, sessionId: string, current: CurrentSettings | null, choice: ModelChoice,
	live: ModelChoice | null, runs: ProcessIdentity[]
) {
	// Claude operates on effort directly. A visible model may label the receipt, but no
	// inferred model is needed to apply or confirm the operation.
	const directEffort = client === 'claude' && !choice.model && !!choice.effort;
	const recorded = directEffort ? null : recordedModelChoice(config, client, sessionId, runs);
	const { model, effort } = resolveModelChoice(recorded, directEffort ? null : current, choice, live);
	return effort && (model || directEffort) ? { model, effort } : null;
}

function settingsInArgs(client: NativeClient, args: string[]): CurrentSettings {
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

export async function pairForResume(
	config: BoardConfig, client: string, sessionId: string, choice?: ModelChoice, stored?: () => Promise<string[] | null>,
	includeNativeOnly = false, live?: ModelChoice | null
) {
	if (client !== 'claude' && client !== 'codex') return null;
	const recorded = recordedModelChoice(config, client, sessionId);
	if (!recorded && !includeNativeOnly && !choice?.model && !choice?.effort) return null;
	const current = await readCurrent(config, client, sessionId);
	let pair = resolveModelChoice(recorded, current, choice, live);
	if ((!pair.model || !pair.effort) && stored) {
		const remembered = settingsInArgs(client, await stored() ?? []);
		pair = resolveModelChoice(recorded, current, choice, live, remembered);
	}
	return pair.effort && (pair.model || (recorded && !recorded.pending)) ? { client: client as NativeClient, pair, recorded } : null;
}

export async function observeNativeChoice(config: BoardConfig, sessionId: string): Promise<void> {
	for (const client of ['claude', 'codex'] as const) {
		try {
			const expected = recordedModelChoice(config, client, sessionId);
			if (!expected?.pending) continue;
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
	return 'text' in screen && nativeComposerEmpty(client, screen.text) ? nativePaneSettings(client, screen.text) : null;
}

export async function copyResumeCommand(
	config: BoardConfig, client: string, sessionId: string, stored: () => Promise<string[] | null>, pane?: string | null
): Promise<string | undefined> {
	try {
		let saved: Promise<string[] | null> | undefined;
		const remembered = () => saved ??= stored();
		const live = pane && (client === 'claude' || client === 'codex') ? await liveResumeSettings(config, client, sessionId, pane) : null;
		const resume = await pairForResume(config, client, sessionId, undefined, remembered, true, live);
		if (!resume) return undefined;
		const old = client === 'codex' ? await readLaunchArgs(config, sessionId) : null;
		const inherited = client === 'codex' ? await remembered() : null;
		const args = nativePairArgs(resume.client, resume.pair, [...(old?.ok ? old.args : []), ...(inherited ?? [])]);
		return ['hcom', 'r', sessionId, '--go', ...args].map(quote).join(' ');
	} catch {
		return undefined;
	}
}
