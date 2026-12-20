// agy (Antigravity CLI) on the board (#944): its folder trust, model list and arguments, and its
// conversation record. Temp files only, never the real ~/.gemini.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { createFolderTrust } from '../../src/lib/server/folder-trust.ts';
import { AGY_OUTSIDE_HOME_REASON, ensureFolderTrust, scanExtras, TrustConfirmations } from '../../src/lib/server/trust-gate.ts';
import { agyDisplayNames, agyFamilies } from '../../src/lib/server/agy-models.ts';
import { agyItems, agyModelParts, commandSummary, readAgyTranscript, urlSummary } from '../../src/lib/server/agy-transcript.ts';
import { DEFAULT_MODEL_OPTIONS, modelArgs, offered } from '../../src/lib/board/models.ts';
import { AGY_NO_LAT_REASON, clientLabel, isLatClient, isSwitchClient, LAUNCH_CLIENTS } from '../../src/lib/board/launch.ts';

let root: string;
let home: string;
let agy: string;
let work: string;
const files = () => ({ claude: join(root, 'claude.json'), codex: join(root, 'codex.toml'), agy, home });
const config = () => ({ trustFiles: files(), trustWrite: true, trustConfirmMs: 500, now: () => Date.UTC(2026, 11, 18) });
const trusted = () => JSON.parse(readFileSync(agy, 'utf8')).trustedWorkspaces;

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), 'agy-'));
	home = join(root, 'home');
	agy = join(home, '.gemini/antigravity-cli/settings.json');
	work = join(home, 'work');
	mkdirSync(work, { recursive: true });
	mkdirSync(join(home, '.gemini/antigravity-cli'), { recursive: true });
	writeFileSync(agy, JSON.stringify({ permissions: { allow: [] }, trustedWorkspaces: [home] }), { mode: 0o600 });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

test('agy is offered for a plain agent only, with its own label, and is never switched', () => {
	expect(LAUNCH_CLIENTS).toContain('agy');
	expect(isLatClient('agy')).toBe(false);
	expect(isSwitchClient('agy')).toBe(false);
	expect(isLatClient('claude') && isLatClient('codex')).toBe(true);
	expect(clientLabel('agy')).toBe('Antigravity');
	expect(AGY_NO_LAT_REASON).toContain('agy');
});

test('a folder above does not count: only the folder itself in trustedWorkspaces', () => {
	const trust = createFolderTrust(files());
	expect(trust('agy', work)).toBe('untrusted');
	writeFileSync(agy, JSON.stringify({ trustedWorkspaces: [home, work] }));
	expect(trust('agy', work)).toBe('trusted');
	writeFileSync(agy, '{ broken');
	expect(trust('agy', work)).toBe('unknown');
	expect(createFolderTrust({ ...files(), agy: undefined })('agy', work)).toBe('unknown');
	rmSync(agy);
	expect(trust('agy', work)).toBe('untrusted');
});

test('a plain folder under home is added to trustedWorkspaces, keeping the rest of the file', async () => {
	expect(await ensureFolderTrust(config(), 'agy', work, new TrustConfirmations())).toEqual({ ok: true });
	expect(trusted()).toEqual([home, work]);
	expect(JSON.parse(readFileSync(agy, 'utf8')).permissions).toEqual({ allow: [] });
	// Once there, nothing is written again.
	const before = readFileSync(agy, 'utf8');
	await ensureFolderTrust(config(), 'agy', work, new TrustConfirmations());
	expect(readFileSync(agy, 'utf8')).toBe(before);
});

test('a folder outside home is never trusted and agy does not start', async () => {
	const outside = join(root, 'outside');
	mkdirSync(outside);
	expect(await ensureFolderTrust(config(), 'agy', outside, new TrustConfirmations())).toEqual({ ok: false, reason: AGY_OUTSIDE_HOME_REASON });
	expect(trusted()).toEqual([home]);
});

