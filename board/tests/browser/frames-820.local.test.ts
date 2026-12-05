// Throwaway: frames of the 按鍵 switch for #820. FRAMES_DIR, FRAMES_TAG (before|after), FRAMES_SET (quick|full).
// Before: the keys come by a swipe left on the line. After: by the 按鍵 button on the line's second row.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, test } from 'bun:test';
import { sleep, startFixture, type Fixture } from '../harness.ts';
import { standIns } from '../stand-ins.ts';
import { launchChrome, type Tab } from '../browser.ts';
import { keyboardModel } from '../keyboard-model.ts';

const DIR = process.env.FRAMES_DIR ?? '/tmp/hehe820-frames';
const TAG = process.env.FRAMES_TAG ?? 'after';
const FULL = process.env.FRAMES_SET === 'full';
const BEFORE = TAG === 'before';
const programs = standIns();
let fixture: Fixture;
let cookie: string;
const PANE = 'wA:p-s-plain';

function setHerdr() {
	const agent = { agent: 'claude', agent_session: { kind: 'id', value: 's-plain' }, agent_status: 'idle', cwd: '/home/someone/projects/s-plain', pane_id: PANE, tab_id: 'wA:t-s-plain', workspace_id: 'wA' };
	writeFileSync(join(fixture.dir, 'herdr.json'), JSON.stringify({ agents: [agent], panes: [{ pane_id: PANE, workspace_id: 'wA', cwd: agent.cwd, tab_id: agent.tab_id }], workspaces: [{ workspace_id: 'wA', number: 1, label: 'Alpha' }], tabs: [{ tab_id: agent.tab_id, workspace_id: 'wA', label: 't' }], screens: { [PANE]: [Array.from({ length: 60 }, (_, row) => `line ${row}`).join('\r\n')] } }));
}
beforeAll(async () => {
	fixture = await startFixture({ env: { LAT_BOARD_HERDR_TIMEOUT_SECONDS: '2', ...programs.env } });
	cookie = await fixture.login('frames');
	mkdirSync(join(fixture.dir, 'transcripts'), { recursive: true });
	writeFileSync(join(fixture.dir, 'transcripts', 's-plain.jsonl'), JSON.stringify({ kind: 'user', time: new Date().toISOString(), text: '改一下這行' }) + '\n');
	fixture.setHcom({ agents: [] });
	setHerdr();
	await fixture.refresh(cookie);
	mkdirSync(DIR, { recursive: true });
}, 30_000);
afterAll(async () => {
	await fixture?.cleanup();
	programs.remove();
});

type Look = { width: number; height: number; theme: 'dark' | 'light'; big: boolean };
const looks: Look[] = FULL
	? [360, 390, 820].flatMap((width) => (['dark', 'light'] as const).flatMap((theme) => [false, true].map((big) => ({ width, height: width > 700 ? 1180 : 800, theme, big }))))
	: process.env.FRAMES_SET === 'big'
		? [{ width: 390, height: 844, theme: 'dark', big: true }]
		: [{ width: 390, height: 844, theme: 'dark', big: false }];

