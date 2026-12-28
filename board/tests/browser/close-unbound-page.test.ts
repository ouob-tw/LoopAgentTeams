// A delivered controller LAT no longer binds, on the roster by its report alone (#1008), is closed
// from its page in a real browser: idle, with its agy still running in a pane moved since it was
// started, and closed, with its client gone. One closed for its event task offers no close. Herdr,
// hcom and the helper are fakes; the agy is a child of this test holding its conversation's lock.
import { afterEach, expect, test } from 'bun:test';
import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { CHROME, launchChrome, shot, type Browser, type Tab } from '../browser.ts';
import { closedForTask, ctrlClosed } from '../event-away-fixture.ts';
import { cleanupEventBoard, eventually, setup } from '../event-task-fixture.ts';
import { NODE, startFixture, until, type Fixture } from '../harness.ts';
import { withOwner } from '../with-owner.ts';

let fixture: Fixture | undefined;
let browser: Browser | undefined;
let agy: ChildProcess | undefined;
afterEach(async () => {
	agy?.kill();
	await browser?.close();
	await fixture?.cleanup();
	await cleanupEventBoard();
	fixture = browser = agy = undefined;
});

async function open(board: Fixture, cookie: string, id: string): Promise<Tab> {
	browser = await launchChrome();
	const { tab } = browser;
	const [name, value] = cookie.split('=');
	await tab.send('Network.setCookie', { name, value, url: board.url });
	await tab.navigate(`${board.url}/?controller=${id}`);
	await tab.boardStarted();
	await tab.until(`!!document.querySelector('.people [data-controller="mimi"], .people [data-controller="ctrl"]')`, 'its card');
	return tab;
}
const CLOSE = '.detail [data-action="close"]';

for (const state of ['idle', 'closed'] as const) {
	test.skipIf(!CHROME)(`a report-only ${state} controller is closed from its page and its card leaves`, async () => {
		fixture = await startFixture({});
		const cookie = await fixture.login();
		const id = randomUUID();
		const { workspace } = fixture.bound('proj', 'mimi');
		fixture.report(id, { tag: 'DONE', summary: '做完了', hcom_name: 'mimi', client: 'agy', workspace });
		const herdr = { agents: [] as object[], panes: ['wB:p2', 'wB:p9'].map((pane_id) => ({ pane_id, tab_id: `t-${pane_id}`, workspace_id: 'wB', cwd: workspace })), workspaces: [{ workspace_id: 'wB', number: 1, label: 'Beta' }], tabs: [{ tab_id: 't-wB:p2', workspace_id: 'wB', label: 'mimi' }, { tab_id: 't-wB:p9', workspace_id: 'wB', label: 'other' }] };
		if (state === 'idle') {
			for (const dir of ['bin', 'presence']) mkdirSync(join(fixture.dir, dir));
			writeFileSync(join(fixture.dir, 'bin', 'agy'), `require('node:fs').openSync(process.argv[2], 'a'); console.log('up'); setInterval(() => {}, 1e6);`);
			agy = spawn(...withOwner([NODE, join(fixture.dir, 'bin', 'agy'), join(fixture.dir, 'presence', `${id}.lock`)]), { stdio: ['ignore', 'pipe', 'ignore'] });
			let up = false;
			agy.stdout!.on('data', () => (up = true));
			await until(() => up, 5_000, 'the stand-in agy');
			const pid = agy.pid!;
			symlinkSync(`/proc/${pid}`, join(fixture.dir, 'processes', String(pid)));
			herdr.agents.push({ agent: 'agy', agent_status: 'idle', cwd: workspace, pane_id: 'wB:p2', tab_id: 't-wB:p2', workspace_id: 'wB' });
			Object.assign(herdr, { processes: { 'wB:p2': { pane_id: 'wB:p2', shell_pid: 1, foreground_process_group_id: pid, foreground_processes: [{ pid, name: 'agy', argv: ['agy'] }] } }, endOnClose: { 'wB:p2': pid } });
			Object.assign(herdr, { screens: { 'wB:p2': [['─'.repeat(45), '>', '─'.repeat(45), 'Gemini Helium L · /tmp · 5h 100% · 7d 26%'].join('\n')] } });
			fixture.setHcom({ agents: [{ name: 'vabo', session_id: id, status: 'listening', launch_context: { pane_id: 'wA:p1' } }] });
		} else fixture.setHcom({ agents: [] });
		writeFileSync(join(fixture.dir, 'herdr.json'), JSON.stringify(herdr));
		const [card] = (await fixture.refresh(cookie)).controllers;
		expect(card).toMatchObject({ id, status: state });
		expect(card.session_status).toBeUndefined();

		const tab = await open(fixture, cookie, id);
		if (state === 'closed') {
			await tab.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
			await tab.eval(`(() => {
				const fetchBoard = window.fetch.bind(window);
				window.fetch = async (...args) => {
					const response = await fetchBoard(...args);
					if (response.url.endsWith('/api/agents/close')) window.closeResult = await response.clone().json();
					return response;
				};
			})()`);
		}
		await tab.until(`document.querySelector('${CLOSE}')?.textContent.trim() === '關閉'`, 'its close');
		expect(await tab.eval(`document.querySelector('.detail').innerText.includes('無法從這裡關閉')`)).toBe(false);
		await shot(tab, `unbound-${state}`);
		await tab.eval(`document.querySelector('${CLOSE}').click()`);
		await tab.until(`!!document.querySelector('.detail [data-action="confirm-close"]')`, 'the confirmation');
		await tab.eval(`document.querySelector('.detail [data-action="confirm-close"]').click()`);
		await tab.until(`!document.querySelector('.people [data-controller="mimi"]')`, 'its card to leave');
		if (state === 'closed') {
			expect(await tab.eval('({ ok: window.closeResult.ok, reason: window.closeResult.reason })')).toEqual({ ok: true, reason: null });
			await tab.until(`document.querySelector('.toast[data-kind="ok"]')?.innerText.includes('已關閉 mimi。')`, 'the success notice');
			await shot(tab, 'close-success-390');
		}
		const calls = join(fixture.dir, 'herdr-calls.jsonl');
		const closes = (existsSync(calls) ? readFileSync(calls, 'utf8').trim().split('\n') : []).filter((line) => line.includes('"close"'));
		expect(closes).toEqual(state === 'idle' ? ['["pane","close","wB:p2"]'] : []);
	}, 60_000);
}

