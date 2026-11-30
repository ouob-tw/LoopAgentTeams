// 直打 and a controller closed for its event task (#783, #792) in headless Chrome with touch on the
// built board, with fakes for every command. The note about whom the message line goes to is out of
// the way while 直打 types to someone else, and moves nothing as it goes and comes. When the agent
// typed to closes for its own task, 直打 ends, nothing more is typed, and the reason and the way to
// the task show. `DIRECT_TYPING_SHOTS` names a folder for screenshots.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, expect, test } from 'bun:test';
import { launchChrome, TEST_MS, type Browser, type Tab } from '../browser.ts';
import { away, closedOnce, ctrlClosed, ctrlListed, ctrlRunning, resumeTask, seenInHerdr } from '../event-away-fixture.ts';
import { call, cleanupEventBoard, eventually, setup, type Board } from '../event-task-fixture.ts';
import { jsonLines, logged, sleep } from '../harness.ts';
import { standIns } from '../stand-ins.ts';
import { listed } from '../task-proposal-fixture.ts';

const SHOTS = process.env.DIRECT_TYPING_SHOTS;
const REASON = '要提早叫回，到該任務按「立即觸發」';
const NOTE = '.cmd [data-note="event-wait"]';
const programs = standIns();
let browser: Browser | undefined;
let tab: Tab;
afterEach(async () => {
	try {
		expect(tab?.errors ?? []).toEqual([]);
	} finally {
		await browser?.close();
		browser = undefined;
		await cleanupEventBoard();
	}
});
afterAll(() => {
	const called = programs.calls();
	programs.remove();
	expect(called).toEqual([]);
});

/** Change what the fake Herdr has. */
function herdr(s: Board, change: (plan: any) => void) {
	const file = join(s.board.dir, 'herdr.json');
	const plan = JSON.parse(readFileSync(file, 'utf8'));
	change(plan);
	writeFileSync(file, JSON.stringify(plan));
}
/** What was typed into any pane. */
const typed = (s: Board) => (jsonLines(join(s.board.dir, 'herdr-calls.jsonl')) as string[][]).filter((args) => ['pane send-text', 'pane send-keys'].includes(args.slice(0, 2).join(' ')));
const snapshot = async (s: Board) => (await call(s.board, 'POST', '/api/refresh', { cookie: s.cookie })).json();

/** ctrl running in its pane and luna in hers, both with a screen; ctrl bound unless `bound` is false,
 *  and its event task ready for it to go away for. */
async function start(bound = true) {
	const s = await setup({ LAT_BOARD_EVENT_AWAY_CLOSE_SECONDS: '0.1', PATH: programs.env.PATH });
	mkdirSync(join(s.board.dir, 'transcripts'), { recursive: true });
	for (const id of ['session-ctrl', 'session-luna']) writeFileSync(join(s.board.dir, `transcripts/${id}.jsonl`), JSON.stringify({ kind: 'user', time: null, text: '開始' }) + '\n');
	ctrlRunning(s);
	herdr(s, (plan) => {
		plan.tabs.push({ tab_id: 'wW:t-luna', label: 'luna', workspace_id: 'wW' });
		plan.panes.push({ pane_id: 'wW:p-luna', workspace_id: 'wW', cwd: s.luna.folder, tab_id: 'wW:t-luna' });
		plan.agents.push({ agent: 'codex', agent_status: 'idle', cwd: s.luna.folder, pane_id: 'wW:p-luna', tab_id: 'wW:t-luna', workspace_id: 'wW', agent_session: { value: 'session-luna' } });
		plan.screens = { 'wW:p-ctrl': ['ctrl here'], 'wW:p-luna': ['luna here'] };
	});
	if (bound) s.board.setHelper({ output: { controllers: [s.board.bound('shopee', 'grp-ctrl', { session_id: 'session-ctrl' })] } });
	await seenInHerdr(s);
	const task = await resumeTask(s, { type: 'file', path: join(s.work, 'out.txt') });
	return { s, task };
}
/** ctrl closes for its task; its pane goes too, unless Herdr `keeps` it listed, all along: the board
 *  then says it could not close it, the wait's record stays, and it leaves hcom's list by itself. */
