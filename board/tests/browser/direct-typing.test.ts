// 直打 on a phone's 終端分頁: headless Chrome with touch on the built board, with fake Herdr, hcom and
// inject commands. What the box types reaches the pane once and in order, what cannot be sent stays, and
// only the agent it was typed for ever gets it. Text goes in as a phone's keyboard puts it in (inserted,
// or composed), never as key presses. `DIRECT_TYPING_SHOTS` names a folder for screenshots.
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from 'bun:test';
import { jsonLines, sleep, startFixture, type Fixture } from '../harness.ts';
import { standIns } from '../stand-ins.ts';
import { launchChrome, TEST_MS, type Browser, type Tab } from '../browser.ts';

const SHOTS = process.env.DIRECT_TYPING_SHOTS;
const IDS = ['s-plain', 's-other'];
const pane = (id: string) => `wA:p-${id}`;
const PANE = pane('s-plain');
const programs = standIns();

let fixture: Fixture;
let cookie: string;
let browser: Browser | undefined;
let tab: Tab;

function setHerdr(extra: object = {}) {
	const agents = IDS.map((id) => ({ agent: 'claude', agent_session: { kind: 'id', value: id }, agent_status: 'idle', cwd: `/home/someone/projects/${id}`, pane_id: pane(id), tab_id: `wA:t-${id}`, workspace_id: 'wA' }));
	writeFileSync(
		join(fixture.dir, 'herdr.json'),
		JSON.stringify({
			agents,
			panes: agents.map(({ pane_id, cwd, tab_id }) => ({ pane_id, workspace_id: 'wA', cwd, tab_id })),
			workspaces: [{ workspace_id: 'wA', number: 1, label: 'Alpha' }],
			tabs: agents.map(({ tab_id }) => ({ tab_id, workspace_id: 'wA', label: tab_id })),
			screens: Object.fromEntries(IDS.map((id) => [pane(id), [Array.from({ length: 40 }, (_, row) => `line ${row}`).join('\r\n')]])),
			...extra
		})
	);
}
const herdrCalls = (): string[][] => jsonLines(join(fixture.dir, 'herdr-calls.jsonl'));
/** Exactly these calls, and no more a moment later. */
async function expectCalls(calls: string[][]) {
	const deadline = Date.now() + 5_000;
	while (herdrCalls().length < calls.length && Date.now() < deadline) await sleep(50);
	await sleep(300);
	expect(herdrCalls()).toEqual(calls);
}

beforeAll(async () => {
	fixture = await startFixture({ env: { LAT_BOARD_HERDR_TIMEOUT_SECONDS: '2', ...programs.env } });
	cookie = await fixture.login('direct-typing');
	mkdirSync(join(fixture.dir, 'transcripts'), { recursive: true });
	for (const id of IDS) writeFileSync(join(fixture.dir, 'transcripts', `${id}.jsonl`), JSON.stringify({ kind: 'user', time: new Date().toISOString(), text: '改一下這行' }) + '\n');
	fixture.setHcom({ agents: [] });
	setHerdr();
	await fixture.refresh(cookie);
	if (SHOTS) mkdirSync(SHOTS, { recursive: true });
}, 30_000);
afterAll(async () => {
	await fixture?.cleanup();
	const called = programs.calls();
	programs.remove();
	expect(called).toEqual([]);
});
beforeEach(() => {
	rmSync(join(fixture.dir, 'herdr-calls.jsonl'), { force: true });
	setHerdr();
});
afterEach(async () => {
	if (!browser) return;
	try {
		expect(tab.errors).toEqual([]);
	} finally {
		await browser.close();
		browser = undefined;
	}
});

/** Holds the answers to the page's key requests while `window.holding`, until `window.release()`. */
const HOLD = `(() => {
	const real = fetch;
	const held = [];
	window.release = () => { window.holding = false; for (const go of held.splice(0)) go(); };
	window.fetch = async (...args) => {
		const answer = await real(...args);
		if (window.holding && String(args[0]).includes('/api/agents/keys')) await new Promise((go) => held.push(go));
		return answer;
	};
})()`;

async function visit({ width = 390, height = 844, scripts = [] as string[] } = {}) {
	browser = await launchChrome({ scripts: [HOLD, ...scripts], screen: `document.querySelector('.dock')?.innerText ?? ''` });
	tab = browser.tab;
	const [name, value] = cookie.split('=');
	await tab.send('Network.setCookie', { name, value, url: fixture.url });
	await tab.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: true });
	await tab.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
	await tab.send('Emulation.setFocusEmulationEnabled', { enabled: true });
	await tab.send('Page.navigate', { url: `${fixture.url}/?agent=s-plain` });
	await tab.started();
	await openScreen();
}
async function openScreen() {
	await tab.until(`!!document.querySelector('[data-tab=screen]')`, 'the 終端 tab');
	await tab.eval(`document.querySelector('[data-tab=screen]').click()`);
	await tab.until(`!!document.querySelector('.screen-panel pre') && !!document.querySelector('.direct-switch')`, 'the screen');
}
async function shot(name: string) {
	if (!SHOTS) return;
	const { data } = (await tab.send('Page.captureScreenshot', { format: 'png' })) as { data: string };
	writeFileSync(join(SHOTS, `${name}.png`), Buffer.from(data, 'base64'));
}
const drawn = () => tab.eval(`new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => done(true))))`);
/** As a user would, sliding the row to the switch first where it is out of sight. */
const toggle = async () => {
	await tab.eval(`document.querySelector('.direct-switch').scrollIntoView({ block: 'nearest', inline: 'nearest' })`);
	await tab.pointerClick('.direct-switch');
};
async function turnOn() {
	await toggle();
	await tab.until(`document.activeElement?.className.includes('direct-box')`, 'its box with the focus');
}
const insert = (text: string) => tab.send('Input.insertText', { text });
const compose = (text: string) => tab.send('Input.imeSetComposition', { text, selectionStart: text.length, selectionEnd: text.length });
const enter = () => tab.eval(`document.execCommand('insertLineBreak')`);
/** As Gboard tells of a Backspace in an empty box. */
const backspace = () => tab.eval(`document.querySelector('.direct-box').dispatchEvent(new InputEvent('beforeinput', { inputType: 'deleteContentBackward', bubbles: true, cancelable: true }))`);
const value = () => tab.eval<string | undefined>(`document.querySelector('.direct-box')?.value`);
const draft = () => tab.eval<string>(`document.querySelector('.dock .message-box textarea').value`);
const focused = () => tab.eval<boolean>(`document.activeElement === document.querySelector('.direct-box')`);
const isOn = () => tab.eval<boolean>(`document.querySelector('.direct-switch')?.getAttribute('aria-checked') === 'true'`);
const paused = () => tab.until(`!!document.querySelector('.direct-note.paused')`, 'the pause');
/** The phone's on-screen keyboard, as the visual viewport shows it: headless Chrome has none. */
const keyboard = (px: number) =>
	tab.eval(`(() => {
		Object.defineProperty(VisualViewport.prototype, 'height', { configurable: true, get: () => innerHeight - ${px} });
		visualViewport.dispatchEvent(new Event('resize'));
	})()`);
