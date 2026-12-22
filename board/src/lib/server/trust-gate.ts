// Trust for a folder before the board starts a client in it (#775). The client's own record is
// written before the launch, so its folder-trust question never shows and no key is pressed:
// - Claude Code: `projects[<folder>].hasTrustDialogAccepted` in `~/.claude.json`, written under the
//   lock folder Claude itself takes (`<file>.lock`), through a temp file and a rename, and read back.
//   Without the lock a running Claude's own rewrite lost 27 of 417 records in a check (#775).
// - Codex: one `[projects."<folder>"]` table appended to `config.toml`; nothing existing is rewritten.
// - agy: the folder added to `trustedWorkspaces` in `~/.gemini/antigravity-cli/settings.json`, only
//   for a folder inside the home folder; agy is not started in any other (#944).
// The folder's own settings are scanned first. A folder holding hooks, MCP servers, pre-approved
// tools, added directories or anything not recognised is not trusted until the user confirms it
// (`trustConfirmations`); cancelling stops the launch before any client starts.
import { randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmdirSync, statSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { parse } from 'smol-toml';
import type { BoardConfig } from './config.ts';
import { createFolderTrust, folderPlaces, type TrustClient } from './folder-trust.ts';
import { log } from './log.ts';
import type { TrustAnswer, TrustConfirmation, TrustExtra, TrustOrigin } from '../board/trust-confirm.ts';

export type { TrustAnswer, TrustConfirmation, TrustExtra };

const isTable = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const nonEmpty = (value: unknown) => (Array.isArray(value) ? value.length > 0 : isTable(value) ? Object.keys(value).length > 0 : value !== undefined && value !== null && value !== false && value !== '');

// ---------------------------------------------------------------------------------------------
// What the folder holds

const CLAUDE_SAFE_KEYS = new Set(['$schema', 'model', 'theme', 'language', 'cleanupPeriodDays', 'includeCoAuthoredBy', 'outputStyle', 'alwaysThinkingEnabled', 'effortLevel']);
const CODEX_SAFE_KEYS = new Set(['model', 'model_reasoning_effort', 'model_reasoning_summary', 'model_verbosity', 'personality', 'file_opener', 'hide_agent_reasoning']);

function readText(path: string): string | null {
	try {
		return readFileSync(path, 'utf8');
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === 'ENOENT' || (error as NodeJS.ErrnoException).code === 'ENOTDIR' ? null : '\0unreadable';
	}
}

function claudeSettingsExtras(file: string, text: string): TrustExtra[] {
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch {
		return [{ kind: '讀不懂的設定', file }];
	}
	if (!isTable(value)) return [{ kind: '讀不懂的設定', file }];
	const found: TrustExtra[] = [];
	const add = (kind: string) => found.push({ kind, file });
	for (const [key, entry] of Object.entries(value)) {
		if (!nonEmpty(entry)) continue;
		if (key === 'hooks') add('hooks');
		else if (key === 'mcpServers' || key === 'enabledMcpjsonServers' || key === 'enableAllProjectMcpServers') add('MCP 伺服器');
		else if (key === 'additionalDirectories') add('額外加入的目錄');
		else if (key === 'permissions' && isTable(entry)) {
			for (const [name, rule] of Object.entries(entry)) {
				if (!nonEmpty(rule)) continue;
				if (name === 'allow') add('預先核准的工具');
				else if (name === 'additionalDirectories') add('額外加入的目錄');
				else if (name !== 'deny' && name !== 'ask') add(`其他權限設定（${name}）`);
			}
		} else if (!CLAUDE_SAFE_KEYS.has(key)) add(`其他設定（${key}）`);
	}
	return found;
}

function codexConfigExtras(file: string, text: string): TrustExtra[] {
	let value: unknown;
	try {
		value = parse(text);
	} catch {
		return [{ kind: '讀不懂的設定', file }];
	}
	const found: TrustExtra[] = [];
	for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
		if (!nonEmpty(entry)) continue;
		if (key === 'mcp_servers') found.push({ kind: 'MCP 伺服器', file });
		else if (key === 'hooks') found.push({ kind: 'hooks', file });
		else if (!CODEX_SAFE_KEYS.has(key)) found.push({ kind: `其他設定（${key}）`, file });
	}
	return found;
}

/** agy's workspace settings: hooks, MCP servers, plugins and settings in `.agents` or `.gemini` count as
 *  extras when they hold anything; rules, skills and workflows are text the agent reads. */