async function closeForTask(s: Board, task: string, keeps: boolean) {
	if (keeps) s.board.setHcom({ agents: [ctrlListed(s), listed(s.luna)], kill: { stays: true } });
	expect(await away(s, task)).toMatchObject({ ok: true });
	if (keeps) await eventually(async () => logged(s.board.serverOutput(), 'event_task_away_unclosed').length > 0, 'the board to give up on its pane', 25_000);
	else await closedOnce(s);
	ctrlClosed(s);
	await eventually(async () => {
		const now = await snapshot(s);
		return now.agents.some((agent: { id: string }) => agent.id === 'session-ctrl') === keeps;
	}, 'the list without or with its pane');
}

async function visit(s: Board, agent: string, width: number) {
	// Holds the answers to the page's key requests while `window.holding`.
	const hold = `(() => {
		const real = fetch, held = [];
		window.release = () => { window.holding = false; for (const go of held.splice(0)) go(); };
		window.fetch = async (...args) => {
			const answer = await real(...args);
			if (window.holding && String(args[0]).includes('/api/agents/keys')) await new Promise((go) => held.push(go));
			return answer;
		};
	})()`;
	browser = await launchChrome({ scripts: [hold], screen: `document.body.innerText.slice(0, 600)` });
	tab = browser.tab;
	const [name, value] = s.cookie.split('=');
	await tab.send('Network.setCookie', { name, value, url: s.board.url });
	await tab.send('Emulation.setDeviceMetricsOverride', { width, height: width < 761 ? 780 : 1180, deviceScaleFactor: 1, mobile: true });
	await tab.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
	await tab.send('Emulation.setFocusEmulationEnabled', { enabled: true });
	await tab.send('Page.navigate', { url: `${s.board.url}/?agent=${agent}` });
	await tab.started();
	await tab.until(`!!document.querySelector('[data-tab=screen]')`, 'the 終端 tab');
	await tab.eval(`document.querySelector('[data-tab=screen]').click()`);
	await tab.until(`!!document.querySelector('.screen-panel pre') && document.querySelector('.direct-switch')?.disabled === false`, 'the screen and the switch');
}
async function shot(name: string) {
	if (!SHOTS) return;
	mkdirSync(SHOTS, { recursive: true });
	const { data } = (await tab.send('Page.captureScreenshot', { format: 'png' })) as { data: string };
	writeFileSync(join(SHOTS, `${name}.png`), Buffer.from(data, 'base64'));
}
const drawn = () => tab.eval(`new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => done(true))))`);
const insert = (text: string) => tab.send('Input.insertText', { text });
const noted = () => tab.eval<boolean>(`!!document.querySelector('${NOTE}')?.getClientRects().length`);
const switchAt = () => tab.eval<{ left: number; top: number; width: number; height: number }>(`(() => { const r = document.querySelector('.direct-switch').getBoundingClientRect(); return { left: r.left, top: r.top, width: r.width, height: r.height }; })()`);
async function turnOn() {
	await tab.pointerClick('.direct-switch');
	await tab.until(`document.activeElement?.className.includes('direct-box')`, 'its box with the focus');
}

/** luna's 終端分頁, with a line to ctrl, which waits for its task: the note shows. */
async function lineToWaiting(width: number) {
	const { s, task } = await start();
	await closeForTask(s, task, false);
	await eventually(async () => (await snapshot(s)).controllers.some((controller: { eventWait?: unknown }) => controller.eventWait), 'ctrl waiting');
	await visit(s, 'session-luna', width);
	await tab.eval(`document.querySelector('.dock .message-box textarea').focus()`);
	await insert('@grp-ctrl 你好');
	await tab.until(`!!document.querySelector('${NOTE}')`, 'the note');
	await drawn();
	return s;
}