const text = (what: string, to = PANE) => ['pane', 'send-text', to, what];
const pressed = (key: string) => ['pane', 'send-keys', PANE, key];

test('off at first; on, text, Enter and Backspace go in order and the box empties; off again, the draft is as it was', async () => {
	await visit();
	expect(await isOn()).toBe(false);
	await tab.eval(`document.querySelector('.dock .message-box textarea').focus()`);
	await insert('草稿');
	await turnOn();
	expect(await tab.eval(`getComputedStyle(document.querySelector('.dock .send:not(.stop)')).display`)).toBe('none');
	expect(await tab.eval(`document.querySelector('.direct-note').innerText`)).toContain('打的字會直接進終端');
	await insert('今');
	await insert('row ');
	await enter();
	await backspace();
	await backspace();
	await insert('x');
	expect(await value()).toBe('');
	await expectCalls([text('今'), text('row '), pressed('enter'), pressed('backspace'), pressed('backspace'), text('x')]);
	await toggle();
	await tab.until(`!document.querySelector('.direct-box')`, 'it off');
	expect(await draft()).toBe('草稿');
	expect(await tab.eval(`document.activeElement === document.querySelector('.dock .message-box textarea')`)).toBe(true);
	// Leaving the 終端分頁 ends it, and it is off on coming back.
	await turnOn();
	await tab.eval(`document.querySelector('.detail [role=tab]:not([data-tab=screen])').click()`);
	await tab.until(`!document.querySelector('.direct-box')`, 'it off with the tab');
	await openScreen();
	expect(await isOn()).toBe(false);
}, TEST_MS);

test('what is being composed shows and does not go; the text chosen goes once', async () => {
	await visit();
	await turnOn();
	await compose('ㄋㄧˇ');
	expect(await value()).toBe('ㄋㄧˇ');
	await expectCalls([]);
	await insert('你');
	await expectCalls([text('你')]);
	expect(await value()).toBe('');
}, TEST_MS);

test('a failed request pauses with one notice: its text may have arrived and is not put back, what is typed next stays, and nothing goes again', async () => {
	await visit();
	await turnOn();
	setHerdr({ fail: { 'pane send-text': { exit: 1, stderr: 'refused' } } });
	await insert('一');
	await paused();
	await insert('二');
	await enter();
	await insert('三');
	expect(await value()).toBe('二\n三');
	expect(await tab.eval(`[...document.querySelectorAll('.dock *')].filter((part) => !part.children.length && part.textContent.includes('按鍵可能沒送到')).length`)).toBe(1);
	// Sending works again: 直打 still waits for the user, and gives its text to the draft.
	setHerdr();
	await sleep(1_000);
	await expectCalls([text('一')]);
	await toggle();
	await tab.until(`!document.querySelector('.direct-box')`, 'it off');
	await drawn();
	expect(await draft()).toBe('二\n三');
	await expectCalls([text('一')]);
}, TEST_MS);

test('with no answer, the text under way is not put back, as it may have arrived; what was queued behind it is', async () => {
	await visit({ scripts: [`(() => { const real = fetch; window.fetch = async (...args) => { if (!String(args[0]).includes('/api/agents/keys')) return real(...args); await new Promise((go) => (window.drop = go)); throw new TypeError('Failed to fetch'); }; })()`] });
	await turnOn();
	await insert('a');
	await insert('b');
	await tab.until(`!!window.drop`, 'the request');
	await tab.eval(`window.drop()`);
	await paused();
	expect(await value()).toBe('b');
	await expectCalls([]);
}, TEST_MS);

/** Answers the page's key requests itself, once `window.answer()` is called, as `answered` says; none reaches the board. */
const answering = (answered: string) => `(() => {
	const real = fetch;
	window.fetch = async (...args) => {
		if (!String(args[0]).includes('/api/agents/keys')) return real(...args);
		await new Promise((go) => (window.answer = go));
		return ${answered};
	};
})()`;
for (const [name, answered, back] of [
	['the board refuses it whole', `new Response('{"error":"invalid_keys"}', { status: 400 })`, 'abc'],
	['a proxy answers', `new Response('Bad Gateway', { status: 502 })`, 'bc']
] as const) {
	test(`${name}: what is proven not sent comes back once, before what is being composed, which goes on; its keys are named, not sent`, async () => {
		await visit({ scripts: [answering(answered)] });
		await turnOn();
		await insert('a');
		await insert('b');
		await enter();
		await insert('c');
		await backspace();
		await tab.until(`!!window.answer`, 'the request');
		await compose('ㄋㄧ');
		await tab.eval(`window.answer()`);
		await paused();
		expect(await value()).toBe('ㄋㄧ');
		expect(await tab.eval(`document.querySelector('.direct-note').innerText`)).toContain('沒有送出：Enter、Backspace');
		await compose('ㄋㄧˇ');
		expect(await value()).toBe('ㄋㄧˇ');
		await insert('你');
		expect(await value()).toBe(`${back}你`);
		await insert('later');
		expect(await value()).toBe(`${back}你later`);
		await shot(`paused-text-keys-${back}`);
		await expectCalls([]);
	}, TEST_MS);
}