test('hooks or MCP servers in .agents ask first; cancelling trusts nothing', async () => {
	mkdirSync(join(work, '.agents'));
	writeFileSync(join(work, '.agents/hooks.json'), JSON.stringify({ x: { PreToolUse: [] } }));
	writeFileSync(join(work, '.agents/mcp_config.json'), JSON.stringify({ mcpServers: { a: {} } }));
	expect(scanExtras('agy', work).map((extra) => extra.kind)).toEqual(['hooks', 'MCP 伺服器']);
	const confirmations = new TrustConfirmations();
	const answered = ensureFolderTrust(config(), 'agy', work, confirmations);
	await Bun.sleep(20);
	const [question] = confirmations.pending();
	expect(question.client).toBe('agy');
	confirmations.resolve(question.id, 'cancel');
	expect((await answered).ok).toBe(false);
	expect(trusted()).toEqual([home]);
});

test('model families from `agy models`, and --model with --effort', () => {
	const listed = 'Fetching available models...\ngemini-4-neon-high\tGemini 4 Neon (High)\ngemini-4-neon-low\tGemini 4 Neon (Low)\ngemini-pro-orchestrator\tOrchestrator (Carbon)\nclaude-opus-5-5-medium\tClaude Opus 5.5 (Medium)\n';
	expect(agyFamilies(listed)).toEqual(['gemini-4-neon', 'claude-opus-5-5']);
	expect(agyDisplayNames(listed)).toEqual({ 'Gemini 4 Neon': 'gemini-4-neon', 'Claude Opus 5.5': 'claude-opus-5-5' });
	expect(agyModelParts('gemini-4-neon-xhigh')).toEqual({ model: 'gemini-4-neon', effort: 'xhigh' });
	expect(modelArgs('agy', { model: 'gemini-4-neon', effort: 'high' })).toEqual(['--model', 'gemini-4-neon', '--effort', 'high']);
	expect(modelArgs('agy', { model: null, effort: null })).toEqual([]);
	expect(offered(DEFAULT_MODEL_OPTIONS.agy, { model: 'gemini-4-neon', effort: 'max' })).toBe(true);
	expect(offered(DEFAULT_MODEL_OPTIONS.agy, { model: 'gpt-6.1-sol', effort: null })).toBe(false);
});

const step = (value: Record<string, unknown>) => JSON.stringify({ status: 'DONE', created_at: '2026-12-18T12:20:18Z', ...value });