const AGY_FILES: Record<string, string> = {
	'hooks.json': 'hooks',
	'mcp_config.json': 'MCP 伺服器',
	'plugins.json': '外掛',
	'settings.json': '其他設定（settings.json）',
	'config.json': '其他設定（config.json）'
};

function agyFolderExtras(at: string, found: TrustExtra[]): void {
	for (const dir of ['.agents', '.gemini']) {
		for (const [name, kind] of Object.entries(AGY_FILES)) {
			const file = join(at, dir, name);
			const text = readText(file);
			if (text === null) continue;
			if (text === '\0unreadable') {
				found.push({ kind: '讀不到的設定', file });
				continue;
			}
			try {
				if (nonEmpty(JSON.parse(text))) found.push({ kind, file });
			} catch {
				found.push({ kind: '讀不懂的設定', file });
			}
		}
	}
}

/** Rules that pre-approve commands, and any other file in `.codex` that is not recognised, count as extras. */
function codexFolderExtras(at: string, found: TrustExtra[]): void {
	const dir = join(at, '.codex');
	let names: string[];
	try {
		names = readdirSync(dir);
	} catch {
		return;
	}
	for (const name of names) {
		if (name === 'config.toml' || name === 'hooks.json') continue;
		if (name === 'rules') {
			let rules: string[] = [];
			try {
				rules = readdirSync(join(dir, 'rules'));
			} catch {
				found.push({ kind: '讀不到的設定', file: join(dir, 'rules') });
			}
			for (const rule of rules) found.push({ kind: rule.endsWith('.rules') ? '預先核准的指令規則' : '其他設定（rules）', file: join(dir, 'rules', rule) });
		} else found.push({ kind: `其他設定（.codex/${name}）`, file: join(dir, name) });
	}
}

/** The extra settings the client would load from this folder, its git root or its main checkout.
 *  Empty only when every file there was read and holds nothing that can run or reach beyond the folder. */
export function scanExtras(client: TrustClient, folder: string): TrustExtra[] {
	const places = new Set<string>();
	// Codex loads `.codex` layers from every folder between the launch folder and the repository root.
	const home = homedir();
	for (const place of folderPlaces(folder)) {
		for (const at of client === 'codex' ? place.chain : [place.chain[0]]) if (at !== home) places.add(at);
		for (const at of [place.root, place.main]) if (at) places.add(at);
	}
	const found: TrustExtra[] = [];
	for (const at of places) {
		const read = (name: string, scan: (file: string, text: string) => TrustExtra[]) => {
			const file = join(at, name);
			const text = readText(file);
			if (text === null) return;
			if (text === '\0unreadable') found.push({ kind: '讀不到的設定', file });
			else found.push(...scan(file, text));
		};
		if (client === 'agy') agyFolderExtras(at, found);
		else if (client === 'claude') {
			read('.claude/settings.json', claudeSettingsExtras);
			read('.claude/settings.local.json', claudeSettingsExtras);
			read('.mcp.json', (file, text) => {
				try {
					const value = JSON.parse(text);
					return isTable(value) && !nonEmpty(value.mcpServers) ? [] : [{ kind: 'MCP 伺服器', file }];
				} catch {
					return [{ kind: '讀不懂的設定', file }];
				}
			});
		} else {
			read('.codex/config.toml', codexConfigExtras);
			codexFolderExtras(at, found);
			read('.codex/hooks.json', (file, text) => {
				try {
					return nonEmpty(JSON.parse(text)) ? [{ kind: 'hooks', file }] : [];
				} catch {
					return [{ kind: '讀不懂的設定', file }];
				}
			});
		}
	}
	return found;
}

// ---------------------------------------------------------------------------------------------
// Writing the record

const LOCK_WAIT_MS = 5_000;
const LOCK_STALE_MS = 10_000;
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