/** Everything both storages hold. */
const stored = () => tab.eval<string>(`JSON.stringify([{ ...sessionStorage }, { ...localStorage }])`);

test("turned off or left with a request under way: the rest is taken back, and a failure then leaves the other agent's 直打 alone; none of it is written down", async () => {
	await visit({ scripts: [answering(`new Response('', { status: 502 })`)] });
	await turnOn();
	await insert('aaa');
	await insert('secret');
	await enter();
	await tab.until(`!!window.answer`, 'the request');
	await tab.eval(`document.querySelector('.inbox [data-agent="s-other"]').click()`);
	await tab.until(`location.search.includes('s-other')`, 'the other agent');
	await openScreen();
	await turnOn();
	await compose('ㄏㄠ');
	await tab.eval(`window.answer()`);
	await tab.until(`document.body.innerText.includes('按鍵可能沒送到')`, 'the failure');
	expect(await value()).toBe('ㄏㄠ');
	expect(await tab.eval(`!!document.querySelector('.direct-note.paused')`)).toBe(false);
	await compose('');
	await toggle();
	await tab.until(`!document.querySelector('.direct-box')`, 'it off');
	expect(await draft()).toBe('');
	await tab.eval(`document.querySelector('.inbox [data-agent="s-plain"]').click()`);
	await tab.until(`document.querySelector('.dock .message-box textarea').value === 'secret'`, 'the text on its own page');
	// One notice says it was added and names the key, without the text.
	const notice = await tab.eval<string>(`[...document.querySelectorAll('.dock *')].filter((part) => !part.children.length && part.textContent.includes('直打沒送出的字已加到草稿最後')).map((part) => part.textContent).join('|')`);
	expect(notice).toContain('直打沒有送出：Enter');
	expect(notice).not.toContain('|');
	expect(notice).not.toContain('secret');
	await drawn();
	expect(await stored()).not.toContain('secret');
	await expectCalls([]);
}, TEST_MS);

test('switching agents with a request under way: each pane gets only what was typed for it, and what was queued goes nowhere', async () => {
	await visit();
	await turnOn();
	await tab.eval(`window.holding = true`);
	await insert('a');
	await expectCalls([text('a')]);
	await insert('b');
	await compose('ㄋㄧ');
	await tab.eval(`document.querySelector('.inbox [data-agent="s-other"]').click()`);
	await tab.until(`location.search.includes('s-other')`, 'the other agent');
	await openScreen();
	expect(await isOn()).toBe(false);
	expect(await draft()).toBe('');
	await tab.eval(`window.release()`);
	await turnOn();
	await insert('c');
	await expectCalls([text('a'), text('c', pane('s-other'))]);
	await tab.eval(`document.querySelector('.inbox [data-agent="s-plain"]').click()`);
	await tab.until(`document.querySelector('.dock .message-box textarea').value === 'bㄋㄧ'`, 'the rest on its own page');
	await expectCalls([text('a'), text('c', pane('s-other'))]);
}, TEST_MS);

test('unsent text goes on a line of its own after the draft; of that draft only what it was before is saved, until it is sent or emptied', async () => {
	await visit({ scripts: [answering(`new Response('{"error":"invalid_keys"}', { status: 400 })`)] });
	await tab.eval(`document.querySelector('.dock .message-box textarea').focus()`);
	await insert('草稿');
	await turnOn();
	await insert('secret');
	await tab.until(`!!window.answer`, 'the request');
	await tab.eval(`window.answer()`);
	await paused();
	expect(await value()).toBe('secret');
	expect(await stored()).not.toContain('secret');
	await toggle();
	await tab.until(`document.querySelector('.dock .message-box textarea').value === '草稿\\nsecret'`, 'the text in the draft');
	await insert('!');
	await drawn();
	expect(await stored()).not.toContain('secret');
	expect(await stored()).toContain('草稿');
	expect(await tab.eval(`document.querySelector('.dock .message-box textarea').hasAttribute('data-kept')`)).toBe(true);
	await tab.eval(`document.querySelector('.dock .message-box textarea').select()`);
	await tab.eval(`document.execCommand('delete')`);
	await insert('之後');
	await drawn();
	expect(await stored()).toContain('之後');
	expect(await stored()).not.toContain('secret');
}, TEST_MS);

test('a login that is over: the text is written down for the reload alone, put back once, and deleted as it is read', async () => {
	await visit({ scripts: [answering(`new Response('{"error":"unpaired"}', { status: 401 })`)] });
	await turnOn();
	await insert('secret');
	await tab.until(`!!window.answer`, 'the request');
	expect(await stored()).not.toContain('secret');
	// The fake refuses without ending the real login, so the reload is back on the board at once.
	await tab.eval(`(delete document.body.dataset.hydrated, window.old = true, window.answer())`);
	await tab.until(`!window.old && document.body.dataset.hydrated !== undefined`, 'the page again');
	await tab.until(`document.querySelector('.dock .message-box textarea')?.value === 'secret'`, 'the text back');
	await drawn();
	expect(await stored()).not.toContain('secret');
	await tab.reload();
	expect(await draft()).toBe('');
	await expectCalls([]);
}, TEST_MS);

test("登出 deletes it, and text written down for the page's boxes is never put into 直打's, which would type it", async () => {
	const own = cookie;
	cookie = await fixture.login('direct-typing-logout');
	try {
		await visit({ scripts: [`window.__latStandalone = true`, `sessionStorage.setItem('lat-board:kept-text', JSON.stringify({ at: Date.now(), texts: { 'textarea|直打|0': 'rm' }, states: {} }))`] });
		await turnOn();
		await sleep(500);
		expect(await value()).toBe('');
		await expectCalls([]);
		await tab.eval(`sessionStorage.setItem('lat-board:direct-unsent', JSON.stringify({ at: Date.now(), kept: {} }))`);
		await tab.eval(`document.querySelector('button.logout').click()`);
		await tab.until(`location.pathname === '/login'`, 'the login screen');
		expect(await tab.eval(`sessionStorage.getItem('lat-board:direct-unsent')`)).toBeNull();
	} finally {
		cookie = own;
	}
}, TEST_MS);

