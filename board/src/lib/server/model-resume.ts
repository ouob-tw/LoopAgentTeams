// Resolve a conversation's requested pair from the same sent log used by the model picker.
import { fixedModel, modelArgs, type CurrentSettings, type ModelChoice, type NativeModelPair } from '../board/models.ts';
import type { BoardConfig } from './config.ts';
import { readCurrent, readLaunchArgs } from './helper.ts';
import type { NativeClient } from './native-model-screen.ts';
import { appendTo, peerRecords, readLines } from './sent-log.ts';
import { appendStep, switchesOf } from './switch-record.ts';
import { wakesOf } from './wake-record.ts';

const receiptTime = (entry: { nativeAt?: string; nativeFinishedAt?: string; time: string }) =>
	entry.nativeAt ?? entry.nativeFinishedAt ?? entry.time;

export function recordedModelChoice(config: BoardConfig, client: NativeClient, sessionId: string) {
	const now = config.now();
	const lines = [...readLines(config.stateDir, now), ...peerRecords(config).lines()]
		.sort((left, right) => Date.parse(left.time) - Date.parse(right.time));
	const wakes = wakesOf(lines, now, config.launchWaitMs);
	const receipts = switchesOf(lines, wakes).filter((entry) => entry.controllerId === sessionId && entry.client === client &&
		(entry.nativePair ? entry.state === 'sent' || entry.state === 'done' :
			entry.route === 'in-place' && entry.state === 'done' && !entry.to.model && entry.to.effort))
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

export function effectiveModelPair(
	recorded: ReturnType<typeof recordedModelChoice>,
	current: (Pick<CurrentSettings, 'model' | 'effort'> & { time?: CurrentSettings['time'] }) | null,
	choice?: ModelChoice,
	fallback?: ModelChoice
): NativeModelPair | null {
	const newer = (time?: string | null) => Date.parse(current?.time ?? '') > Date.parse(time ?? '');
	const model = choice?.model ?? (newer(recorded?.modelTime) ? current?.model : recorded?.pair.model) ??
		current?.model ?? recorded?.pair.model ?? fallback?.model;
	const effort = choice?.effort ?? (newer(recorded?.time) ? current?.effort : recorded?.pair.effort) ??
		current?.effort ?? recorded?.pair.effort ?? fallback?.effort;
	return model && effort ? { model, effort } : null;
}

export function nativePairArgs(client: NativeClient, pair: ModelChoice, oldArgs: string[]): string[] {
	if (client === 'codex' && pair.model && fixedModel(oldArgs))
		return ['--model', pair.model, ...modelArgs(client, { model: null, effort: pair.effort })];
	return modelArgs(client, pair);
}

export function pairForSwitch(
	config: BoardConfig, client: NativeClient, sessionId: string, current: CurrentSettings | null, choice: ModelChoice,
	live: Pick<CurrentSettings, 'model' | 'effort'> | null, runs: { pid: number; ticks: number }[]
) {
	// Claude operates on effort directly. A visible model may label the receipt, but no
	// inferred model is needed to apply or confirm the operation.
	if (client === 'claude' && !choice.model && choice.effort)
		return { model: live?.model ?? null, effort: choice.effort };
	const now = config.now();
	const lines = readLines(config.stateDir, now);
	const latest = switchesOf(lines, wakesOf(lines, now, config.launchWaitMs))
		.filter((entry) => entry.controllerId === sessionId && entry.client === client && entry.nativePair &&
			(entry.state === 'done' || entry.state === 'sent'))
		.sort((left, right) => Date.parse(left.nativeFinishedAt ?? left.time) - Date.parse(right.nativeFinishedAt ?? right.time)).at(-1);
	const proved = latest?.state === 'done' && latest.nativeRuns?.length === runs.length &&
		runs.every((run) => latest.nativeRuns!.some((seen) => seen.pid === run.pid && seen.ticks === run.ticks))
		? latest.nativePair ?? null : null;
	const observed = (field: 'model' | 'effort') => {
		const shown = live?.[field];
		const saved = proved?.[field];
		const turn = current?.[field];
		if (shown) return shown;
		if (!saved || !turn || saved === turn) return saved ?? turn ?? null;
		const savedAt = Date.parse(latest?.nativeFinishedAt ?? latest?.time ?? '');
		const turnAt = Date.parse(current?.time ?? '');
		if (turnAt > savedAt) return turn;
		return savedAt > turnAt ? saved : null;
	};
	const model = choice.model ?? observed('model');
	const effort = choice.effort ?? observed('effort');
	return model && effort ? { model, effort } : null;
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
	config: BoardConfig, client: string, sessionId: string, choice?: ModelChoice, stored?: () => Promise<string[] | null>, includeNativeOnly = false
) {
	if (client !== 'claude' && client !== 'codex') return null;
	const recorded = recordedModelChoice(config, client, sessionId);
	if (!recorded && !includeNativeOnly && !choice?.model && !choice?.effort) return null;
	const current = await readCurrent(config, client, sessionId);
	let pair: ModelChoice | null = effectiveModelPair(recorded, current, choice);
	if (!pair && stored) {
		const remembered = settingsInArgs(client, await stored() ?? []);
		pair = effectiveModelPair(recorded, current, choice, remembered);
	}
	if (!pair && recorded && !recorded.pending && recorded.pair.effort) {
		const newer = current?.effort && Date.parse(current.time ?? '') > Date.parse(recorded.time);
		pair = { model: null, effort: choice?.effort ?? (newer ? current.effort : recorded.pair.effort) };
	}
	return pair && { client: client as NativeClient, pair, recorded };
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

export async function copyResumeCommand(config: BoardConfig, client: string, sessionId: string, stored: () => Promise<string[] | null>): Promise<string | undefined> {
	try {
		let saved: Promise<string[] | null> | undefined;
		const remembered = () => saved ??= stored();
		const resume = await pairForResume(config, client, sessionId, undefined, remembered, true);
		if (!resume) return undefined;
		const old = client === 'codex' ? await readLaunchArgs(config, sessionId) : null;
		const inherited = client === 'codex' ? await remembered() : null;
		const args = nativePairArgs(resume.client, resume.pair, [...(old?.ok ? old.args : []), ...(inherited ?? [])]);
		return ['hcom', 'r', sessionId, '--go', ...args].map(quote).join(' ');
	} catch {
		return undefined;
	}
}