for (const width of [360, 820]) {
	test(`${width} wide: the note about another controller is a line of its own over the box, also once 直打 was on`, async () => {
		await lineToWaiting(width);
		const place = () => tab.eval<string[]>(`(() => {
			const found = [], line = document.querySelector('.cmd').getBoundingClientRect(), style = getComputedStyle(document.querySelector('.cmd'));
			const note = document.querySelector('.cmd .event-wait').getBoundingClientRect();
			if (note.width < line.width - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight) - 1) found.push('the note is ' + note.width + 'px of ' + line.width);
			for (const part of document.querySelectorAll('.cmd .box, .cmd .direct-switch, .cmd .attach-slot, .cmd .pill-slot')) {
				const r = part.getBoundingClientRect();
				if (r.width && r.top < note.bottom) found.push(part.className + ' is not under the note');
			}
			if (document.documentElement.scrollWidth > innerWidth) found.push('the page is too wide');
			return found;
		})()`);
		expect(await place()).toEqual([]);
		await turnOn();
		await tab.pointerClick('.direct-switch');
		await tab.until(`!document.querySelector('.direct-box') && !!document.querySelector('${NOTE}')`, 'it off and the note back');
		await drawn();
		expect(await place()).toEqual([]);
	}, TEST_MS);

	test(`${width} wide: the note about another controller is gone while 直打 is on or paused, and back when off; nothing moves under a second press`, async () => {
		const s = await lineToWaiting(width);
		await shot(`wait-other-${width}-1-off`);
		const at = await switchAt();
		expect(Math.min(at.width, at.height)).toBeGreaterThanOrEqual(44);
		expect(at.left >= 0 && at.top >= 0 && at.left + at.width <= width).toBe(true);
		// Near its top and near its bottom: a line that moved would leave one of them.
		for (const y of [at.top + 4, at.top + at.height - 4]) {
			for (const on of [true, false]) {
				for (const type of ['mousePressed', 'mouseReleased']) await tab.send('Input.dispatchMouseEvent', { type, x: at.left + at.width / 2, y, button: 'left', clickCount: 1 });
				await tab.until(`!!document.querySelector('.direct-box') === ${on}`, on ? 'it on' : 'it off');
				await drawn();
				expect({ noted: await noted(), at: await switchAt() }).toEqual({ noted: !on, at });
			}
		}
		await turnOn();
		await drawn();
		await shot(`wait-other-${width}-2-on`);
		herdr(s, (plan) => (plan.fail = { 'pane send-text': { exit: 1, stderr: 'refused' } }));
		await insert('x');
		await tab.until(`!!document.querySelector('.direct-note.paused')`, 'the pause');
		await drawn();
		expect({ noted: await noted(), at: await switchAt() }).toEqual({ noted: false, at });
		await shot(`wait-other-${width}-3-paused`);
		await tab.pointerClick('.direct-switch');
		await tab.until(`!document.querySelector('.direct-box')`, 'it off');
		await drawn();
		expect({ noted: await noted(), at: await switchAt() }).toEqual({ noted: true, at });
		expect(await tab.eval(`document.querySelector('.dock .message-box textarea').value`)).toBe('@grp-ctrl 你好');
		await shot(`wait-other-${width}-4-off-again`);
		expect(typed(s)).toEqual([['pane', 'send-text', 'wW:p-luna', 'x']]);
	}, TEST_MS);

	for (const keeps of [true, false]) {
		test(`${width} wide: the controller typed to closes for its event task, its pane ${keeps ? 'still listed' : 'gone'}: 直打 ends, nothing more is typed, and the reason and the way to its task show`, async () => {
			const { s, task } = await start();
			await visit(s, 'session-ctrl', width);
			await turnOn();
			await tab.eval(`window.holding = true`);
			await insert('a');
			await eventually(async () => typed(s).length === 1, 'the first text');
			// Behind the one under way: never sent, so it must come back.
			await insert('b');
			await insert('c');
			await closeForTask(s, task, keeps);
			await tab.until(`!document.querySelector('.direct-box') && !document.querySelector('.direct-switch')`, '直打 and its switch gone');
			await tab.eval(`window.release()`);
			await tab.until(`[...document.querySelectorAll('[data-note="event-wait"]')].some((note) => note.getClientRects().length && note.innerText.includes('${REASON}') && note.querySelector('a, button'))`, 'the reason with the way to its task');
			await sleep(500);
			await drawn();
			await shot(`wait-own-${width}-${keeps ? 'listed' : 'gone'}`);
			expect(typed(s)).toEqual([['pane', 'send-text', 'wW:p-ctrl', 'a']]);
			// On its page, beside the reason, never in the draft the controllers share.
			expect(await tab.eval(`document.querySelector('.kept section .text')?.textContent`)).toBe('bc');
			expect(await tab.eval(`document.querySelector('.dock .message-box textarea').value`)).toBe('');
			expect(await tab.eval(`document.documentElement.scrollWidth > innerWidth`)).toBe(false);
		}, TEST_MS);
	}
}