/** Gboard's held Backspace: one delete about every 50 ms in the empty box, for `ms` or until it
 *  pauses. How many came before the pause. */
const holdBackspace = (ms: number, every = 50) => tab.eval<number>(`new Promise((done) => {
	const box = document.querySelector('.direct-box');
	const begun = performance.now();
	let sent = 0;
	const timer = setInterval(() => {
		if (performance.now() - begun > ${ms} || document.querySelector('.direct-note.paused')) return clearInterval(timer), done(sent);
		sent++;
		box.dispatchEvent(new InputEvent('beforeinput', { inputType: 'deleteContentBackward', bubbles: true, cancelable: true }));
	}, ${every});
})`, 20_000);
/** The most that may pass between the last press and the last Backspace going in. */
const BOUND_MS = 1_000;
/** How late a busy host may make what a test sees. */
const SLACK_MS = 400;

test('a held Backspace that Herdr cannot keep up with: soon after the release none goes in, those left are named, and text typed next stays', async () => {
	await visit();
	await turnOn();
	setHerdr({ slowMs: { 'pane send-keys': 300 } });
	const sent = await holdBackspace(2_500);
	await sleep(BOUND_MS + SLACK_MS);
	const gone = herdrCalls().length;
	await insert('later');
	await sleep(2_000);
	expect(herdrCalls().length).toBe(gone);
	await paused();
	const note = await tab.eval<string>(`document.querySelector('.direct-note').innerText`);
	const named = Number(/Backspace ×(\d+)/.exec(note)?.[1]);
	expect({ sent, gone, named, sum: gone + named }).toMatchObject({ sum: sent });
	expect(herdrCalls().every((call) => call[1] === 'send-keys')).toBe(true);
	expect(await value()).toBe('later');
}, TEST_MS);

test('a held Backspace that is turned off goes on for no more than the request under way', async () => {
	await visit();
	await turnOn();
	setHerdr({ slowMs: { 'pane send-keys': 300 } });
	await holdBackspace(500);
	await toggle();
	await tab.until(`!document.querySelector('.direct-box')`, 'it off');
	const gone = herdrCalls().length;
	await sleep(2_500);
	expect(herdrCalls().length - gone).toBeLessThanOrEqual(1);
}, TEST_MS);

/** Keeps each key request's inputs, and how many are still under way. */
const COUNTING = `(() => {
	window.requests = [];
	window.open = 0;
	const real = fetch;
	window.fetch = async (...args) => {
		if (!String(args[0]).includes('/api/agents/keys')) return real(...args);
		window.requests.push(JSON.parse(args[1].body).keys.length);
		window.open++;
		try {
			return await real(...args);
		} finally {
			window.open--;
		}
	};
})()`;
const ENDS = {
	'it pauses': async () => {},
	'it is turned off': async () => {
		await toggle();
		await tab.until(`!document.querySelector('.direct-box')`, 'it off');
	},
	'the agent is switched': async () => {
		await tab.eval(`document.querySelector('.inbox [data-agent="s-other"]').click()`);
		await tab.until(`location.search.includes('s-other') && !document.querySelector('.direct-box')`, 'the other agent');
	}
};
for (const [way, end] of Object.entries(ENDS)) {
	test(`commands that slow down in a request already sized, then ${way}: that request alone still goes in, whole; nothing behind it does, then or when it ends`, async () => {
		await visit({ scripts: [COUNTING] });
		await turnOn();
		setHerdr({ slowMs: { 'pane send-keys': 500 } });
		// In one task, so all wait in the queue: three texts answered quickly let the next request hold more.
		await tab.eval(`(() => {
			const box = document.querySelector('.direct-box');
			for (const text of ['a', 'b', 'c']) {
				box.value = text;
				box.dispatchEvent(new InputEvent('input', { inputType: 'insertText', data: text, bubbles: true }));
			}
			for (let press = 0; press < 10; press++) box.dispatchEvent(new InputEvent('beforeinput', { inputType: 'deleteContentBackward', bubbles: true, cancelable: true }));
		})()`);
		await tab.until(`window.requests.length === 3 && window.open === 1`, 'the request with Backspaces under way');
		await end();
		if (way === 'it pauses') await paused();
		const sizes = await tab.eval<number[]>(`window.requests`);
		const carried = sizes[2];
		// More than one, or this shows nothing a request of one would not; never more than four.
		expect(sizes.slice(0, 2)).toEqual([1, 2]);
		expect(carried).toBeGreaterThan(1);
		expect(carried).toBeLessThanOrEqual(4);
		await tab.until(`window.open === 0`, 'the request to end');
		await sleep(1_500);
		expect(await tab.eval<number[]>(`window.requests`)).toEqual(sizes);
		expect(herdrCalls()).toEqual([text('a'), text('b'), text('c'), ...Array.from({ length: carried }, () => pressed('backspace'))]);
		if (way === 'it pauses') expect(await tab.eval(`document.querySelector('.direct-note').innerText`)).toContain(`Backspace ×${10 - carried}`);
	}, TEST_MS);
}

test('single presses at a quick, usual speed do not pause it, and none is lost', async () => {
	await visit();
	await turnOn();
	const sent = await holdBackspace(2_000, 150);
	expect(sent).toBeGreaterThan(8);
	await insert('x');
	await expectCalls([...Array.from({ length: sent }, () => pressed('backspace')), text('x')]);
	expect(await tab.eval(`!!document.querySelector('.direct-note.paused')`)).toBe(false);
}, TEST_MS);

test('text that comes back while the user composes in the normal draft waits for that to end, then goes on its own line', async () => {
	await visit({ scripts: [answering(`new Response('{"error":"invalid_keys"}', { status: 400 })`)] });
	await turnOn();
	await insert('secret');
	await tab.until(`!!window.answer`, 'the request');
	await toggle();
	await tab.until(`document.activeElement === document.querySelector('.dock .message-box textarea')`, 'the draft with the focus');
	await compose('ㄋㄧ');
	await tab.eval(`window.answer()`);
	await tab.until(`document.body.innerText.includes('按鍵可能沒送到')`, 'the failure');
	await drawn();
	expect(await draft()).toBe('ㄋㄧ');
	await compose('ㄋㄧˇ');
	expect(await draft()).toBe('ㄋㄧˇ');
	await insert('你');
	await tab.until(`document.querySelector('.dock .message-box textarea').value === '你\\nsecret'`, 'the text after the draft');
}, TEST_MS);