/** Take Claude's `<file>.lock` folder; an older one than its own stale limit is taken over. */
async function withClaudeLock<T>(file: string, work: () => T): Promise<T> {
	const lock = `${file}.lock`;
	const until = Date.now() + LOCK_WAIT_MS;
	for (;;) {
		try {
			mkdirSync(lock);
			break;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
			try {
				const seen = statSync(lock);
				// Taken over only if it is still the same stale lock just before it is removed.
				if (Date.now() - seen.mtimeMs > LOCK_STALE_MS) {
					const again = statSync(lock);
					if (again.ino === seen.ino && again.mtimeMs === seen.mtimeMs) rmdirSync(lock);
					continue;
				}
			} catch (inner) {
				// Gone meanwhile: try again at once. Anything else (a file, a folder with content, no permission) waits out the deadline.
				if ((inner as NodeJS.ErrnoException).code === 'ENOENT') continue;
			}
			if (Date.now() > until) throw new Error('Claude 的設定檔一直被鎖住');
			await sleep(20);
		}
	}
	const keep = setInterval(() => {
		try {
			const now = new Date();
			utimesSync(lock, now, now);
		} catch {
			// The lock is gone; the write below still ends in an atomic rename.
		}
	}, LOCK_STALE_MS / 2);
	try {
		return work();
	} finally {
		clearInterval(keep);
		try {
			rmdirSync(lock);
		} catch {
			// Already taken over.
		}
	}
}

const claudeTrusts = (file: string, folders: string[]): boolean => {
	try {
		const projects = (JSON.parse(readFileSync(file, 'utf8')) as { projects?: Record<string, { hasTrustDialogAccepted?: unknown }> }).projects;
		return folders.every((folder) => projects?.[folder]?.hasTrustDialogAccepted === true);
	} catch {
		return false;
	}
};

/** Record trust for each folder in Claude's file, keeping everything else. Throws when it cannot be done safely. */
async function writeClaudeTrust(given: string, folders: string[]): Promise<void> {
	// Claude locks and replaces the real file behind a link, not the link.
	const file = realpathSync(given);
	for (let attempt = 0; attempt < 2; attempt++) {
		await withClaudeLock(file, () => {
			const stat = statSync(file);
			const value = JSON.parse(readFileSync(file, 'utf8')) as unknown;
			if (!isTable(value)) throw new Error('Claude 的設定檔不是預期的格式');
			const projects = isTable(value.projects) ? value.projects : (value.projects = {}) && (value.projects as Record<string, unknown>);
			for (const folder of folders) {
				const entry = isTable(projects[folder]) ? (projects[folder] as Record<string, unknown>) : {};
				projects[folder] = { ...entry, hasTrustDialogAccepted: true };
			}
			const temp = join(dirname(file), `.${randomUUID()}.trust.tmp`);
			try {
				writeFileSync(temp, JSON.stringify(value, null, 2), { mode: stat.mode & 0o777 });
				chmodSync(temp, stat.mode & 0o777);
				renameSync(temp, file);
			} catch (error) {
				try {
					unlinkSync(temp);
				} catch {
					// Nothing left to remove.
				}
				throw error;
			}
		});
		if (claudeTrusts(file, folders)) return;
		await sleep(50);
	}
	throw new Error('寫入後讀回來沒有信任紀錄');
}

const tomlKey = (folder: string) => JSON.stringify(folder);

/** Add the table for each folder that has none, keeping the rest of the file as it is. Written only
 *  when the result parses and holds the new tables (an inline or dotted `projects` form does not), through
 *  a temp file and a rename with the file's mode, onto the real file behind a link. */
function writeCodexTrust(given: string, folders: string[]): void {
	const file = realpathSync(given);
	const text = readFileSync(file, 'utf8');
	const projects = (parse(text) as { projects?: Record<string, unknown> }).projects ?? {};
	const missing = folders.filter((folder) => projects[folder] === undefined);
	if (!missing.length) return;
	const prefix = text.length && !text.endsWith('\n') ? '\n' : '';
	const next = `${text}${prefix}\n${missing.map((folder) => `[projects.${tomlKey(folder)}]\ntrust_level = "trusted"\n`).join('\n')}`;
	let after: { projects?: Record<string, { trust_level?: unknown }> };
	try {
		after = parse(next) as typeof after;
	} catch {
		throw new Error('Codex 的設定檔用了無法安全追加的寫法，沒有改動它');
	}
	if (!missing.every((folder) => after.projects?.[folder]?.trust_level === 'trusted')) throw new Error('追加後讀不到信任紀錄，沒有改動 Codex 的設定檔');
	const mode = statSync(file).mode & 0o777;
	const temp = join(dirname(file), `.${randomUUID()}.trust.tmp`);
	try {
		writeFileSync(temp, next, { mode });
		chmodSync(temp, mode);
		renameSync(temp, file);
	} catch (error) {
		try {
			unlinkSync(temp);
		} catch {
			// Nothing left to remove.
		}
		throw error;
	}
}

