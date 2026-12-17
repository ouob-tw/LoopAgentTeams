// Folder trust written before a launch (#775): temp settings files only, never the real ones.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { ensureFolderTrust, scanExtras, TrustConfirmations } from '../../src/lib/server/trust-gate.ts';

let root: string;
let claude: string;
let codex: string;
let work: string;
let confirmations: TrustConfirmations;
const config = () => ({ trustFiles: { claude, codex }, trustWrite: true, trustConfirmMs: 2_000, now: () => Date.UTC(2026, 11, 17) });
const claudeJson = () => JSON.parse(readFileSync(claude, 'utf8'));

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), 'trust-gate-'));
	claude = join(root, 'claude.json');
	codex = join(root, 'codex.toml');
	work = join(root, 'work');
	mkdirSync(work);
	writeFileSync(claude, JSON.stringify({ numStartups: 3, theme: 'dark', projects: { '/elsewhere': { hasTrustDialogAccepted: true, lastCost: 1 } } }), { mode: 0o600 });
	writeFileSync(codex, '# mine\nmodel = "gpt-6.1-sol"\n\n[projects."/elsewhere"]\ntrust_level = "trusted"\n');
	confirmations = new TrustConfirmations();
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

test('Claude: a plain folder is trusted, the rest of the file kept, lock removed', async () => {
	expect(await ensureFolderTrust(config(), 'claude', work, confirmations)).toEqual({ ok: true });
	const json = claudeJson();
	expect(json.projects[work].hasTrustDialogAccepted).toBe(true);
	expect(json.projects['/elsewhere']).toEqual({ hasTrustDialogAccepted: true, lastCost: 1 });
	expect(json.theme).toBe('dark');
	expect(existsSync(`${claude}.lock`)).toBe(false);
});

test('Claude: an already trusted folder writes nothing', async () => {
	writeFileSync(claude, JSON.stringify({ projects: { [work]: { hasTrustDialogAccepted: true } } }));
	const before = readFileSync(claude, 'utf8');
	await ensureFolderTrust(config(), 'claude', work, confirmations);
	expect(readFileSync(claude, 'utf8')).toBe(before);
});

test('a config without trustWrite, a missing file or a broken file writes nothing and still lets the launch go', async () => {
	expect(await ensureFolderTrust({ ...config(), trustWrite: false }, 'claude', work, confirmations)).toEqual({ ok: true });
	expect(claudeJson().projects[work]).toBeUndefined();
	rmSync(claude);
	expect(await ensureFolderTrust(config(), 'claude', work, confirmations)).toEqual({ ok: true });
	expect(existsSync(claude)).toBe(false);
	writeFileSync(claude, '{ not json');
	expect(await ensureFolderTrust(config(), 'claude', work, confirmations)).toEqual({ ok: true });
	expect(readFileSync(claude, 'utf8')).toBe('{ not json');
});

test('Claude: waits for a lock held by another writer, takes over a stale one', async () => {
	mkdirSync(`${claude}.lock`);
	setTimeout(() => rmSync(`${claude}.lock`, { recursive: true }), 150);
	await ensureFolderTrust(config(), 'claude', work, confirmations);
	expect(claudeJson().projects[work].hasTrustDialogAccepted).toBe(true);
	const other = join(root, 'other');
	mkdirSync(other);
	mkdirSync(`${claude}.lock`);
	const old = new Date(Date.now() - 60_000);
	utimesSync(`${claude}.lock`, old, old);
	await ensureFolderTrust(config(), 'claude', other, confirmations);
	expect(claudeJson().projects[other].hasTrustDialogAccepted).toBe(true);
});

test('Codex: appends one table, keeps the file, and does not repeat', async () => {
	execFileSync('git', ['init', '-q', work]);
	expect(await ensureFolderTrust(config(), 'codex', work, confirmations)).toEqual({ ok: true });
	const text = readFileSync(codex, 'utf8');
	expect(text.startsWith('# mine\nmodel = "gpt-6.1-sol"')).toBe(true);
	expect(text).toContain(`[projects.${JSON.stringify(work)}]\ntrust_level = "trusted"`);
	await ensureFolderTrust(config(), 'codex', work, confirmations);
	expect(readFileSync(codex, 'utf8')).toBe(text);
});

test('a subfolder is trusted at its own folder (Claude) and at the git root (Codex)', async () => {
	execFileSync('git', ['init', '-q', work]);
	const sub = join(work, 'a/b');
	mkdirSync(sub, { recursive: true });
	await ensureFolderTrust(config(), 'claude', sub, confirmations);
	expect(claudeJson().projects[sub].hasTrustDialogAccepted).toBe(true);
	await ensureFolderTrust(config(), 'codex', sub, confirmations);
	expect(readFileSync(codex, 'utf8')).toContain(`[projects.${JSON.stringify(work)}]`);
});