test('a reload that is not for login writes nothing down: the text kept for an agent is gone', async () => {
	// What the tab's storage holds as the old page goes, kept for the new one to tell.
	const LAST = `addEventListener('load', () => addEventListener('pagehide', () => sessionStorage.setItem('test-last', JSON.stringify({ ...sessionStorage }))))`;
	await visit({ scripts: [answering(`new Response('{"error":"invalid_keys"}', { status: 400 })`), LAST] });
	await turnOn();
	await insert('secret');
	await tab.until(`!!window.answer`, 'the request');
	await tab.eval(`window.answer()`);
	await paused();
	await tab.reload();
	expect(await tab.eval<string | null>(`sessionStorage.getItem('test-last')`)).not.toBeNull();
	expect(await tab.eval<string>(`sessionStorage.getItem('test-last')`)).not.toContain('secret');
	await sleep(500);
	expect(await draft()).toBe('');
	expect(await stored()).not.toContain('secret');
}, TEST_MS);

/** A newer build at the server as the page sees it, a clock that can be moved on, and how often the page loaded. */
const NEWER = `(() => {
	sessionStorage.setItem('test-loads', String(Number(sessionStorage.getItem('test-loads') ?? 0) + 1));
	window.skew = 0;
	const now = Date.now;
	Date.now = () => now() + window.skew;
	const real = fetch;
	window.fetch = (...args) => (window.newer && String(args[0]).includes('version.json') ? Promise.resolve(Response.json({ version: 'newer' })) : real(...args));
})()`;
const LOADS = `Number(sessionStorage.getItem('test-loads'))`;
const newBuild = () => tab.eval(`(window.newer = true, document.dispatchEvent(new Event('visibilitychange')))`);

test('an automatic reload for a new build waits for unsent text, and goes on once it is gone', async () => {
	await visit({ scripts: [NEWER, answering(`new Response('{"error":"invalid_keys"}', { status: 400 })`)] });
	await turnOn();
	await insert('secret');
	await tab.until(`!!window.answer`, 'the request');
	await tab.eval(`window.answer()`);
	await paused();
	await newBuild();
	await sleep(2_500);
	expect(await tab.eval<number>(LOADS)).toBe(1);
	await toggle();
	await tab.until(`document.querySelector('.dock .message-box textarea').value === 'secret'`, 'the text in the draft');
	await sleep(1_500);
	expect(await tab.eval<number>(LOADS)).toBe(1);
	await tab.eval(`(() => { const box = document.querySelector('.dock .message-box textarea'); box.value = ''; box.dispatchEvent(new Event('input', { bubbles: true })); })()`);
	await tab.until(`${LOADS} === 2`, 'the reload');
}, TEST_MS);

test('text kept for an agent whose page is never opened does not hold the reload forever', async () => {
	await visit({ scripts: [NEWER, answering(`new Response('{"error":"invalid_keys"}', { status: 400 })`)] });
	await turnOn();
	await insert('secret');
	await tab.until(`!!window.answer`, 'the request');
	await tab.eval(`window.answer()`);
	await paused();
	await tab.eval(`document.querySelector('.inbox [data-agent="s-other"]').click()`);
	await tab.until(`location.search.includes('s-other')`, 'the other agent');
	await newBuild();
	await sleep(2_500);
	expect(await tab.eval<number>(LOADS)).toBe(1);
	await tab.eval(`window.skew = 11 * 60_000`);
	await tab.until(`${LOADS} === 2`, 'the reload');
}, TEST_MS);

test('installed app: a link to the board itself asks first only while there is unsent text', async () => {
	await visit({ scripts: [`window.__latStandalone = true`, answering(`new Response('{"error":"invalid_keys"}', { status: 400 })`)] });
	await tab.eval(`(() => { const link = document.createElement('a'); link.id = 'own'; link.href = '/manifest.webmanifest'; link.target = '_blank'; link.textContent = 'own'; document.body.append(link); })()`);
	await turnOn();
	await insert('secret');
	await tab.until(`!!window.answer`, 'the request');
	await tab.eval(`window.answer()`);
	await paused();
	await tab.eval(`document.getElementById('own').click()`);
	await tab.until(`document.querySelector('dialog[open]')?.innerText.includes('直打沒送出的字')`, 'the prompt');
	expect(await tab.eval(`document.querySelector('dialog[open]').innerText.includes('secret')`)).toBe(false);
	await tab.eval(`document.querySelector('dialog[open] button.stay').click()`);
	expect(await value()).toBe('secret');
	await toggle();
	await tab.until(`document.querySelector('.dock .message-box textarea').value === 'secret'`, 'the text in the draft');
	await tab.eval(`(() => { const box = document.querySelector('.dock .message-box textarea'); box.value = ''; box.dispatchEvent(new Event('input', { bubbles: true })); })()`);
	await drawn();
	await tab.eval(`document.getElementById('own').click()`);
	await tab.until(`location.pathname === '/manifest.webmanifest'`, 'the link opened without asking');
}, TEST_MS);

test('with the keyboard up, a swipe in its box shows the keys and back: the focus stays and nothing goes', async () => {
	await visit();
	await turnOn();
	await keyboard(300);
	await drawn();
	const keysShown = `(() => { const dock = document.querySelector('.dock').getBoundingClientRect(); return Math.abs(document.querySelector('.keys-pane').getBoundingClientRect().left - dock.left) < 2; })()`;
	await shot('swipe-1-before');
	await tab.swipeOn('.direct-box', -160, { ms: 300, hold: true });
	await drawn();
	await shot('swipe-2-during');
	await tab.liftFinger();
	await tab.until(keysShown, 'the keys');
	await shot('swipe-3-keys');
	expect(await focused()).toBe(true);
	await tab.swipeOn('.keys-pane', 160, { ms: 300 });
	await tab.until(`!${keysShown} && document.querySelector('.track').getAnimations().length === 0`, 'the line');
	expect(await focused()).toBe(true);
	await expectCalls([]);
	// Shift is for the keys alone: text typed while it is lit goes as it is.
	await tab.swipeOn('.direct-box', -160, { ms: 300 });
	await tab.until(keysShown, 'the keys again');
	await tab.pointerClick('.keys-pane .shift');
	await insert('a');
	await expectCalls([text('a')]);
}, TEST_MS);

