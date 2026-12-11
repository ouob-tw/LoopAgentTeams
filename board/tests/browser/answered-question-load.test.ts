// An agent's page while its conversation is read (#885): until the conversation's first page comes,
// only the board ask its hook still waits on shows above it. A question answered on the board, one
// answered late as a message, and one whose wait ran out while the user went on in the conversation
// all wait for their place by time, so none shows at the top and then drops away. Every [data-ask]
// the page draws is written down from the first moment, the conversation's stream held back until
// the waiting card is checked; at 1280 and at a 390 phone. With LAT_BOARD_SHOTS set, the frames of
// each load are saved there. Skipped when the host has no Chrome.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { startFixture, type Fixture } from '../harness.ts';
import { CHROME, launchChrome, type Tab } from '../browser.ts';

let fixture: Fixture;
let cookie: string;
let asksDir: string;
const iso = (at: number) => new Date(at).toISOString();
const write = (name: string, record: object) => writeFileSync(join(asksDir, name), JSON.stringify(record), { mode: 0o600 });
const pick = (id: string) => ({ answers: { [`Q ${id}?`]: 'A' }, picks: [{ select: [0], other: false, text: '' }] });

/** A question of the agent as the hook writes it. */
function putQuestion(id: string, created: number, outcome: string | null) {
	write(`${id}.json`, {
		id,
		client: 'claude',
		session_id: 's-ag',
		hcom_name: null,
		herdr_pane: 'wA:p-s-ag',
		cwd: '/work',
		kind: 'question',
		tool_use_id: `toolu_${id}`,
		tool_input: { questions: [{ question: `Q ${id}?`, header: 'Pick', multiSelect: false, options: [{ label: 'A', description: 'a' }, { label: 'B', description: 'b' }] }] },
		created_at: iso(created),
		deadline_at: iso(created + 10 * 60_000),
		hook_pid: process.pid,
		outcome,
		outcome_at: outcome ? iso(created + 1_000) : null
	});
}

/** Every ask card drawn, with its state and buttons and whether the conversation was shown yet. */
const WATCH = `(() => {
	window.drawn = [];
	const look = () => {
		for (const card of document.querySelectorAll('.detail [data-ask]'))
			window.drawn.push({ id: card.dataset.ask, state: card.dataset.state, buttons: [...card.querySelectorAll('button')].map((b) => b.innerText), read: !!document.querySelector('.history ol') });
	};
	new MutationObserver(look).observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
})()`;
/** The conversation's stream opened only once \`window.release()\` is called. */
const HOLD_STREAM = `(() => {
	let go;
	const held = new Promise((resolve) => (go = resolve));
	window.release = () => go();
	const Real = window.EventSource;
	window.EventSource = function (url, options) {
		if (!String(url).includes('/api/transcript/events')) return new Real(url, options);
		const stand = new EventTarget();
		const listeners = [];
		const add = stand.addEventListener.bind(stand);
		stand.addEventListener = (...args) => (listeners.push(args), add(...args));
		let real;
		stand.close = () => real?.close();
		held.then(() => {
			real = new Real(url, options);
			for (const key of ['onmessage', 'onerror', 'onopen']) if (stand[key]) real[key] = stand[key];
			for (const args of listeners) real.addEventListener(...args);
		});
		return stand;
	};
})()`;