test('the record reads as texts, tools without their output, and hcom notices without their text', () => {
	const raw = [
		step({ type: 'USER_INPUT', content: '<USER_REQUEST>\nHello there\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nlocal time\n</ADDITIONAL_METADATA>' }),
		step({ type: 'SYSTEM_MESSAGE', content: '<hcom_system_context>\nYour name: x\n<hcom> inside the notes\n</hcom_system_context>' }),
		step({ type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-low', tool_calls: [{ name: 'run_command', args: { CommandLine: "echo 'secret' > out.txt" } }, { name: 'view_file', args: { AbsolutePath: '/home/a/b.ts' } }] }),
		step({ type: 'GENERIC', exit_code: 1, content: 'Command output: secret stuff' }),
		'not json',
		step({ type: 'SYSTEM_MESSAGE', content: 'injected by a PreInvocation hook:\n<hcom>[request #5] nuneva → x: do the thing</hcom>' }),
		step({ type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-high', content: 'PONG' })
	].join('\n');
	const { items, current, skipped } = agyItems(raw);
	expect(skipped).toBe(1);
	expect(items.map((item) => [item.seq, item.kind, item.kind === 'tool' ? `${item.label}|${item.detail}|${item.error}` : item.text])).toEqual([
		[0, 'user', 'Hello there'],
		[1, 'tool', '執行指令|echo …|false'],
		[2, 'tool', '讀檔|/home/a/b.ts|true'],
		[3, 'tool', '收到 hcom 通知||false'],
		[4, 'assistant', 'PONG']
	]);
	expect(current).toEqual({ model: 'gemini-4-neon', effort: 'high', time: '2026-12-18T12:20:18Z' });
	expect(JSON.stringify(items)).not.toContain('secret');
	expect(JSON.stringify(items)).not.toContain('do the thing');
});

test('a page holds the last 50 texts; a missing record says so; a bad ID reads nothing', () => {
	const brain = join(root, 'brain');
	const session = '5679fef5-5d75-4eaa-bbab-1aeab1a634ae';
	expect(readAgyTranscript(brain, session)).toMatchObject({ ok: false, missing: true });
	expect(readAgyTranscript(brain, '../etc')).toMatchObject({ ok: false });
	const dir = join(brain, session, '.system_generated/logs');
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, 'transcript_full.jsonl'), Array.from({ length: 60 }, (_, n) => step({ type: 'USER_INPUT', content: `<USER_REQUEST>m${n}</USER_REQUEST>` })).join('\n'));
	const page = readAgyTranscript(brain, session);
	expect(page.ok && page.page.items.length).toBe(50);
	expect(page.ok && page.page.before).toBe(10);
	const earlier = readAgyTranscript(brain, session, 10);
	expect(earlier.ok && earlier.page.items.map((item) => item.seq)).toEqual(Array.from({ length: 10 }, (_, n) => n));
	expect(earlier.ok && earlier.page.before).toBeNull();
});

test('a command shows in full only when it cannot carry quoted text or redirections', () => {
	expect(commandSummary('git status --short')).toBe('git status --short');
	expect(commandSummary('FOO=1 curl -H "x: y" https://a')).toBe('curl …');
	expect(commandSummary('$(rm -rf /)')).toBe('');
	expect(urlSummary('https://example.com/a/b?token=secret#x')).toBe('example.com/a/b');
	expect(urlSummary('not a url')).toBe('');
});

test("agy's launch-time `blocked` from hcom gives way to Herdr's status; a real block still shows", async () => {
	const { createAgentRoster } = await import('../../src/lib/server/agents.ts');
	const herdr = (client: string) => ({
		ok: true as const,
		workspaces: [],
		agents: [{ sessionId: 's-a', client, status: 'idle', cwd: '/w', pane: 'wA:p', tab: 'wA:t', workspace: 'wA', title: 'a', tabPlace: null, workspaceLabel: 'A', workspaceNumber: 1 }]
	});
	const hcom = (launchBlocked: boolean) => ({ ok: true as const, agents: [{ name: 'a', sessionId: 's-a', pane: 'wA:p', status: 'blocked', ...(launchBlocked ? { launchBlocked } : {}) }] });
	const status = (client: string, launchBlocked: boolean) => createAgentRoster().update(herdr(client), hcom(launchBlocked), new Set(), []).agents[0];
	expect(status('agy', true)).toMatchObject({ status: 'idle', statusSource: 'herdr', hcom: 'linked', hcomName: 'a' });
	expect(status('agy', false)).toMatchObject({ status: 'blocked', statusSource: 'hcom' });
	expect(status('claude', true)).toMatchObject({ status: 'blocked', statusSource: 'hcom' });
});

test("hcom's stop records name agy `antigravity`; the board reads them as agy", async () => {
	const { listStops } = await import('../../src/lib/server/hcom.ts');
	const script = join(root, 'fake-hcom.mjs');
	const event = { id: 7, instance: 'virudo', ts: '2026-12-18T12:45:07', data: { action: 'stopped', by: 'cli', reason: 'killed', snapshot: { session_id: 's-1', tool: 'antigravity', directory: '/home/a', created_at: 1797597568 } } };
	writeFileSync(script, `process.stdout.write(${JSON.stringify(JSON.stringify(event) + '\n')});`);
	const stops = await listStops({ hcomCommand: [process.execPath, script], hcomListTimeoutMs: 5_000 } as never, 0);
	expect(stops.ok && stops.stops[0]).toMatchObject({ sessionId: 's-1', client: 'agy' });
});