for (const [size, scripts] of [['usual', []], ['largest', [`localStorage.setItem('lat-board-min-font', '24')`, `localStorage.setItem('lat-board-scale', '150')`]]] as [string, string[]][]) {
	test(`the swipe in the dark theme at ${size} text: the note stays over both panels, and the focus in the box`, async () => {
		await visit({ scripts });
		await tab.eval(`(document.documentElement.dataset.theme = 'dark', true)`);
		await turnOn();
		await keyboard(300);
		await drawn();
		await tab.swipeOn('.direct-box', -160, { ms: 300, hold: true });
		await drawn();
		await shot(`swipe-dark-${size}-1-during`);
		await tab.liftFinger();
		await tab.until(`(() => { const dock = document.querySelector('.dock').getBoundingClientRect(); return Math.abs(document.querySelector('.keys-pane').getBoundingClientRect().left - dock.left) < 2 && document.querySelector('.track').getAnimations().length === 0; })()`, 'the keys');
		await drawn();
		await shot(`swipe-dark-${size}-2-keys`);
		expect(await focused()).toBe(true);
		expect(await tab.eval(`(() => { const r = document.querySelector('.direct-note').getBoundingClientRect(); return r.top >= 0 && r.width === innerWidth; })()`)).toBe(true);
		await expectCalls([]);
	}, TEST_MS);
}

/** Usual text, the board's largest, and about 1.3 times the system's. */
const SIZES: [string, string[]][] = [
	['usual', []],
	['largest', [`localStorage.setItem('lat-board-min-font', '24')`, `localStorage.setItem('lat-board-scale', '150')`]],
	['system130', [`localStorage.setItem('lat-board-scale', '130')`]]
];

/** What looks wrong now, each found by eye on a frame first. */
const wrong = () =>
	tab.eval<string[]>(`(() => {
		const found = [];
		const canvas = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
		const light = (colour) => {
			canvas.fillStyle = colour;
			canvas.fillRect(0, 0, 1, 1);
			const [r, g, b] = [...canvas.getImageData(0, 0, 1, 1).data].map((part) => (part /= 255) <= 0.04045 ? part / 12.92 : ((part + 0.055) / 1.055) ** 2.4);
			return 0.2126 * r + 0.7152 * g + 0.0722 * b + 0.05;
		};
		const contrast = (a, b) => { const pair = [light(a), light(b)]; return Math.max(...pair) / Math.min(...pair); };
		const rect = (selector) => document.querySelector(selector)?.getBoundingClientRect();
		const direct = document.querySelector('.direct-box');
		const box = direct ?? document.querySelector('.dock .message-box textarea');
		const own = box.getBoundingClientRect();
		const beside = rect('.direct-switch');
		if (own.left < beside.right && beside.left < own.right && own.top < beside.bottom && beside.top < own.bottom) found.push('the switch overlaps the box');
		const send = direct ? 0 : (rect('.dock .send:not(.stop)')?.width ?? 0);
		const room = (own.width - send) / parseFloat(getComputedStyle(box).fontSize);
		if (room < 5) found.push('room for ' + room.toFixed(1) + ' characters in the box');
		const note = document.querySelector('.direct-note');
		const notices = document.querySelector('.toasts');
		if (innerWidth <= 760) for (const notice of notices.querySelectorAll('.toast')) {
			const p = notice.querySelector('p');
			const line = p.clientWidth / parseFloat(getComputedStyle(p).fontSize);
			if (line < 8) found.push('a notice with ' + line.toFixed(1) + ' characters a line');
			const shown = Math.min(notice.getBoundingClientRect().bottom, getComputedStyle(notices).overflowY === 'visible' ? Infinity : notices.getBoundingClientRect().bottom);
			const under = note ? note.getBoundingClientRect().top : own.top;
			if (shown > under) found.push('a notice reaches ' + Math.round(shown - under) + 'px over the note or the box');
			const bar = rect('.screen-bar'), top = notice.getBoundingClientRect();
			for (const button of document.querySelectorAll('.screen-bar button')) {
				const r = button.getBoundingClientRect();
				if (top.left < r.right && r.left < top.right && top.top < r.bottom && r.top < top.bottom) found.push('a notice covers ' + button.innerText.trim());
			}
		}
		if (note) {
			const gap = rect('.dock .cmd').top - note.getBoundingClientRect().bottom;
			if (gap > 1) found.push('a gap of ' + gap + 'px under the note');
			const dot = contrast(getComputedStyle(document.querySelector('.dots i.on')).backgroundColor, getComputedStyle(note).backgroundColor);
			if (dot < 3) found.push('the lit dot has a contrast of ' + dot.toFixed(1) + ' on the note');
		}
		// Chrome's background behind text being composed when the input method names none.
		if (direct?.value) {
			const text = contrast(getComputedStyle(direct).color, 'rgb(255, 221, 85)');
			if (text < 4.5) found.push('text being composed has a contrast of ' + text.toFixed(1));
		}
		return found;
	})()`);