for (const look of looks) {
	test(`frames ${look.width} ${look.theme}${look.big ? ' big' : ''}`, async () => {
		setHerdr();
		const prefs = `localStorage.setItem('lat-board-theme', '${look.theme}');` + (look.big ? `localStorage.setItem('lat-board-scale', '150'); localStorage.setItem('lat-board-min-font', '24');` : '');
		const kb = Math.round(look.height * 0.38);
		const browser = await launchChrome({ scripts: [prefs, keyboardModel(kb)], screen: `document.querySelector('.dock')?.innerText ?? ''` });
		const tab: Tab = browser.tab;
		const errors: string[] = [];
		try {
			const [name, value] = cookie.split('=');
			await tab.send('Network.setCookie', { name, value, url: fixture.url });
			await tab.send('Emulation.setDeviceMetricsOverride', { width: look.width, height: look.height, deviceScaleFactor: 2, mobile: true });
			await tab.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
			await tab.send('Emulation.setFocusEmulationEnabled', { enabled: true });
			await tab.send('Page.navigate', { url: `${fixture.url}/?agent=s-plain` });
			await tab.started();
			await tab.until(`!!document.querySelector('[data-tab=screen]')`, 'the 終端 tab');
			await tab.eval(`document.querySelector('[data-tab=screen]').click()`);
			await tab.until(`!!document.querySelector('.screen-panel pre') && !!document.querySelector('.direct-switch')`, 'the screen');
			await tab.eval(`window.addEventListener('error', (e) => (window.__errors ??= []).push(String(e.message)))`);
			const base = `${TAG}-${look.width}-${look.theme}${look.big ? '-big' : ''}`;
			const measure = () => tab.eval<string>(`(() => { const d = document.querySelector('.dock').getBoundingClientRect(); const k = document.querySelector('.dock .keys-pane')?.getBoundingClientRect(); return 'dock top ' + Math.round(d.top) + 'px, dock height ' + Math.round(d.height) + 'px, keys ' + (k ? Math.round(k.top) + '-' + Math.round(k.bottom) : '-') + 'px, keyboard ' + Math.round(window.keyboardShown()) + 'px (top ' + Math.round(innerHeight - window.keyboardShown()) + ')'; })()`);
			const shot = async (state: string, wait = 700) => {
				await sleep(wait);
				const { data } = (await tab.send('Page.captureScreenshot', { format: 'png' })) as { data: string };
				writeFileSync(join(DIR, `${base}-${state}.png`), Buffer.from(data, 'base64'));
				writeFileSync(join(DIR, `${base}-${state}.txt`), (await measure()) + '\n');
			};
			const edge = async () => tab.eval<{ x: number; y: number }>(`(() => { const r = document.querySelector('.dock .cmd').getBoundingClientRect(); return { x: r.right - 10, y: r.bottom - 5 }; })()`);
			const toKeys = async () => {
				if (BEFORE) {
					const at = await edge();
					await tab.swipe(at.x, at.y, -Math.round(look.width * 0.6), { ms: 300 });
				} else await tab.pointerClick('.dock .keys-toggle');
			};
			const toLine = async () => {
				if (BEFORE) await tab.swipeOn('.dock .keys-pane', Math.round(look.width * 0.6), { ms: 300 });
				else await tab.pointerClick('.dock .keys-toggle');
			};
			// Typing in the line, the keyboard up.
			await tab.pointerClick('.dock .message-box textarea');
			await shot('1-typing');
			await toKeys();
			await shot('2-keys-mid', 90);
			await shot('3-keys');
			if (!BEFORE) {
				// The keys scrolled to their end, where they do not all fit.
				await tab.eval(`(() => { const k = document.querySelector('.dock .keys-pane'); k.scrollTop = k.scrollHeight; })()`);
				await shot('3b-keys-scrolled', 200);
				await tab.eval(`document.querySelector('.dock .keys-pane').scrollTop = 0`);
			}
			await toLine();
			await shot('4-back');
			// The keyboard down.
			await tab.eval(`document.activeElement?.blur()`);
			await shot('5-down');
			await toKeys();
			await shot('6-down-keys-mid', 90);
			await shot('7-down-keys');
			await toLine();
			await shot('8-down-back');
			if (!BEFORE) {
				// Tapping the box from the keys: typing again.
				await toKeys();
				await sleep(500);
				await tab.pointerClick('.dock .message-box textarea');
				await shot('9-box-tap');
			}
			if (!BEFORE) {
				// 直打 on: its box, the keys, and back.
				await tab.pointerClick('.dock .keys-toggle');
				await sleep(400);
				await tab.pointerClick('.direct-switch');
				await tab.until(`document.activeElement?.className.includes('direct-box')`, 'its box');
				await shot('10-direct');
				await tab.pointerClick('.dock .keys-toggle');
				await shot('11-direct-keys');
				await tab.pointerClick('.dock .keys-toggle');
				await shot('12-direct-back');
			}
			const errs = await tab.eval<string[]>(`window.__errors ?? []`);
			errors.push(...errs);
			writeFileSync(join(DIR, `${base}-errors.txt`), errors.join('\n') + '\n');
		} finally {
			await browser.close();
		}
	}, 180_000);
}