/** Add each folder agy's `trustedWorkspaces` lacks, keeping everything else in its settings file,
 *  through a temp file and a rename with the file's mode, onto the real file behind a link. A file
 *  that is not there is created with only this list. */
function writeAgyTrust(given: string, folders: string[]): void {
	let file = given;
	let text: string | null = null;
	try {
		file = realpathSync(given);
		text = readFileSync(file, 'utf8');
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
	}
	const value = text === null ? {} : (JSON.parse(text) as unknown);
	if (!isTable(value)) throw new Error('agy 的設定檔不是預期的格式');
	const list = value.trustedWorkspaces === undefined ? [] : value.trustedWorkspaces;
	if (!Array.isArray(list)) throw new Error('agy 設定檔的 trustedWorkspaces 不是清單，沒有改動它');
	const missing = folders.filter((folder) => !list.includes(folder));
	if (!missing.length) return;
	value.trustedWorkspaces = [...list, ...missing];
	const mode = text === null ? 0o600 : statSync(file).mode & 0o777;
	mkdirSync(dirname(file), { recursive: true });
	const temp = join(dirname(file), `.${randomUUID()}.trust.tmp`);
	try {
		writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, { mode });
		chmodSync(temp, mode);
		renameSync(temp, file);
	} catch (error) {
		try {
			unlinkSync(temp);
		} catch {
			// Nothing left to remove.
		}
		throw error;
	}
}

/** Whether a folder is inside the home folder, by every spelling: the only places agy gets trusted in. */
export function insideHome(folder: string, home: string = homedir()): boolean {
	return folderPlaces(folder).every(({ chain }) => chain[0].startsWith(`${home}/`));
}

/** Why agy is not started in a folder outside the home folder. */
export const AGY_OUTSIDE_HOME_REASON = 'agy 只能開在家目錄底下的資料夾：看板不替家目錄以外的資料夾信任 agy，沒有啟動。';

/** The folders a record is written for: the launch folder as given and as the system resolves it;
 *  for Codex also the git root, which is what its own question saves. */
function targets(client: TrustClient, folder: string): string[] {
	const list = new Set<string>();
	for (const place of folderPlaces(folder)) {
		list.add(place.chain[0]);
		if (client === 'codex' && place.root) list.add(place.root);
	}
	return [...list];
}

// ---------------------------------------------------------------------------------------------
// The user's answer

/**
 * Trust questions waiting for the user. The launch that raised one waits for `resolve`; the page
 * lists `pending()` and calls `resolve(id, 'trust' | 'cancel')`. `subscribe` tells it when the list
 * changes. An answer to an id that is gone (answered, timed out) returns false.
 */
export class TrustConfirmations {
	private waiting = new Map<string, { confirmation: TrustConfirmation; done: (answer: TrustAnswer | 'timeout') => void }>();
	private listeners = new Set<() => void>();

	pending(): TrustConfirmation[] {
		return [...this.waiting.values()].map((entry) => entry.confirmation);
	}