test('360 wide, the largest text, the keyboard up: notices with long reasons stay off the note and the box, and each can be closed', async () => {
	await visit({ width: 360, height: 780, scripts: SIZES[1][1] });
	await keyboard(280);
	for (const letter of ['a', 'b']) {
		setHerdr({ fail: { 'pane send-text': { exit: 1, stderr: `reason ${letter} `.repeat(40) } } });
		await tab.until(`!document.querySelector('.direct-switch').disabled`, 'the switch');
		await turnOn();
		await insert(letter);
		await paused();
		await drawn();
		expect(await wrong()).toEqual([]);
		await shot(`notices-${letter}`);
		await toggle();
		await tab.until(`!document.querySelector('.direct-box')`, 'it off');
	}
	for (const left of [1, 0]) {
		const found = await tab.eval<{ x: number; y: number; hit: boolean }>(`(() => {
			const button = document.querySelector('.toasts .toast button[aria-label="關閉"]');
			button.scrollIntoView({ block: 'nearest' });
			const r = button.getBoundingClientRect();
			const x = r.x + r.width / 2, y = r.y + r.height / 2;
			return { x, y, hit: button.contains(document.elementFromPoint(x, y)) };
		})()`);
		expect(found.hit).toBe(true);
		for (const type of ['mousePressed', 'mouseReleased']) await tab.send('Input.dispatchMouseEvent', { type, x: found.x, y: found.y, button: 'left', clickCount: 1 });
		await tab.until(`document.querySelectorAll('.toasts .toast').length === ${left}`, 'the notice closed');
	}
}, TEST_MS);

/** Where each control lay, and how many px of it showed, with the row not slid: measured on dev
 *  727eb3a2cf83f2deeb5a4517ca0c6099492fce34, before there was a switch (#792, B), by the same
 *  reading as `row` below, on an idle Claude agent's page with the fixture here. */
const BEFORE: { width: number; size: string; mic: boolean; row: Record<string, [number, number]> }[] = [
	{ width: 360, size: 'usual', mic: false, row: { picker: [9.6, 95.2], attach: [112.8, 42], options: [162.8, 38.8] } },
	{ width: 360, size: 'usual', mic: true, row: { picker: [9.6, 95.2], attach: [112.8, 42], mic: [162.8, 83], options: [253.8, 38.8] } },
	{ width: 360, size: 'system130', mic: false, row: { picker: [12.5, 110.5], attach: [133.4, 54], options: [197.8, 49.8] } },
	{ width: 360, size: 'system130', mic: true, row: { picker: [12.5, 110.5], attach: [133.4, 54], mic: [197.8, 107], options: [315.1, 0] } },
	{ width: 360, size: 'largest', mic: false, row: { picker: [14.4, 140], attach: [166.4, 62], options: [240.4, 56.5] } },
	{ width: 360, size: 'largest', mic: true, row: { picker: [14.4, 140], attach: [166.4, 62], mic: [240.4, 56.5], options: [375.4, 0] } },
	{ width: 390, size: 'usual', mic: false, row: { picker: [9.6, 95.2], attach: [112.8, 42], options: [162.8, 38.8] } },
	{ width: 390, size: 'usual', mic: true, row: { picker: [9.6, 95.2], attach: [112.8, 42], mic: [162.8, 83], options: [253.8, 38.8] } },
	{ width: 390, size: 'system130', mic: false, row: { picker: [12.5, 110.5], attach: [133.4, 54], options: [197.8, 49.8] } },
	{ width: 390, size: 'system130', mic: true, row: { picker: [12.5, 110.5], attach: [133.4, 54], mic: [197.8, 107], options: [315.1, 20.7] } },
	{ width: 390, size: 'largest', mic: false, row: { picker: [14.4, 140], attach: [166.4, 62], options: [240.4, 57.2] } },
	{ width: 390, size: 'largest', mic: true, row: { picker: [14.4, 140], attach: [166.4, 62], mic: [240.4, 86.5], options: [375.4, 0] } }
];
/** Each control's left edge and how much of it shows. */
const row = () =>
	tab.eval<Record<string, [number, number]>>(`(() => {
		const clip = document.querySelector('.controls').getBoundingClientRect();
		const tenth = (value) => Math.round(value * 10) / 10;
		return Object.fromEntries(Object.entries({ picker: '.pill-slot', attach: '.attach-slot', mic: '.voice-slot', options: '.options', switch: '.direct-switch' }).flatMap(([name, selector]) => {
			const part = document.querySelector('.controls ' + selector);
			if (!part || !part.getClientRects().length) return [];
			const r = part.getBoundingClientRect();
			return [[name, [tenth(r.left), tenth(Math.max(0, Math.min(r.right, clip.right) - Math.max(r.left, clip.left)))]]];
		}));
	})()`);
/** Which buttons lie along the switch as it was, once it has been pressed: only it, or none. */
const under = (at: { left: number; right: number; y: number }) =>
	tab.eval<string[]>(`[${at.left} + 2, (${at.left} + ${at.right}) / 2, ${at.right} - 2].map((x) => document.elementFromPoint(x, ${at.y})?.closest('button')).filter((button) => button && !button.matches('.direct-switch')).map((button) => button.getAttribute('aria-label') ?? button.innerText)`);
const switchAt = () => tab.eval<{ left: number; right: number; y: number }>(`(() => { const r = document.querySelector('.direct-switch').getBoundingClientRect(), clip = document.querySelector('.controls').getBoundingClientRect(); return { left: Math.max(r.left, clip.left), right: Math.min(r.right, clip.right), y: r.y + r.height / 2 }; })()`);