test("a controller's unsent text goes into the shared draft only with its full name first, which the area says; a draft for another controller takes none", async () => {
	const { s } = await start();
	await visit(s, 'session-ctrl', 360);
	await turnOn();
	await tab.eval(`window.holding = true`);
	await insert('a');
	await eventually(async () => typed(s).length === 1, 'the first text');
	await insert('b');
	await tab.pointerClick('.direct-switch');
	await tab.until(`document.querySelector('.kept section .text')?.textContent === 'b'`, 'the area');
	const add = () => tab.eval<[boolean, string]>(`[document.querySelector('.kept button.add').disabled, document.querySelector('.kept .why')?.textContent ?? '']`);
	expect(await add()).toEqual([false, '會在開頭加上 @grp-ctrl']);
	await shot('kept-controller-360');
	const box = `document.querySelector('.dock .message-box textarea')`;
	await tab.eval(`${box}.focus()`);
	await insert('@someone 你好');
	await tab.until(`document.querySelector('.kept button.add').disabled`, 'the button off');
	expect((await add())[1]).toBe('要先改掉輸入列開頭的 @');
	await shot('kept-controller-off-360');
	await tab.eval(`(${box}.select(), document.execCommand('delete'))`);
	await insert('草稿');
	await tab.until(`!document.querySelector('.kept button.add').disabled`, 'the button on');
	// It does nothing just after the area appeared.
	await sleep(700);
	await tab.eval(`document.querySelector('.kept button.add').click()`);
	await tab.until(`${box}.value === '@grp-ctrl 草稿\\nb' && !document.querySelector('.kept')`, 'the line for it');
	await tab.eval(`window.release()`);
	expect(typed(s)).toEqual([['pane', 'send-text', 'wW:p-ctrl', 'a']]);
}, TEST_MS);

test('a waiting one the page cannot tell of, neither bound nor with a report, its pane still listed: the server types nothing, and 直打 pauses with the reason and the text back', async () => {
	const { s, task } = await start(false);
	await closeForTask(s, task, true);
	await visit(s, 'session-ctrl', 360);
	await turnOn();
	await insert('x');
	await tab.until(`!!document.querySelector('.direct-note.paused')`, 'the pause');
	await drawn();
	expect(await tab.eval(`document.querySelector('.toasts').innerText`)).toContain(REASON);
	expect(await tab.eval(`document.querySelector('.direct-box').value`)).toBe('x');
	await shot('wait-unknown-360');
	expect(typed(s)).toEqual([]);
}, TEST_MS);
