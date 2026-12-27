// Skill-name hints in a real browser: headless Chrome driven over its DevTools protocol, on the
// built board with fake data, Claude's skills in the fixture's temporary home and project folder,
// and Codex's from a fake Codex app server. The command line hints the skills of whoever the line
// goes to; the new-controller and new-agent forms those of the chosen client. Skipped when the host
// has no Chrome.
import { mkdirSync, mkdtempSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { NODE, startFixture, type Fixture } from '../harness.ts';
import { CHROME, launchChrome, shot, TEST_MS, type Browser } from '../browser.ts';

const ROOT = join(import.meta.dir, '../..');
const codexDir = mkdtempSync(join(tmpdir(), 'lat-board-skill-hints-'));

let fixture: Fixture;
let cookie: string;
let browser: Browser | undefined;
let project: string;

const tab = () => browser!.tab;
const evaluate = <T>(expression: string) => tab().eval<T>(expression);
const until = (expression: string, what = expression) => tab().until(expression, what);

const LINE = 'textarea[aria-label^="指令列"]';
const FIRST = 'textarea[aria-label="第一句話"]';
/** The names the open hint list shows, as shown. */
const SHOWN = `JSON.stringify([...document.querySelectorAll('[role="listbox"][aria-label="Skill"] strong')].map((name) => name.textContent))`;
const shows = (names: string[]) => until(`${SHOWN} === ${JSON.stringify(JSON.stringify(names))}`, `the list shows ${names.join(', ')}`);
const closed = (what: string) => until(`!document.querySelector('[role="listbox"][aria-label="Skill"]')`, what);
/** Every listed skill is in sight: the list lies inside the window, above or under its box, and
 *  holds its few skills without being scrolled. */
async function fits() {
	const seen = await evaluate<{ top: number; bottom: number; left: number; right: number; width: number; height: number; scrolls: number }>(`(() => {
		const list = document.querySelector('[role="listbox"][aria-label="Skill"]');
		const r = list.getBoundingClientRect();
		return { top: r.top, bottom: r.bottom, left: r.left, right: r.right, width: innerWidth, height: innerHeight, scrolls: list.scrollHeight - list.clientHeight };
	})()`);
	expect(seen.scrolls).toBeLessThanOrEqual(1);
	expect(seen.top).toBeGreaterThanOrEqual(0);
	expect(seen.bottom).toBeLessThanOrEqual(seen.height);
	expect(seen.left).toBeGreaterThanOrEqual(0);
	expect(seen.right).toBeLessThanOrEqual(seen.width);
}
const valueOf = (box: string) => evaluate<string>(`document.querySelector(${JSON.stringify(box)}).value`);

/** Empty a box and put the focus in it. */
async function clear(box: string) {
	await evaluate(`(() => {
		const box = document.querySelector(${JSON.stringify(box)});
		box.focus();
		box.value = '';
		box.dispatchEvent(new Event('input', { bubbles: true }));
	})()`);
}
const type = (text: string) => tab().send('Input.insertText', { text });
const KEY_CODES = { ArrowDown: 40, ArrowUp: 38, Enter: 13, Tab: 9, Escape: 27 } as const;
async function press(name: keyof typeof KEY_CODES) {
	for (const kind of ['keyDown', 'keyUp']) {
		await tab().send('Input.dispatchKeyEvent', { type: kind, key: name, code: name, windowsVirtualKeyCode: KEY_CODES[name], ...(kind === 'keyDown' && name === 'Enter' ? { text: '\r' } : {}) });
	}
}

function skill(folder: string, name: string, description: string) {
	mkdirSync(join(folder, name), { recursive: true });
	writeFileSync(join(folder, name, 'SKILL.md'), `---\nname: ${name}\ndescription: ${description}\n---\n`);
}

beforeAll(async () => {
	if (!CHROME) return;
	fixture = await startFixture({
		env: {
			LAT_BOARD_SKILLS_COMMAND: JSON.stringify([NODE, join(ROOT, 'tests/fake-codex.mjs'), codexDir]),
			// What the line sends is typed by a fake, logged in the same folder.
			LAT_BOARD_INJECT_COMMAND: JSON.stringify([NODE, join(ROOT, 'tests/fake-inject.mjs'), codexDir])
		}
	});
	cookie = await fixture.login('skill-hints');
	const home = join(fixture.dir, 'home');
	const luna = fixture.bound('proj', 'luna');
	const sol = fixture.bound('proj', 'sol', { client: 'codex' });
	const gem = fixture.bound('proj', 'gem', { client: 'agy' });
	project = luna.workspace;
	mkdirSync(join(project, '.git'), { recursive: true });
	skill(join(home, '.claude/skills'), 'user-one', 'User skill. More words.');
	skill(join(home, '.claude/skills'), 'zz-a-very-long-skill-name-that-the-list-still-shows-in-full', 'A long description that goes on and on, wider than the list itself on a phone. More.');
	skill(join(project, '.claude/skills'), 'project-one', '專案的 skill。');
	skill(join(project, '.agents/skills'), 'codex-project', 'Codex only.');
	skill(join(home, '.gemini/antigravity-cli/skills'), 'gem-user', 'agy 的使用者 skill。其他。');
	writeFileSync(
		join(codexDir, 'codex.json'),
		JSON.stringify({
			skills: [
				{ name: 'codex-project', description: 'Codex only. More.', enabled: true },
				{ name: 'tdd', description: 'Test first.', enabled: true }
			]
		})
	);
	fixture.report(luna.session_id, { tag: 'DONE', summary: '好了', hcom_name: 'luna', workspace: project });
	fixture.report(sol.session_id, { tag: 'DONE', summary: '好了', hcom_name: 'sol', workspace: project });
	fixture.report(gem.session_id, { tag: 'DONE', summary: '好了', hcom_name: 'gem', workspace: project });
	fixture.list([luna, sol, gem]);
	await fixture.refresh(cookie);
	browser = await launchChrome({ screen: SHOWN });
	const [name, value] = cookie.split('=');
	await tab().send('Network.setCookie', { name, value, url: fixture.url });
	await tab().send('Emulation.setDeviceMetricsOverride', { width: 1200, height: 800, deviceScaleFactor: 1, mobile: false });
}, 30_000);

afterAll(async () => {
	await browser?.close();
	await fixture?.cleanup();
	rmSync(codexDir, { recursive: true, force: true });
});

test.skipIf(!CHROME)("the command line hints the recipient's own skills: `/` for Claude, `/` or `$` for Codex", async () => {
	await tab().navigate(`${fixture.url}/?launch`);
	await tab().boardStarted();
	await until(`!!document.querySelector('#folder-box')?.value`, 'the page hydrated');
	await clear(LINE);
	await type('@luna /');
	await shows(['/project-one', '/user-one', '/zz-a-very-long-skill-name-that-the-list-still-shows-in-full']);
		await fits();
	expect(await evaluate<string>(`document.querySelector('[role="listbox"][aria-label="Skill"]').textContent`)).toContain('User skill.');
	expect(await evaluate<string>(`document.querySelector('[role="listbox"][aria-label="Skill"]').textContent`)).not.toContain('不列出外掛附帶的技能');
	expect(await evaluate<string>(`document.querySelector('[role="listbox"][aria-label="Skill"]').textContent`)).not.toContain('More words');
	await type('us');
	await shows(['/user-one']);
	// Enter puts it in and sends nothing.
	await press('Enter');
	await closed('the list closed by the pick');
	expect(await valueOf(LINE)).toBe('@luna /user-one ');

	// Esc closes the list and leaves the text as it was; typing on in the same name keeps it closed.
	await type('/p');
	await shows(['/project-one']);
	await press('Escape');
	await closed('the list closed by Esc');
	expect(await valueOf(LINE)).toBe('@luna /user-one /p');
	await type('r');
	await Bun.sleep(200);
	expect(await evaluate(SHOWN)).toBe('[]');

	// A slash inside a word or a path opens nothing; nor does the other client's character.
	await clear(LINE);
	await type('@luna a/b and /home/u');
	await Bun.sleep(300);
	expect(await evaluate(SHOWN)).toBe('[]');
	await clear(LINE);
	await type('@luna $');
	await Bun.sleep(300);
	expect(await evaluate(SHOWN)).toBe('[]');

	// Codex: `$`, its own list, picked by the arrows and Tab.
	await clear(LINE);
	await type('@sol $');
	await shows(['$codex-project', '$tdd']);
	await press('ArrowDown');
	await press('Tab');
	await closed('the list closed by Tab');
	expect(await valueOf(LINE)).toBe('@sol $tdd ');
	await clear(LINE);
	await type('@sol /');
	await shows(['$codex-project', '$tdd']);
	await type('co');
	await shows(['$codex-project']);
	await fits();
	await shot(tab(), 'codex-slash-desktop-filtered');
	await press('Enter');
	await closed('Codex slash picked without sending');
	expect(await valueOf(LINE)).toBe('@sol $codex-project ');
	await shot(tab(), 'codex-slash-desktop-picked');
	await clear(LINE);
	await type('@sol /');
	await shows(['$codex-project', '$tdd']);
	await press('ArrowDown');
	await press('Tab');
	expect(await valueOf(LINE)).toBe('@sol $tdd ');
	await clear(LINE);
	await type('@sol /co');
	await shows(['$codex-project']);
	await press('Escape');
	await type('d');
	await Bun.sleep(200);
	expect(await evaluate(SHOWN)).toBe('[]');
	expect(await valueOf(LINE)).toBe('@sol /cod');
	expect(existsSync(join(codexDir, 'inject-typed.jsonl'))).toBe(false);
	for (const text of ['@sol a/b', '@sol /home/u', '@sol /no-match']) {
		await clear(LINE);
		await type(text);
		await Bun.sleep(200);
		expect(await evaluate(SHOWN)).toBe('[]');
		expect(await valueOf(LINE)).toBe(text);
	}
}, TEST_MS);

test.skipIf(!CHROME)('no list opens while an input method is composing', async () => {
	await clear(LINE);
	await type('@sol ');
	await tab().send('Input.imeSetComposition', { text: '/', selectionStart: 1, selectionEnd: 1 });
	await Bun.sleep(300);
	expect(await evaluate(SHOWN)).toBe('[]');
	await tab().send('Input.insertText', { text: '／' });
	await Bun.sleep(300);
	expect(await evaluate(SHOWN)).toBe('[]');
	expect(await valueOf(LINE)).toBe('@sol ／');
	// The Enter Safari sends to confirm a candidate (key code 229) is the input method's, not the list's.
	await clear(LINE);
	await type('@luna /');
	await shows(['/project-one', '/user-one', '/zz-a-very-long-skill-name-that-the-list-still-shows-in-full']);
		await fits();
	for (const kind of ['keyDown', 'keyUp']) await tab().send('Input.dispatchKeyEvent', { type: kind, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 229 });
	await Bun.sleep(200);
	expect(await valueOf(LINE)).toBe('@luna /');
	await press('Escape');
}, TEST_MS);

test.skipIf(!CHROME)('a skill list that cannot be read shows no hints and the line still sends', async () => {
	await tab().navigate(`${fixture.url}/?launch`);
	await tab().boardStarted();
	await until(`!!document.querySelector('#folder-box')?.value`, 'the page hydrated');
	await evaluate(`(() => {
		const fetch = window.fetch;
		window.fetch = (input, init) => (String(input).includes('/api/skills') ? Promise.reject(new TypeError('offline')) : fetch(input, init));
	})()`);
	await clear(LINE);
	await type('@luna /us');
	await Bun.sleep(300);
	expect(await evaluate(SHOWN)).toBe('[]');
	await type(' 你好');
	await evaluate(`document.querySelector('.cmd .send-slot button:not([data-action="interrupt"])').click()`);
	await until(`document.querySelector(${JSON.stringify(LINE)}).value === ''`, 'the line sent and emptied');
	expect(readFileSync(join(codexDir, 'inject-typed.jsonl'), 'utf8')).toContain('/us 你好');
}, TEST_MS);

test.skipIf(!CHROME)('the new-controller and new-agent forms hint the chosen client, picked with a tap', async () => {
	writeFileSync(join(fixture.dir, 'herdr.json'), JSON.stringify({ workspaces: [{ workspace_id: 'wA', number: 1, label: 'Alpha' }] }));
	for (const url of [`${fixture.url}/?launch`, `${fixture.url}/?new-agent=wA`]) {
		await tab().navigate(url);
		await tab().boardStarted();
		await until(`!!document.querySelector('#folder-box')?.value`, 'the page hydrated');
		await evaluate(`(() => {
			const box = document.querySelector('#folder-box');
			box.value = ${JSON.stringify(project)};
			box.dispatchEvent(new Event('input', { bubbles: true }));
			document.querySelector('input[type=radio][value="claude"]').click();
		})()`);
		const box = url.includes('new-agent') ? 'textarea[aria-label="第一則訊息（選填）"]' : FIRST;
		await clear(box);
		await type('請 /');
		await shows(['/project-one', '/user-one', '/zz-a-very-long-skill-name-that-the-list-still-shows-in-full']);
		await fits();
		// A window made shorter while the list is open: it stays inside the window.
		await tab().send('Emulation.setDeviceMetricsOverride', { width: 1200, height: 300, deviceScaleFactor: 1, mobile: false });
		await until(`document.querySelector('[role="listbox"][aria-label="Skill"]').getBoundingClientRect().bottom <= innerHeight`, 'the list fitted to the shorter window');
		await tab().send('Emulation.setDeviceMetricsOverride', { width: 1200, height: 800, deviceScaleFactor: 1, mobile: false });
		// The list may already have fitted the shorter window without scrolling: the window's own
		// resize, handled before the next frame, is what fits it again.
		await until(`innerHeight === 800`, 'the window taller again');
		await evaluate(`new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)))`);
		await until(`(() => { const list = document.querySelector('[role="listbox"][aria-label="Skill"]'); return list.scrollHeight - list.clientHeight <= 1; })()`, 'the list fitted to the taller window again');
		await fits();
		await tab().pointerClick('[role="listbox"][aria-label="Skill"] li:nth-child(2) button');
		await closed('the list closed by the tap');
		expect(await valueOf(box)).toBe('請 /user-one ');
		await evaluate(`document.querySelector('input[type=radio][value="codex"]').click()`);
		await clear(box);
		await type('$');
		await shows(['$codex-project', '$tdd']);
		await press('Enter');
		expect(await valueOf(box)).toBe('$codex-project ');
		await evaluate(`document.querySelector('input[type=radio][value="claude"]').click()`);
	}
}, TEST_MS);

test.skipIf(!CHROME)('on a phone the list fits the screen, above the line and in the new form, and takes a tap', async () => {
	await tab().send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
	await tab().navigate(`${fixture.url}/?launch`);
	await tab().boardStarted();
	await until(`!!document.querySelector('#folder-box')?.value`, 'the page hydrated');
	await clear(LINE);
	await type('@luna /');
	await shows(['/project-one', '/user-one', '/zz-a-very-long-skill-name-that-the-list-still-shows-in-full']);
		await fits();
	const box = await evaluate<{ left: number; right: number; top: number; bottom: number; line: number }>(`(() => {
		const r = document.querySelector('[role="listbox"][aria-label="Skill"]').getBoundingClientRect();
		return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, line: document.querySelector(${JSON.stringify(LINE)}).getBoundingClientRect().top };
	})()`);
	expect(box.left).toBeGreaterThanOrEqual(0);
	expect(box.right).toBeLessThanOrEqual(390);
	expect(box.top).toBeGreaterThanOrEqual(0);
	expect(box.bottom).toBeLessThanOrEqual(box.line);
	await tab().pointerClick('[role="listbox"][aria-label="Skill"] li:nth-child(1) button');
	await closed('the list closed by the tap');
	expect(await valueOf(LINE)).toBe('@luna /project-one ');

	// The new form's first message, on the same phone.
	await evaluate(`(() => {
		const box = document.querySelector('#folder-box');
		box.value = ${JSON.stringify(project)};
		box.dispatchEvent(new Event('input', { bubbles: true }));
		document.querySelector('input[type=radio][value="codex"]').click();
	})()`);
	await clear(FIRST);
	await type('/');
	await shows(['$codex-project', '$tdd']);
	await shot(tab(), 'codex-slash-phone-list');
	const form = await evaluate<{ left: number; right: number; top: number }>(`(() => {
		const r = document.querySelector('[role="listbox"][aria-label="Skill"]').getBoundingClientRect();
		return { left: r.left, right: r.right, top: r.top };
	})()`);
	expect(form.left).toBeGreaterThanOrEqual(0);
	expect(form.right).toBeLessThanOrEqual(390);
	expect(form.top).toBeGreaterThanOrEqual(0);
	await tab().pointerClick('[role="listbox"][aria-label="Skill"] li:nth-child(2) button');
	await closed('the list closed by the tap');
	expect(await valueOf(FIRST)).toBe('$tdd ');
	await shot(tab(), 'codex-slash-phone-picked');
	await evaluate(`document.querySelector('input[type=radio][value="claude"]').click()`);
	await tab().send('Emulation.setDeviceMetricsOverride', { width: 1200, height: 800, deviceScaleFactor: 1, mobile: false });
}, TEST_MS);

/** The phone's on-screen keyboard, `px` tall, as the visual viewport shows it (Chrome shows none
 *  here); 0 takes it away. */
async function keyboard(px: number) {
	await evaluate(`(() => {
		window.realHeight ??= Object.getOwnPropertyDescriptor(VisualViewport.prototype, 'height');
		if (${px}) Object.defineProperty(VisualViewport.prototype, 'height', { configurable: true, get: () => innerHeight - ${px} });
		else Object.defineProperty(VisualViewport.prototype, 'height', window.realHeight);
		visualViewport.dispatchEvent(new Event('resize'));
		// Drawn where the keyboard would be, for the screenshots; taps go through it.
		document.getElementById('fake-keyboard')?.remove();
		if (${px}) document.body.append(Object.assign(document.createElement('div'), { id: 'fake-keyboard', style: 'position:fixed;left:0;right:0;bottom:0;height:${px}px;z-index:2147483647;pointer-events:none;background:repeating-linear-gradient(45deg,#888a 0 12px,#5558 12px 24px)' }));
	})()`);
}
/** The open list and its box, and the part of the window that can be seen. */
const placed = (box: string) =>
	evaluate<{ top: number; bottom: number; boxTop: number; boxBottom: number; seenTop: number; seenBottom: number }>(`(() => {
		const list = document.querySelector('[role="listbox"][aria-label="Skill"]').getBoundingClientRect();
		const box = document.querySelector(${JSON.stringify(box)}).getBoundingClientRect();
		return { top: list.top, bottom: list.bottom, boxTop: box.top, boxBottom: box.bottom, seenTop: visualViewport.offsetTop, seenBottom: visualViewport.offsetTop + visualViewport.height };
	})()`);

test.skipIf(!CHROME)('on a phone with the keyboard up, the list opens above a box in the lower half of what can be seen, inside it', async () => {
	await tab().send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
	await tab().navigate(`${fixture.url}/?launch`);
	await tab().boardStarted();
	await until(`!!document.querySelector('#folder-box')?.value`, 'the page hydrated');
	await evaluate(`(() => {
		const box = document.querySelector('#folder-box');
		box.value = ${JSON.stringify(project)};
		box.dispatchEvent(new Event('input', { bubbles: true }));
		document.querySelector('input[type=radio][value="claude"]').click();
	})()`);
	const three = ['/project-one', '/user-one', '/zz-a-very-long-skill-name-that-the-list-still-shows-in-full'];

	// No keyboard: the new form's box near the top has no room above, so the list opens under it (#264).
	await clear(FIRST);
	await type('請 /');
	await shows(three);
	let at = await placed(FIRST);
	await shot(tab(), 'skills-top-form-no-keyboard');
	expect(at.top).toBeGreaterThanOrEqual(at.boxBottom);
	expect(at.bottom).toBeLessThanOrEqual(at.seenBottom);
	await press('Escape');

	// A keyboard that leaves the same box in the lower half of what can be seen: the list goes above it.
	const boxBottom = await evaluate<number>(`document.querySelector(${JSON.stringify(FIRST)}).getBoundingClientRect().bottom`);
	await keyboard(Math.round(844 - boxBottom - 40));
	await clear(FIRST);
	await type('請 /');
	await shows(three);
	at = await placed(FIRST);
	await shot(tab(), 'skills-top-form-keyboard-up');
	expect(at.boxTop).toBeGreaterThan((at.seenTop + at.seenBottom) / 2);
	expect(at.bottom).toBeLessThanOrEqual(at.boxTop);
	expect(at.top).toBeGreaterThanOrEqual(at.seenTop);
	// The keyboard going away while the list is open: it fits again, under the box.
	await keyboard(0);
	await until(`(() => { const list = document.querySelector('[role="listbox"][aria-label="Skill"]').getBoundingClientRect(); return list.top >= document.querySelector(${JSON.stringify(FIRST)}).getBoundingClientRect().bottom; })()`, 'the list back under the box');
	await press('Escape');

	// What can be seen scrolls down the page while the list is open (iOS moves the visual viewport
	// instead of the page): the list fits it again, inside it.
	await keyboard(Math.round(844 - boxBottom - 40));
	await clear(FIRST);
	await type('請 /');
	await shows(three);
	expect((await placed(FIRST)).top).toBeLessThan(120);
	await evaluate(`(() => {
		window.realTop ??= Object.getOwnPropertyDescriptor(VisualViewport.prototype, 'offsetTop');
		Object.defineProperty(VisualViewport.prototype, 'offsetTop', { configurable: true, get: () => 120 });
		visualViewport.dispatchEvent(new Event('scroll'));
	})()`);
	await until(`document.querySelector('[role="listbox"][aria-label="Skill"]').getBoundingClientRect().top >= 120`, 'the open list fitted to the scrolled view');
	at = await placed(FIRST);
	expect(at.seenTop).toBe(120);
	expect(at.bottom).toBeLessThanOrEqual(at.seenBottom);
	await press('Escape');
	await evaluate(`(() => { Object.defineProperty(VisualViewport.prototype, 'offsetTop', window.realTop); visualViewport.dispatchEvent(new Event('scroll')); })()`);
	await keyboard(0);

	// The command line above a keyboard: its list opens above it, inside what can be seen. The line is
	// focused first, as a tap on it brings the keyboard up; while the form's box has the focus with the
	// keyboard up the line is put away (#512).
	await clear(LINE);
	await keyboard(340);
	await type('@luna /');
	await shows(three);
	at = await placed(LINE);
	await shot(tab(), 'skills-command-line-keyboard-up');
	expect(at.bottom).toBeLessThanOrEqual(at.boxTop);
	expect(at.top).toBeGreaterThanOrEqual(at.seenTop);
	expect(at.boxBottom).toBeLessThanOrEqual(at.seenBottom + 1);
	await press('Escape');
	await keyboard(0);
	await tab().send('Emulation.setDeviceMetricsOverride', { width: 1200, height: 800, deviceScaleFactor: 1, mobile: false });
}, TEST_MS);

const NOTE = `(document.querySelector('.skills.note')?.textContent ?? '')`;
const AGY_NAMES = ['/codex-project', '/gem-user'];
const WIDTHS = [
	{ width: 1280, height: 800, deviceScaleFactor: 1, mobile: false },
	{ width: 390, height: 844, deviceScaleFactor: 2, mobile: true }
];

/** The new form (a controller's, or a new agent's) with agy chosen in the project's folder. */
async function agyForm(url: string) {
	await tab().navigate(url);
	await tab().boardStarted();
	await until(`!!document.querySelector('#folder-box')?.value`, 'the page hydrated');
	await evaluate(`(() => {
		const box = document.querySelector('#folder-box');
		box.value = ${JSON.stringify(project)};
		box.dispatchEvent(new Event('input', { bubbles: true }));
		document.querySelector('input[type=radio][value="agy"]').click();
	})()`);
}

test.skipIf(!CHROME)('agy is hinted where its message begins: the command line and both new forms, at both widths', async () => {
	for (const size of WIDTHS) {
		await tab().send('Emulation.setDeviceMetricsOverride', size);
		await tab().navigate(`${fixture.url}/?launch`);
		await tab().boardStarted();
		await until(`!!document.querySelector('#folder-box')?.value`, 'the page hydrated');
		await clear(LINE);
		await type('@gem /');
		await shows(AGY_NAMES);
		await fits();
		expect(await evaluate<string>(`document.querySelector('[role="listbox"][aria-label="Skill"] .note').textContent`)).toBe('不列出外掛附帶的技能');
		await shot(tab(), `agy-line-${size.width}`);
		await type('no-match');
		await until(`${NOTE} === '不列出外掛附帶的技能'`, 'the plugin note when no skill matches');
		await press('Escape');
		await until(`!${NOTE}`, 'the plugin note closed by Esc');
		await clear(LINE);
		await type('@gem /');
		await type('gem');
		await shows(['/gem-user']);
		await press('Enter');
		expect(await valueOf(LINE)).toBe('@gem /gem-user ');
		// A second name right after the first is one too; one in the middle of a sentence is not.
		await type('/');
		await shows(AGY_NAMES);
		// Not after a name agy would not take: the one after it would not be a command either.
		await clear(LINE);
		await type('@gem /nosuchcommand /');
		await Bun.sleep(300);
		expect(await evaluate(SHOWN)).toBe('[]');
		await clear(LINE);
		await type('@gem 請 /');
		await Bun.sleep(300);
		expect(await evaluate(SHOWN)).toBe('[]');
		await clear(LINE);

		for (const [form, url, box] of [
			['controller', `${fixture.url}/?launch`, FIRST],
			['agent', `${fixture.url}/?new-agent=wA`, 'textarea[aria-label="第一則訊息（選填）"]']
		] as const) {
			await agyForm(url);
			await clear(box);
			await type('/');
			await shows(AGY_NAMES);
			await fits();
			await shot(tab(), `agy-new-${form}-${size.width}`);
			await tab().pointerClick('[role="listbox"][aria-label="Skill"] [role="option"][id$="-skill-1"] button');
			expect(await valueOf(box)).toBe('/gem-user ');
			await evaluate(`document.querySelector('input[type=radio][value="claude"]').click()`);
		}
	}
}, TEST_MS);

test.skipIf(!CHROME)("agy's list that does not come says so within its time, and another `/` asks again", async () => {
	for (const size of WIDTHS) {
		await tab().send('Emulation.setDeviceMetricsOverride', size);
		await tab().navigate(`${fixture.url}/?launch`);
		await tab().boardStarted();
		await until(`!!document.querySelector('#folder-box')?.value`, 'the page hydrated');
		// The first ask never answers; its limit is noted and cut short.
		await evaluate(`(() => {
			const fetch = window.fetch;
			const timeout = AbortSignal.timeout.bind(AbortSignal);
			// Only the list's own limit: the page times other requests too.
			AbortSignal.timeout = (ms) => (ms === 20000 ? ((window.waited = ms), timeout(1500)) : timeout(ms));
			window.asks = 0;
			window.fetch = (input, init) => {
				if (!String(input).includes('/api/skills') || ++window.asks > 1) return fetch(input, init);
				return new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason)));
			};
		})()`);
		await clear(LINE);
		await type('@gem /');
		await until(`${NOTE} === '讀取技能清單中……'`, 'said to be reading');
		await until(`${NOTE} === '讀不到技能清單'`, 'said to be unreadable');
		await shot(tab(), `agy-unreadable-${size.width}`);
		expect(await evaluate<number>('window.waited')).toBe(20_000);
		// Typing on asks nothing more; a new `/` does, at once.
		await type('ge');
		await Bun.sleep(200);
		expect(await evaluate<number>('window.asks')).toBe(1);
		await clear(LINE);
		await type('@gem /');
		await shows(AGY_NAMES);
		await shows(AGY_NAMES);
		expect(await evaluate<number>('window.asks')).toBe(2);
		await clear(LINE);
	}
}, TEST_MS);

test.skipIf(!CHROME)("agy's list too old to trust is not offered while it is read again", async () => {
	await tab().send('Emulation.setDeviceMetricsOverride', WIDTHS[0]!);
	await tab().navigate(`${fixture.url}/?launch`);
	await tab().boardStarted();
	await until(`!!document.querySelector('#folder-box')?.value`, 'the page hydrated');
	await clear(LINE);
	await type('@gem /');
	await shows(AGY_NAMES);
	// Five minutes on, on a line that does not answer yet.
	await clear(LINE);
	await evaluate(`(() => {
		const now = Date.now.bind(Date);
		Date.now = () => now() + 300001;
		const fetch = window.fetch;
		window.fetch = (input, init) => (String(input).includes('/api/skills') ? new Promise((done) => { window.answer = () => done(fetch(input, init)); }) : fetch(input, init));
	})()`);
	await type('@gem /');
	await until(`${NOTE} === '讀取技能清單中……'`, 'said to be reading');
	expect(await evaluate(SHOWN)).toBe('[]');
	await evaluate('window.answer()');
	await shows(AGY_NAMES);
	await clear(LINE);
}, TEST_MS);