	subscribe(listener: () => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	resolve(id: string, answer: TrustAnswer): boolean {
		const entry = this.waiting.get(id);
		if (!entry) return false;
		entry.done(answer);
		return true;
	}

	/** Raise a question and wait for its answer, or `timeout` after `timeoutMs`. */
	ask(confirmation: Omit<TrustConfirmation, 'id'>, timeoutMs: number): Promise<TrustAnswer | 'timeout'> {
		const id = randomUUID();
		return new Promise((resolveAnswer) => {
			const timer = setTimeout(() => finish('timeout'), timeoutMs);
			const finish = (answer: TrustAnswer | 'timeout') => {
				clearTimeout(timer);
				this.waiting.delete(id);
				this.changed();
				resolveAnswer(answer);
			};
			this.waiting.set(id, { confirmation: { id, ...confirmation }, done: finish });
			this.changed();
		});
	}

	private changed() {
		for (const listener of this.listeners) {
			try {
				listener();
			} catch {
				// A listener's failure is not the launch's.
			}
		}
	}
}

export const trustConfirmations = new TrustConfirmations();

// ---------------------------------------------------------------------------------------------
// The gate

/** A settings file as the card names it: relative to the launch folder when it is inside it, else the full path with the home folder as `~`. */
export function shownFile(file: string, folder: string): string {
	const inside = relative(folder, file);
	if (inside && !inside.startsWith('..') && !isAbsolute(inside)) return inside;
	const home = homedir();
	return file === home || file.startsWith(`${home}/`) ? `~${file.slice(home.length)}` : file;
}

export type TrustOutcome = { ok: true } | { ok: false; reason: string };

const trustOfFiles = new Map<string, ReturnType<typeof createFolderTrust>>();

function trustReader(files: BoardConfig['trustFiles']) {
	const key = `${files.claude}\0${files.codex}\0${files.agy ?? ''}`;
	let trustOf = trustOfFiles.get(key);
	if (!trustOf) trustOfFiles.set(key, (trustOf = createFolderTrust(files)));
	return trustOf;
}

/** Whether the client's own settings say, as they are now, that it trusts this folder: a launch
 *  that may trust nothing (the LINE agent pass, ADR 0018) starts only then. Settings that cannot be
 *  read, or do not tell, are not a yes; neither is a folder agy would ask about in its own tab.
 *  Reads only: nothing is written and nothing asked. */
export function folderIsTrusted(config: Pick<BoardConfig, 'trustFiles'>, client: TrustClient, folder: string): boolean {
	if (!isAbsolute(folder)) return false;
	const where = resolve(folder);
	if (client === 'agy' && !insideHome(where, config.trustFiles.home)) return false;
	try {
		return trustReader(config.trustFiles)(client, where) === 'trusted';
	} catch {
		return false;
	}
}

/**
 * Make the folder trusted before a client starts in it. `ok: true` means start the client:
 * the folder was already trusted, could not be told, was trusted now, or trusting failed (the
 * launch then goes ahead as it did before, with the failure in the log). `ok: false` only when the
 * user cancelled or did not answer a confirmation: nothing was trusted and nothing must start.
 */
export async function ensureFolderTrust(
	config: Pick<BoardConfig, 'trustFiles' | 'trustWrite' | 'trustConfirmMs' | 'now'>,
	client: TrustClient,
	folder: string,
	confirmations = trustConfirmations,
	/** The launch the question is shown with (#941). */
	origin: TrustOrigin = { kind: 'other' }
): Promise<TrustOutcome> {
	const files = config.trustFiles;
	if (!config.trustWrite || !isAbsolute(folder)) return { ok: true };
	const trustOf = trustReader(files);
	const where = resolve(folder);
	// agy asks in its own tab for any other folder, and the board must not answer for it.
	if (client === 'agy' && !insideHome(where, files.home)) return { ok: false, reason: AGY_OUTSIDE_HOME_REASON };
	if (trustOf(client, where) !== 'untrusted') return { ok: true };

	const record = (outcome: string, extra: Record<string, unknown> = {}) =>
		log(outcome === 'failed' ? 'WARNING' : 'INFO', 'folder-trust', `folder trust: ${outcome}`, { client, folder: where, outcome, ...extra });
	// Before anything is trusted: what the folder's own settings can do.
	let extras: TrustExtra[];
	try {
		extras = scanExtras(client, where);
	} catch (error) {
		extras = [{ kind: `讀不出資料夾的設定（${(error as Error).message}）`, file: where }];
	}
	if (extras.length) {
		record('asked', { extras: extras.map((extra) => extra.kind) });
		const shown = extras.map((extra) => ({ ...extra, shown: shownFile(extra.file, where) }));
		const answer = await confirmations.ask({ origin, client, folder: where, extras: shown, since: new Date(config.now()).toISOString() }, config.trustConfirmMs);
		// The choice is logged now; `user-trusted` only once the write is confirmed (or `failed`, with the choice).
		if (answer !== 'trust') record(answer === 'cancel' ? 'user-cancelled' : 'user-no-answer');
		if (answer === 'cancel') return { ok: false, reason: '你取消了：資料夾含額外設定，沒有信任，也沒有啟動。' };
		if (answer === 'timeout') return { ok: false, reason: '資料夾含額外設定，等不到你的確認，沒有信任，也沒有啟動。' };
	}
	try {
		const folders = targets(client, where);
		if (client === 'claude') await writeClaudeTrust(files.claude, folders);
		else if (client === 'agy') writeAgyTrust(files.agy!, folders);
		else writeCodexTrust(files.codex, folders);
		record(extras.length ? 'user-trusted' : 'auto-trusted', { trusted: folders });
	} catch (error) {
		record('failed', { reason: (error as Error).message, ...(extras.length ? { choice: 'trust' } : {}) });
	}
	return { ok: true };
}
