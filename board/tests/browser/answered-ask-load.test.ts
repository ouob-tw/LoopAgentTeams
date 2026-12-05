// A controller's page while its conversation is read (#812): until the conversation's first page
// comes, only the board asks with a button for the user show above it; the answered ones wait for
// their place by time, so none shows at the top and then drops away. Every [data-ask] the page
// draws is written down from the first moment, the conversation's stream held back until the
// waiting card is checked. Skipped when the host has no Chrome.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { startFixture, type Fixture } from '../harness.ts';
import { CHROME, launchChrome, shot } from '../browser.ts';

let fixture: Fixture;
let cookie: string;
let asksDir: string;
const iso = (at: number) => new Date(at).toISOString();
const write = (name: string, record: object) => writeFileSync(join(asksDir, name), JSON.stringify(record), { mode: 0o600 });

/** A permission ask of the controller as the hook writes it. */
function putAsk(id: string, created: number, outcome: string | null, client = 'claude') {
	write(`${id}.json`, {
		id,
		client,
		session_id: 's-lead',
		hcom_name: null,
		herdr_pane: 'wA:p-s-lead',
		cwd: '/work',
		kind: 'permission',
		tool_name: 'Bash',
		tool_input: { command: `echo ${id}` },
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
	fixture.list([fixture.bound('lat', 'lead', { session_id: 's-lead' })]);
	const agent = { agent: 'claude', agent_session: { kind: 'id', value: 's-lead' }, agent_status: 'blocked', cwd: '/work', pane_id: 'wA:p-s-lead', tab_id: 'wA:t-s-lead', workspace_id: 'wA' };
	writeFileSync(join(fixture.dir, 'herdr.json'), JSON.stringify({ agents: [agent], workspaces: [{ workspace_id: 'wA', number: 1, label: 'Alpha' }], tabs: [{ tab_id: 'wA:t-s-lead', workspace_id: 'wA', label: 's-lead' }] }));
	// A long conversation: the oldest answered ask is far below its first page.
	const start = Date.now() - 3_600_000;
	const lines = Array.from({ length: 300 }, (_, at) => JSON.stringify({ kind: at % 2 ? 'assistant' : 'user', time: iso(start + at * 10_000), text: `第 ${at} 句` }));
	mkdirSync(join(fixture.dir, 'transcripts'), { recursive: true });
	writeFileSync(join(fixture.dir, 'transcripts', 's-lead.jsonl'), lines.join('\n') + '\n');
	putAsk('terminal-old', start + 50_000, 'terminal');
	write('terminal-old.result.json', { kind: 'terminal', decision: 'allow', at: iso(start + 51_000) });
	putAsk('filled-new', start + 2_900_000, 'filled');
	write('filled-new.result.json', { kind: 'answer', decision: 'allow', at: iso(start + 2_901_000) });
	// Codex allowed after its turn ended: answered, its run not seen yet (`allowed_waiting`).
	putAsk('allowed-codex', start + 1_500_000, 'allowed', 'codex');
	write('allowed-codex.result.json', { kind: 'answer', decision: 'allow', at: iso(start + 1_501_000) });
	putAsk('waiting', Date.now(), null);
	await fixture.refresh(cookie);
}, 30_000);
afterAll(async () => {
	await fixture?.cleanup();
});

test.skipIf(!CHROME)('while a controller\'s conversation is read, answered permission asks never show; the waiting one shows and takes an answer', async () => {
	const browser = await launchChrome({ scripts: [WATCH, HOLD_STREAM] });
	try {
		const { tab } = browser;
		const [name, value] = cookie.split('=');
		await tab.send('Network.setCookie', { name, value, url: fixture.url });
		await tab.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
		await tab.send('Page.navigate', { url: `${fixture.url}/?controller=s-lead` });
		const card = (id: string) => `document.querySelector('.detail [data-ask="${id}"]')`;
		await tab.until(`!!${card('waiting')}`, 'the waiting card while the conversation is read');
		expect(await tab.eval(`document.querySelector('.history')?.innerText.includes('讀取中')`)).toBe(true);
		expect(await tab.eval(`[...${card('waiting')}.querySelectorAll('button')].map((b) => b.innerText)`)).toEqual(['允許', '拒絕']);
		await shot(tab, 'answered-ask-load-reading');
		await tab.eval('window.release()');
		await tab.until(`!!document.querySelector('.history ol') && !!${card('terminal-old')} && !!${card('filled-new')} && !!${card('allowed-codex')}`, 'the conversation with every card in place');
		await shot(tab, 'answered-ask-load-read');

		const drawn = await tab.eval<{ id: string; state: string; buttons: string[]; read: boolean }[]>('window.drawn');
		// Before the conversation is shown, the waiting card alone.
		expect([...new Set(drawn.filter((seen) => !seen.read).map((seen) => seen.id))]).toEqual(['waiting']);
		// No answered card ever took an answer.
		expect(drawn.filter((seen) => seen.id !== 'waiting' && seen.buttons.length)).toEqual([]);
		expect(await tab.eval(`${card('allowed-codex')}.dataset.state`)).toBe('allowed_waiting');
		// Once read: the waiting card still answerable, on top as the newest.
		expect(await tab.eval(`[...${card('waiting')}.querySelectorAll('button')].map((b) => b.innerText)`)).toEqual(['允許', '拒絕']);
		expect(await tab.eval(`document.querySelector('.history ol [data-ask]')?.dataset.ask`)).toBe('waiting');
	} finally {
		await browser.close();
	}
}, 60_000);