for (const { width, size, mic, row: before } of BEFORE) {
	test(`${width} wide, ${size} text, ${mic ? 'with' : 'without'} the mic: every control shows as much as before the switch was there, and pressing it puts no other button under the finger`, async () => {
		const scripts = [...SIZES.find(([name]) => name === size)![1], `localStorage.setItem('lat-board-voice', '${mic ? 1 : 0}')`];
		await visit({ width, height: width === 360 ? 780 : 844, scripts });
		await sleep(300);
		const { switch: own, ...now } = await row();
		expect(Object.keys(now)).toEqual(Object.keys(before));
		for (const [name, [left, seen]] of Object.entries(before)) {
			expect({ name, left: Math.abs(now[name][0] - left) <= 0.5, seen: now[name][1] >= seen - 0.5, now: now[name] }).toMatchObject({ name, left: true, seen: true });
		}
		console.log(`switch off, ${width} ${size} ${mic ? 'mic' : 'no mic'}: ${own[1]}px of it shows`);
		expect(await tab.eval(`(() => { const b = document.querySelector('.direct-switch'); return [b.innerText.trim(), b.getAttribute('aria-checked'), b.title === b.getAttribute('aria-label'), b.title.includes('直打')]; })()`)).toEqual(['', 'false', true, true]);
		await tab.eval(`document.querySelector('.direct-switch').scrollIntoView({ block: 'nearest', inline: 'nearest' })`);
		const off = await row();
		const offAt = await switchAt();
		await turnOn();
		await drawn();
		expect(await under(offAt)).toEqual([]);
		const lefts = (all: Record<string, [number, number]>) => Object.fromEntries(Object.entries(all).map(([name, [left]]) => [name, left]));
		expect(lefts(await row())).toEqual(lefts(off));
		expect(await tab.eval(`[...document.querySelectorAll('.controls .attach-slot button, .controls .voice-slot button:first-child')].every((button) => button.disabled)`)).toBe(true);
		// On, its text can be slid into sight; then off again from there.
		await tab.eval(`document.querySelector('.controls').scrollLeft = 10_000`);
		const on = await row();
		const onAt = await switchAt();
		await toggle();
		await tab.until(`!document.querySelector('.direct-box')`, 'it off');
		await drawn();
		expect(await under(onAt)).toEqual([]);
		expect(lefts(await row())).toEqual(lefts(on));
	}, TEST_MS);
}

for (const [size, scripts] of SIZES) {
	test(`a tablet, ${size} text: turning it on and off moves none of the other controls, and puts none under the finger`, async () => {
		await visit({ width: 820, height: 1180, scripts });
		const places = () => tab.eval<Record<string, number[]>>(`Object.fromEntries(['.attach-slot', '.pill-slot', '.options', '.direct-switch'].map((selector) => { const r = document.querySelector('.cmd ' + selector).getBoundingClientRect(); return [selector, [Math.round(r.left), Math.round(r.right), Math.round(r.top - document.querySelector('.cmd .attach-slot').getBoundingClientRect().top)]]; }))`);
		const at = () => tab.eval<{ left: number; right: number; y: number }>(`(() => { const r = document.querySelector('.direct-switch').getBoundingClientRect(); return { left: r.left, right: r.right, y: r.y + r.height / 2 }; })()`);
		const off = await places();
		expect(await tab.eval(`document.querySelector('.direct-switch').innerText.trim()`)).toBe('直打：關');
		await turnOn();
		await drawn();
		expect(await places()).toEqual(off);
		const on = await at();
		await toggle();
		await tab.until(`!document.querySelector('.direct-box')`, 'it off');
		await drawn();
		expect(await places()).toEqual(off);
		expect(await under(on)).toEqual([]);
	}, TEST_MS);
}

test('a tablet: the command line still steps aside when it is to, with the switch in it', async () => {
	await visit({ width: 820, height: 1180 });
	expect(await tab.eval(`getComputedStyle(document.querySelector('.dock .cmd')).display`)).not.toBe('none');
	expect(await tab.eval(`(() => { const line = document.querySelector('.dock .cmd'); line.classList.add('away'); return getComputedStyle(line).display; })()`)).toBe('none');
}, TEST_MS);

for (const [width, height] of [[360, 780], [390, 844], [820, 1180]] as const) {
	test(`${width} wide: the switch, the note and the box fit at every text size and theme`, async () => {
		const problems: string[] = [];
		for (const [size, scripts] of SIZES) {
			await visit({ width, height, scripts });
			for (const theme of ['dark', 'light']) {
				const name = `${width}-${size}-${theme}`;
				setHerdr();
				await tab.eval(`(() => { document.documentElement.dataset.theme = '${theme}'; const row = document.querySelector('.controls'); if (row) row.scrollLeft = 0; return true; })()`);
				await drawn();
				await shot(`${name}-1-off`);
				const check = async () => {
					await tab.eval(`document.querySelector('.direct-switch').scrollIntoView({ block: 'nearest', inline: 'nearest' })`);
					const look = await tab.eval<{ wide: boolean; cut: string[]; button: number[] }>(`(() => {
						const parts = [...document.querySelectorAll('.direct-switch, .direct-note, .direct-note span, .direct-box')];
						const out = (part) => { const r = part.getBoundingClientRect(); return r.left < 0 || r.right > innerWidth || r.bottom > innerHeight || part.scrollWidth > part.clientWidth + 1 && getComputedStyle(part).display !== 'inline'; };
						const r = document.querySelector('.direct-switch').getBoundingClientRect();
						return { wide: document.documentElement.scrollWidth > innerWidth, cut: parts.filter(out).map((part) => part.className), button: [r.width, r.height] };
					})()`);
					expect({ name, ...look }).toMatchObject({ name, wide: false, cut: [] });
					expect(Math.min(...look.button)).toBeGreaterThanOrEqual(44);
					const now = await wrong();
					if (now.length) problems.push(`${name} ${await isOn() ? 'on' : 'off'}: ${now.join(', ')}`);
				};
				await check();
				await turnOn();
				await drawn();
				await check();
				await shot(`${name}-2-on`);
				await compose('ㄋㄧˇㄏㄠˇ');
				await drawn();
				const composing = await wrong();
				if (composing.length) problems.push(`${name} composing: ${composing.join(', ')}`);
				await shot(`${name}-3-composing`);
				setHerdr({ fail: { 'pane send-text': { exit: 1, stderr: 'refused' } } });
				await insert('你好');
				await paused();
				await drawn();
				await check();
				await shot(`${name}-4-refused`);
				setHerdr();
				await tab.until(`!document.querySelector('.screen-panel [role=status]')`, 'sending again');
				await tab.eval(`document.querySelectorAll('.dock .toast button, .dock [aria-label="關閉"]').forEach((button) => button.click())`);
				await drawn();
				await check();
				await shot(`${name}-5-paused`);
				await toggle();
				await tab.until(`!document.querySelector('.direct-box')`, 'it off');
				await tab.eval(`(() => { const box = document.querySelector('.dock .message-box textarea'); box.value = ''; box.dispatchEvent(new Event('input', { bubbles: true })); box.blur(); })()`);
			}
			await browser!.close();
			browser = undefined;
		}
		expect([...new Set(problems)]).toEqual([]);
	}, TEST_MS * 3);
}
