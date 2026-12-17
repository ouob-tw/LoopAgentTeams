// The folder-trust confirmation card (#775) in a real browser at 1400px and 390px, against fake hcom
// and Herdr and a temp HOME. A plain agent launched in a folder with a hook waits for the user: the
// card names the kinds of settings and their files, 信任並啟動 trusts the folder and starts the agent,
// 取消啟動 leaves it untrusted and starts nothing. Frames go to LAT_BOARD_SHOTS when it is set.
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from 'bun:test';
import { answerHerdrList, NODE, startFixture, type Fixture } from '../harness.ts';
import { CHROME, launchChrome, shot, type Browser, type Tab } from '../browser.ts';

const commandDir = mkdtempSync(join(tmpdir(), 'lat-board-trust-card-'));
const socketPath = join(commandDir, 'herdr.sock');
let fixture: Fixture;
let cookie: string;
let socket: Server;
let browser: Browser | undefined;
let tab: Tab;

beforeAll(async () => {
	socket = createServer((connection) => {
		connection.on('data', async (chunk) => {
			const request = JSON.parse(chunk.toString().trim());
			const listing = await answerHerdrList(commandDir, request);
			if (listing !== null) return connection.write(listing);
			appendFileSync(join(commandDir, 'herdr-calls.jsonl'), JSON.stringify(['socket', request.method]) + '\n');
			connection.write(JSON.stringify({ id: request.id, result: { type: 'tab_moved' } }) + '\n');
		});
	});
	await new Promise<void>((resolve) => socket.listen(socketPath, resolve));
	fixture = await startFixture({
		env: {
			LAT_BOARD_HCOM_COMMAND: JSON.stringify([NODE, join(import.meta.dir, '../fake-hcom.mjs'), commandDir]),
			LAT_BOARD_HERDR_COMMAND: JSON.stringify([NODE, join(import.meta.dir, '../fake-herdr.mjs'), commandDir]),
			HERDR_SOCKET_PATH: socketPath,
			LAT_BOARD_HCOM_TIMEOUT_SECONDS: '2',
			LAT_BOARD_LAUNCH_WAIT_SECONDS: '5'
		}
	});
	cookie = await fixture.login();
}, 60_000);
afterAll(async () => {
	await fixture?.cleanup();
	socket?.close();
	rmSync(commandDir, { recursive: true, force: true });
});
beforeEach(() => {
	for (const name of ['hcom-calls.jsonl', 'hcom.json', 'herdr.json']) rmSync(join(commandDir, name), { force: true });
	fixture.list([]);
	mkdirSync(join(fixture.dir, 'home'), { recursive: true });
	// Claude's own file exists with nothing trusted (without it the board cannot tell, and asks nothing).
	writeFileSync(join(fixture.dir, 'home/.claude.json'), JSON.stringify({ projects: {} }));
	writeFileSync(
		join(commandDir, 'herdr.json'),
		JSON.stringify({ workspaces: [{ workspace_id: 'wA', number: 1, label: 'Alpha' }], tabs: [{ tab_id: 'wA:t1', label: 'one', workspace_id: 'wA' }], panes: [], agents: [] })
	);
	writeFileSync(
		join(commandDir, 'hcom.json'),
		JSON.stringify({
			names: ['nova'],
			agents: [],
			launched: [{ name: 'nova', session_id: 's-nova', launch_context: { pane_id: 'wA:p-nova' } }],
			launchedHerdr: [{ agent: 'claude', agent_status: 'idle', cwd: '/x', pane_id: 'wA:p-nova', tab_id: 'wA:t-nova', tab_label: 'nova', workspace_id: 'wA', agent_session: { value: 's-nova' } }]
		})
	);
});
afterEach(async () => {
	expect(tab?.errors ?? []).toEqual([]);
	await browser?.close();
	browser = undefined;
});

let folders = 0;
/** A project with a hook and a pre-approved tool in two files, in a path long enough to wrap. */
function projectWithSettings(): string {
	const path = join(fixture.dir, 'projects', `a-long-folder-name-for-the-trust-card-${++folders}`, 'and-a-subfolder');
	mkdirSync(join(path, '.claude'), { recursive: true });
	mkdirSync(join(path, '..', '.git'), { recursive: true });
	writeFileSync(join(path, '.claude/settings.json'), JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{ type: 'command', command: 'true' }] }] }, permissions: { allow: ['Bash(ls)'] } }));
	writeFileSync(join(path, '.mcp.json'), JSON.stringify({ mcpServers: { demo: { command: 'true' } } }));
	return path;
}
const launch = (path: string) =>
	fixture
		.fetch('/api/launches', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ client: 'claude', folder: path, text: '', gitInit: false, model: null, effort: null, workspace: { kind: 'existing', id: 'wA' }, agent: { tabName: '' } }),
			cookie
		})
		.then(async (response) => ({ status: response.status, body: await response.json() }));
