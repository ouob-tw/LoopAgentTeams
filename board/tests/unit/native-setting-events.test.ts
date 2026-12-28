import { expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { lastApplied, modelShort, switchCheck, type ModelChoice } from '../../src/lib/board/models.ts';
import { loadConfig } from '../../src/lib/server/config.ts';
import { nativePairArgs, pairForSwitch, planNativeResume, recordedModelChoice, resolveModelChoice, type NativeLaunchBaseline } from '../../src/lib/server/model-resume.ts';
import { nativePaneEvidence, type NativeClient } from '../../src/lib/server/native-model-screen.ts';
import { appendSent, readLines } from '../../src/lib/server/sent-log.ts';
import { wakesOf } from '../../src/lib/server/wake-record.ts';

const actions = ['model', 'effort', 'pair'] as const;
const orders = actions.flatMap((first) => actions.filter((second) => second !== first).flatMap((second) =>
	[[first, second], [first, second, actions.find((third) => third !== first && third !== second)!]]));
const events = ['manual model', 'manual effort', 'wake', 'reopen'] as const;
const border = '─'.repeat(46);
const birth = { pid: 100, ticks: 100 };

function manualScreen(client: NativeClient, before: ModelChoice, after: ModelChoice, event: string, footer: boolean) {
	const status = footer ? ['  ' + modelShort(before.model!) + ' ' + before.effort + ' · /project'] : [];
	if (client === 'codex') return [
		`• Model changed to ${after.model} ${after.effort} for this`, 'session only',
		border, '›', border, ...status, '  ? for shortcuts'
	].join('\n');
	const result = event === 'manual model'
		? [`❯ /model ${after.model}`, `  ⎿ Set model to ${modelShort(after.model!)} and saved`, '     as your default']
		: ['❯ /effort', `  ⎿ Set effort level to ${after.effort} (this session`, '     only): Applied'];
	return [...result, border, '❯', border, ...status, '  ⏵⏵ auto mode on'].join('\n');
}

for (const client of ['claude', 'codex'] as const) for (const footer of [true, false]) for (const event of events) {
	test(`${client}: ${event} at every order position, settings footer ${footer}`, () => {
		const models = client === 'claude' ? ['claude-haiku-5-5', 'claude-sonnet-5-6', 'claude-opus-5-6'] :
			['gpt-6.1-sol', 'gpt-6.1-terra', 'gpt-6-astra'];
		for (const order of orders) for (let position = 0; position <= order.length; position++) {
			const stateDir = mkdtempSync(join(tmpdir(), 'lat-setting-order-'));
			const config = loadConfig({ ...process.env, LAT_BOARD_STATE_DIR: stateDir, LAT_BOARD_PEER_STATE_DIR: join(stateDir, 'peer') });
			const levels = ['low', 'medium', 'high'];
			const current = { model: models[0], effort: levels[0], time: new Date(config.now() - 10_000).toISOString() };
			let actual: { model: string; effort: string } = current;
			let serial = 0;
			const time = () => new Date(Date.parse(current.time) + ++serial * 20).toISOString();
			const copied = (live: ReturnType<typeof nativePaneEvidence>) =>
				resolveModelChoice(recordedModelChoice(config, client, 'session'), current, undefined, live);
			const assertCopy = (live: ReturnType<typeof nativePaneEvidence>) => {
				expect(copied(live)).toEqual(actual);
				expect(nativePairArgs(client, copied(live), [])).toEqual(client === 'claude'
					? ['--model', actual.model!, '--effort', actual.effort!]
					: ['-c', `model="${actual.model}"`, '-c', `model_reasoning_effort="${actual.effort}"`]);
			};
			try {
				for (let index = 0; index <= order.length; index++) {
					let live: ReturnType<typeof nativePaneEvidence> = footer ? [{ model: actual.model, effort: actual.effort }] : [];
					if (index === position) {
						const before = actual;
						actual = {
							model: event === 'manual effort' ? actual.model : models[(models.indexOf(actual.model!) + 1) % 3],
							effort: event === 'manual model' ? actual.effort : levels[(levels.indexOf(actual.effort!) + 1) % 3]
						};
						if (event === 'wake' || event === 'reopen') {
							appendSent(stateDir, { kind: 'wake', id: event, time: time(), controllerId: 'session', hcomName: 'agent',
								text: '', route: 'resume', herdrWorkspace: null, herdrWorkspaceLabel: null, workspaceCreated: false,
								resumedName: null, pane: null, extraArgs: [], outcome: 'pending', error: null, resumeClient: client,
								nativeSettings: { pair: actual, time: time() } });
							if (event === 'wake') appendSent(stateDir, { kind: 'resume-result', wakeId: event,
								outcome: 'started', time: time(), error: null, resumedName: null, pane: null });
							else appendSent(stateDir, { kind: 'resume-closed', wakeId: event, result: 'succeeded', time: time() });
							live = [];
						} else live = nativePaneEvidence(client, manualScreen(client, before, actual, event, footer));
						assertCopy(live);
					}
					if (index === order.length) break;
					const action = order[index];
					const change = {
						model: action === 'effort' ? null : models[(models.indexOf(actual.model!) + 1) % 3],
						effort: action === 'model' ? null : levels[(levels.indexOf(actual.effort!) + 1) % 3]
					};
					const pair = pairForSwitch(config, client, 'session', current, change, live, [birth])!;
					actual = { model: change.model ?? actual.model, effort: change.effort ?? actual.effort };
					const partial = client === 'claude' && action === 'effort' && !live.some((item) => item.model);
					expect(pair).toEqual({ model: partial ? null : actual.model, effort: actual.effort });
					const id = `switch-${index}`;
					appendSent(stateDir, { kind: 'switch', id, time: time(), controllerId: 'session', hcomName: 'agent', client,
						from: null, to: change, route: 'in-place', state: 'done', error: null, pane: 'test-pane',
						nativePair: pair.model ? { model: pair.model, effort: pair.effort } : undefined, nativeRuns: [birth] });
					assertCopy([]);
				}
			} finally {
				rmSync(stateDir, { recursive: true, force: true });
			}
		}
	});
}

for (const client of ['claude', 'codex'] as const) {
	test(`${client}: launch flags and board choices, before and after a confirming turn`, async () => {
		const model = client === 'claude' ? 'claude-haiku-5-5' : 'gpt-6.1-terra';
		const previousModel = client === 'claude' ? 'claude-sonnet-5-6' : 'gpt-6.1-sol';
		const switched = { model, effort: 'medium' };
		for (const baselineKind of ['equal', 'different', 'none'] as const) {
			for (const turnAfter of [false, true]) {
				for (const outcome of ['abandoned', 'failed', 'applied'] as const) {
					const dir = mkdtempSync(join(tmpdir(), 'lat-restore-order-'));
					const config = loadConfig({
						LAT_BOARD_STATE_DIR: dir,
						LAT_BOARD_HELPER_COMMAND: JSON.stringify([process.execPath, join(import.meta.dir, '../fake-helper.mjs'), dir])
					});
					const now = config.now();
					const time = (offset: number) => new Date(now + offset).toISOString();
					const baseline: NativeLaunchBaseline = {
						at: now - 5_000,
						args: nativePairArgs(client, {
							model: baselineKind === 'equal' ? model : baselineKind === 'different' ? previousModel : null,
							effort: baselineKind === 'equal' ? 'medium' : baselineKind === 'different' ? 'low' : null
						}, [])
					};
					try {
						const session = 'session';
						const common = { controllerId: session, hcomName: 'agent', client };
						const older = { model: previousModel, effort: 'low' };
						mkdirSync(join(dir, 'transcripts'));
						writeFileSync(join(dir, 'helper.json'), '{}');
						writeFileSync(join(dir, 'transcripts', session + '.jsonl'), '');
						writeFileSync(join(dir, 'transcripts', session + '.current.json'), JSON.stringify({
							...(turnAfter ? switched : older), time: time(turnAfter ? -3_000 : -4_500)
						}));
						appendSent(dir, { ...common, kind: 'switch', id: 'before-launch', time: time(-6_000), from: null,
							to: older, nativePair: older, route: 'in-place', state: 'done', error: null, pane: null });
						// A board change before this launch cannot add an override even if it differs.
						const before = await planNativeResume(config, client, session, async () => baseline);
						expect(before?.args).toEqual([]);

						appendSent(dir, { ...common, kind: 'switch', id: 'board-switch', time: time(-4_000), from: null,
							to: switched, nativePair: switched, route: 'in-place', state: 'sent', error: null, pane: null });
						appendSent(dir, { kind: 'switch-step', switchId: 'board-switch',
							state: 'done', time: time(turnAfter ? -3_000 : -4_000) });
						const wakeChoice = { model: null, effort: 'high' };
						appendSent(dir, { ...common, kind: 'wake', id: 'wake', time: time(-2_000), choice: wakeChoice,
							route: 'resume', text: '', herdrWorkspace: null, herdrWorkspaceLabel: null, workspaceCreated: false,
							resumedName: null, pane: null, extraArgs: [], outcome: 'pending', error: null, resumeClient: client,
							nativeSettings: { time: time(-2_000), pair: wakeChoice } });
						appendSent(dir, { kind: 'resume-result', wakeId: 'wake', time: time(-1_500),
							outcome: outcome === 'failed' ? 'failed' : 'started', error: null, resumedName: null, pane: null });
						if (outcome !== 'failed') appendSent(dir, { kind: 'resume-closed', wakeId: 'wake',
							time: time(-1_000), result: outcome === 'applied' ? 'succeeded' : 'abandoned' });

						const kept = outcome === 'applied' ? 'high' : 'medium';
						const expected = {
							model: baselineKind === 'equal' ? null : model,
							effort: baselineKind === 'equal' && kept === 'medium' ? null : kept
						};
						const resume = await planNativeResume(config, client, session, async () => baseline, [], undefined, null);
						expect(resume?.resolved.pair).toEqual(expected);
						expect(resume?.args).toEqual(nativePairArgs(client, expected, baseline.args));
						const wakes = wakesOf(readLines(dir, now), now, config.launchWaitMs);
						const applied = lastApplied(wakes);
						expect(applied?.to.effort ?? null).toBe(outcome === 'applied' ? 'high' : null);
						expect(switchCheck(applied, { model, effort: kept, time: time(-500) })).toBe(outcome === 'applied' ? 'took' : null);
					} finally {
						rmSync(dir, { recursive: true, force: true });
					}
				}
			}
		}
	});
}