beforeAll(async () => {
	if (!CHROME) return;
	fixture = await startFixture();
	cookie = await fixture.login();
	asksDir = join(fixture.dir, 'board-asks');
	mkdirSync(asksDir, { recursive: true });
	const agent = { agent: 'claude', agent_session: { kind: 'id', value: 's-ag' }, agent_status: 'blocked', cwd: '/work', pane_id: 'wA:p-s-ag', tab_id: 'wA:t-s-ag', workspace_id: 'wA' };
	writeFileSync(join(fixture.dir, 'herdr.json'), JSON.stringify({ agents: [agent], workspaces: [{ workspace_id: 'wA', number: 1, label: 'Alpha' }], tabs: [{ tab_id: 'wA:t-s-ag', workspace_id: 'wA', label: 's-ag' }] }));
	// A long conversation: the questions asked early are far below its first page.
	const start = Date.now() - 3_600_000;
	const lines = Array.from({ length: 300 }, (_, at) => JSON.stringify({ kind: at % 2 ? 'assistant' : 'user', time: iso(start + at * 10_000), text: `第 ${at} 句` }));
	mkdirSync(join(fixture.dir, 'transcripts'), { recursive: true });
	writeFileSync(join(fixture.dir, 'transcripts', 's-ag.jsonl'), lines.join('\n') + '\n');
	putQuestion('filled', start + 100_000, 'filled');
	write('filled.result.json', { kind: 'answer', ...pick('filled'), at: iso(start + 101_000) });
	putQuestion('late', start + 200_000, 'timed_out');
	write('late.result.json', { kind: 'timeout', at: iso(start + 201_000) });
	write('late.late.json', { kind: 'answer', ...pick('late'), at: iso(start + 300_000), outcome: 'relayed', outcome_at: iso(start + 301_000) });
	// Its wait ran out and the user went on in the conversation instead: still answerable, at its place.
	putQuestion('moved-on', start + 400_000, 'timed_out');
	write('moved-on.result.json', { kind: 'timeout', at: iso(start + 401_000) });
	putQuestion('waiting', Date.now(), null);
	await fixture.refresh(cookie);
}, 30_000);
afterAll(async () => {
	await fixture?.cleanup();
});

/** Screenshots of the load as fast as they come until `done` holds, when LAT_BOARD_SHOTS is set. */
async function frames(tab: Tab, name: string, done: () => Promise<boolean>) {
	const folder = process.env.LAT_BOARD_SHOTS;
	let at = 0;
	for (const end = Date.now() + 10_000; Date.now() < end; ) {
		const finished = await done();
		if (folder) {
			const { data } = (await tab.send('Page.captureScreenshot', { format: 'png' })) as { data: string };
			mkdirSync(folder, { recursive: true });
			writeFileSync(join(folder, `${name}-${String(at++).padStart(2, '0')}.png`), Buffer.from(data, 'base64'));
		}
		if (finished) return;
	}
}

for (const width of [1280, 390])
	test.skipIf(!CHROME)(`at ${width}, while an agent's conversation is read, answered and timed-out questions never show; the waiting one shows and takes an answer`, async () => {
		const browser = await launchChrome({ scripts: [WATCH, HOLD_STREAM] });
		try {
			const { tab } = browser;
			const [name, value] = cookie.split('=');
			const phone = width === 390;
			await tab.send('Network.setCookie', { name, value, url: fixture.url });
			await tab.send('Emulation.setDeviceMetricsOverride', { width, height: phone ? 844 : 900, deviceScaleFactor: phone ? 2 : 1, mobile: phone });
			await tab.send('Page.navigate', { url: `${fixture.url}/?agent=s-ag` });
			const card = (id: string) => `document.querySelector('.detail [data-ask="${id}"]')`;
			const read = `!!document.querySelector('.history ol') && !!${card('filled')} && !!${card('late')} && !!${card('moved-on')}`;
			await tab.until(`!!${card('waiting')}`, 'the waiting card while the conversation is read');
			expect(await tab.eval(`document.querySelector('.history')?.innerText.includes('讀取中')`)).toBe(true);
			expect(await tab.eval(`[...${card('waiting')}.querySelectorAll('button')].map((b) => b.innerText)`)).toEqual(['送出答案']);
			await frames(tab, `answered-question-load-${width}-a`, async () => true);
			await tab.eval('window.release()');
			await frames(tab, `answered-question-load-${width}-b`, () => tab.eval<boolean>(read));
			await tab.until(read, 'the conversation with every card in place');

			const drawn = await tab.eval<{ id: string; state: string; buttons: string[]; read: boolean }[]>('window.drawn');
			// Before the conversation is shown, the waiting card alone.
			expect([...new Set(drawn.filter((seen) => !seen.read).map((seen) => seen.id))]).toEqual(['waiting']);
			// Once read: the waiting card still answerable, on top as the newest; the one whose wait ran
			// out answerable at its place, far down.
			expect(await tab.eval(`document.querySelector('.history ol [data-ask]')?.dataset.ask`)).toBe('waiting');
			expect(await tab.eval(`[...${card('waiting')}.querySelectorAll('button')].map((b) => b.innerText)`)).toEqual(['送出答案']);
			expect(await tab.eval(`${card('moved-on')}.dataset.state`)).toBe('timed_out');
			expect(await tab.eval(`!!${card('moved-on')}.querySelector('form')`)).toBe(true);
		} finally {
			await browser.close();
		}
	}, 60_000);