const hcomLaunches = () => {
	const file = join(commandDir, 'hcom-calls.jsonl');
	return existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').length : 0;
};
const trusted = (path: string): boolean => JSON.parse(readFileSync(join(fixture.dir, 'home/.claude.json'), 'utf8')).projects?.[path]?.hasTrustDialogAccepted === true;

async function visit(width: number) {
	browser = await launchChrome();
	tab = browser.tab;
	const [name, value] = cookie.split('=');
	await tab.send('Network.setCookie', { name, value, url: fixture.url });
	await tab.send('Emulation.setDeviceMetricsOverride', { width, height: width < 761 ? 844 : 900, deviceScaleFactor: width < 761 ? 2 : 1, mobile: width < 761 });
	await tab.send('Page.navigate', { url: `${fixture.url}/` });
	await tab.boardStarted();
}
const text = (selector: string) => tab.eval<string>(`document.querySelector(${JSON.stringify(selector)})?.innerText ?? ''`);
const click = (selector: string) => tab.eval(`document.querySelector(${JSON.stringify(selector)}).click()`);
/** The card sits inside the window, its buttons are at least 44px tall, nothing in it reaches past its box. */
const FITS = `(() => {
	const card = document.querySelector('[data-trust-confirm]');
	const box = card.getBoundingClientRect();
	return box.left >= 0 && box.right <= window.innerWidth + 0.5 && box.top >= 0 && box.bottom <= window.innerHeight + 0.5
		&& document.documentElement.scrollWidth <= window.innerWidth
		&& [...card.querySelectorAll('button')].every((button) => button.getBoundingClientRect().height >= 44)
		&& [...card.querySelectorAll('*')].every((node) => node.getBoundingClientRect().right <= box.right + 0.5);
})()`;

for (const width of [1400, 390]) {
	test.skipIf(!CHROME)(`${width}px: the card lists the kinds and files; 信任並啟動 trusts and starts, 取消啟動 does neither`, async () => {
		await visit(width);

		// Trust: the card shows, the agent is not started until the button.
		const kept = projectWithSettings();
		const started = launch(kept);
		await tab.until(`!!document.querySelector('[data-trust-confirm]')`, 'the confirmation card');
		const card = await text('[data-trust-confirm]');
		expect(card).toContain('要先請你確認，才能啟動 Claude');
		expect(card).toContain(kept);
		for (const kind of ['hooks', '預先核准的工具', 'MCP 伺服器']) expect(card).toContain(kind);
		// Files inside the launch folder show relative to it; the folder's path is there once, at the top.
		expect(await tab.eval<string[]>(`[...document.querySelectorAll('[data-extra] .mono')].map((node) => node.innerText)`)).toEqual(['.claude/settings.json', '.claude/settings.json', '.mcp.json']);
		expect(card.split(kept).length - 1).toBe(1);
		expect(await text('[data-trust-confirm] .actions')).toBe('信任並啟動\n取消啟動');
		expect(await tab.eval<boolean>(FITS)).toBe(true);
		expect(hcomLaunches()).toBe(0);
		await shot(tab, `${width}-1-confirm-card`);
		await tab.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'dark' }] });
		await shot(tab, `${width}-1-confirm-card-dark`);
		await tab.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'light' }] });
		await click('[data-trust-confirm] button.primary');
		expect((await started).status).toBe(200);
		await tab.until(`!document.querySelector('[data-trust-confirm]')`, 'the card gone');
		expect(trusted(kept)).toBe(true);
		expect(hcomLaunches()).toBe(1);

		// Cancel: the folder stays untrusted and nothing starts.
		writeFileSync(join(commandDir, 'hcom-calls.jsonl'), '');
		const refused = projectWithSettings();
		const stopped = launch(refused);
		await tab.until(`!!document.querySelector('[data-trust-confirm]')`, 'the second card');
		expect(await text('[data-trust-confirm] [data-folder]')).toBe(refused);
		await click('[data-trust-confirm] button:not(.primary)');
		const { status, body } = await stopped;
		expect(status).toBe(502);
		expect(body.entry.error).toContain('你取消了');
		await tab.until(`!document.querySelector('[data-trust-confirm]')`, 'the card gone');
		expect(trusted(refused)).toBe(false);
		expect(readFileSync(join(commandDir, 'hcom-calls.jsonl'), 'utf8').trim()).toBe('');
	}, 60_000);
}