test('hooks, MCP servers, pre-approved tools, added directories and unknown content are listed', () => {
	mkdirSync(join(work, '.claude'));
	writeFileSync(join(work, '.claude/settings.json'), JSON.stringify({ model: 'x', hooks: { Stop: [{}] }, permissions: { allow: ['Bash(ls)'], deny: ['x'], additionalDirectories: ['/etc'] }, env: { A: '1' } }));
	writeFileSync(join(work, '.mcp.json'), JSON.stringify({ mcpServers: { a: {} } }));
	const kinds = scanExtras('claude', work).map((extra) => extra.kind);
	expect(kinds).toEqual(expect.arrayContaining(['hooks', '預先核准的工具', '額外加入的目錄', '其他設定（env）', 'MCP 伺服器']));
	expect(kinds.some((kind) => kind.includes('model'))).toBe(false);
	writeFileSync(join(work, '.claude/settings.json'), '{ nope');
	expect(scanExtras('claude', work).some((extra) => extra.kind === '讀不懂的設定')).toBe(true);
	mkdirSync(join(work, '.codex'));
	writeFileSync(join(work, '.codex/config.toml'), 'model = "a"\n[mcp_servers.x]\ncommand = "y"\n');
	expect(scanExtras('codex', work).map((extra) => extra.kind)).toEqual(['MCP 伺服器']);
});

test('a folder with extras is trusted only after the user says trust; nothing is written before', async () => {
	mkdirSync(join(work, '.claude'));
	writeFileSync(join(work, '.claude/settings.json'), JSON.stringify({ hooks: { Stop: [{}] } }));
	const launching = ensureFolderTrust(config(), 'claude', work, confirmations);
	await Bun.sleep(30);
	const [ask] = confirmations.pending();
	expect(ask.folder).toBe(work);
	expect(ask.extras[0].kind).toBe('hooks');
	expect(claudeJson().projects[work]).toBeUndefined();
	expect(confirmations.resolve(ask.id, 'trust')).toBe(true);
	expect(await launching).toEqual({ ok: true });
	expect(claudeJson().projects[work].hasTrustDialogAccepted).toBe(true);
	expect(confirmations.pending()).toEqual([]);
	expect(confirmations.resolve(ask.id, 'trust')).toBe(false);
});

test('cancel and no answer stop the launch and trust nothing', async () => {
	mkdirSync(join(work, '.claude'));
	writeFileSync(join(work, '.claude/settings.json'), JSON.stringify({ hooks: { Stop: [{}] } }));
	const cancelled = ensureFolderTrust(config(), 'claude', work, confirmations);
	await Bun.sleep(30);
	confirmations.resolve(confirmations.pending()[0].id, 'cancel');
	expect((await cancelled).ok).toBe(false);
	const silent = await ensureFolderTrust({ ...config(), trustConfirmMs: 50 }, 'claude', work, confirmations);
	expect(silent.ok).toBe(false);
	expect(claudeJson().projects[work]).toBeUndefined();
});

test('launchAgent: a cancelled confirmation never runs hcom; a plain folder is trusted just before it runs', async () => {
	const { launchAgent } = await import('../../src/lib/server/hcom.ts');
	const { trustConfirmations } = await import('../../src/lib/server/trust-gate.ts');
	const marker = join(root, 'ran');
	const script = join(root, 'hcom.sh');
	writeFileSync(script, `#!/bin/sh\ntouch ${marker}\necho "Names: a1"\n`, { mode: 0o755 });
	const full = { ...config(), hcomCommand: [script], hcomTimeoutMs: 5_000 } as never;
	const launch = { client: 'claude' as const, folder: work, herdrWorkspace: 'w', prompt: '', extraArgs: [] };
	mkdirSync(join(work, '.claude'));
	writeFileSync(join(work, '.claude/settings.json'), JSON.stringify({ hooks: { Stop: [{}] } }));
	const cancelled = launchAgent(full, launch);
	await Bun.sleep(30);
	trustConfirmations.resolve(trustConfirmations.pending()[0].id, 'cancel');
	expect((await cancelled).outcome).toBe('failed');
	expect(existsSync(marker)).toBe(false);
	rmSync(join(work, '.claude'), { recursive: true });
	expect((await launchAgent(full, launch)).outcome).toBe('started');
	expect(existsSync(marker)).toBe(true);
	expect(claudeJson().projects[work].hasTrustDialogAccepted).toBe(true);
});