test.skipIf(!CHROME)('a close stopped by a client nothing tells the conversation of says so on the page, and works once that client ended', async () => {
	fixture = await startFixture({});
	const cookie = await fixture.login();
	const id = randomUUID();
	const { workspace } = fixture.bound('proj', 'mimi');
	fixture.report(id, { tag: 'DONE', summary: '做完了', hcom_name: 'mimi', client: 'agy', workspace });
	fixture.setHcom({ agents: [] });
	mkdirSync(join(fixture.dir, 'bin'));
	writeFileSync(join(fixture.dir, 'bin', 'agy'), `console.log('up'); setInterval(() => {}, 1e6);`);
	agy = spawn(...withOwner([NODE, join(fixture.dir, 'bin', 'agy')]), { stdio: ['ignore', 'pipe', 'ignore'] });
	let up = false;
	agy.stdout!.on('data', () => (up = true));
	await until(() => up, 5_000, 'the stand-in agy');
	symlinkSync(`/proc/${agy.pid}`, join(fixture.dir, 'processes', String(agy.pid)));
	await fixture.refresh(cookie);
	const tab = await open(fixture, cookie, id);
	const press = async () => {
		await tab.until(`!!document.querySelector('${CLOSE}')`, 'its close');
		await tab.eval(`document.querySelector('${CLOSE}').click()`);
		await tab.until(`!!document.querySelector('.detail [data-action="confirm-close"]')`, 'the confirmation');
		await tab.eval(`document.querySelector('.detail [data-action="confirm-close"]').click()`);
	};
	await press();
	await tab.until(`document.querySelector('.toast[data-kind="failed"]')?.innerText.includes('PID ${agy.pid}')`, 'the reason');
	for (const width of [1280, 390]) {
		await tab.send('Emulation.setDeviceMetricsOverride', { width, height: 844, deviceScaleFactor: 1, mobile: width < 761 });
		await shot(tab, `unknown-client-${width}`);
		expect(await tab.eval(`(() => { const box = document.querySelector('.toast[data-kind="failed"]').getBoundingClientRect(); return box.left >= 0 && box.right <= innerWidth && box.top >= 0 && box.bottom <= innerHeight; })()`)).toBe(true);
	}
	await tab.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 844, deviceScaleFactor: 1, mobile: false });
	agy.kill();
	await until(() => agy!.signalCode !== null, 5_000, 'the agy to end');
	await press();
	await tab.until(`!document.querySelector('.people [data-controller="mimi"]')`, 'its card to leave');
}, 60_000);

test.skipIf(!CHROME)('a report-only controller closed for its event task offers no close', async () => {
	const s = await setup({ LAT_BOARD_EVENT_AWAY_CLOSE_SECONDS: '0.1' });
	await closedForTask(s, { name: '等檔案' });
	s.board.report('session-ctrl', { tag: 'DONE', summary: '交付', hcom_name: 'ctrl', workspace: s.ctrl.folder });
	s.board.list([]);
	ctrlClosed(s);
	await eventually(async () => (await s.board.refresh(s.cookie)).controllers.some((controller) => controller.id === 'session-ctrl' && !!controller.eventWait), 'ctrl waiting for its task');
	const tab = await open(s.board, s.cookie, 'session-ctrl');
	await tab.until(`document.querySelector('.detail')?.innerText.includes('等檔案')`, 'its page with the task');
	expect(await tab.eval(`!!document.querySelector('${CLOSE}')`)).toBe(false);
}, 60_000);
