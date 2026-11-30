// How a row of the 送出紀錄 is laid out, in a real browser: 查看對話 stays at the row's top right,
// beside the first line only (time and state), and everything under it uses the row's whole width;
// a sent text has no paragraph margins around it, here and in the 操作紀錄. Measured on phones and
// a desktop, light and dark, with the default text and with the board's largest text on a system
// font 1.3 times the usual. An attached file's icon keeps its size beside an unbroken name, there
// and in the conversation. Fails when the host has no Chrome. LAT_BOARD_SHOTS names a folder for
// frames of every look.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test';
import { startFixture, type Fixture } from '../harness.ts';
import { CHROME, launchChrome, shot, type Browser, type Tab } from '../browser.ts';

let fixture: Fixture;
let cookie: string;
let browser: Browser | undefined;
let tab: Tab;

const LONG = '為什麼在 PWA 應用程式打開 demo 頁面，然後再返回這個看板，頁面會被刷新一次，然後再回到剛剛訊息的位置？';
const URL_TEXT = `https://example.com/${'a-very-long-path-without-any-break'.repeat(5)}`;
const TYPED = `${LONG}\n第二行\n\n空一行之後\n${URL_TEXT}`;
/** A file no longer on the host, then one the board still has, its name unbroken. */
const message = (present: string) =>
	`${TYPED}\n\n附件：\n/home/someone/lat-uploads/0123456789abcdef-a-file-with-a-rather-long-name-that-has-to-wrap-somewhere-${'x'.repeat(60)}.docx\n${present}`;

const start = Date.now() - 60 * 60_000;
const at = (minute: number) => new Date(start + minute * 60_000).toISOString();

beforeAll(async () => {
	if (!CHROME) return;
	fixture = await startFixture();
	cookie = await fixture.login('sent-log-layout');
	// A controller in a Herdr tab, so its page has the 操作紀錄 tab too.
	const lead = fixture.bound('lat', 'lead', { session_id: 's-lead' });
	fixture.list([lead]);
	fixture.setHcom({ agents: [{ name: 'lead', session_id: 's-lead', status: 'listening', launch_context: { pane_id: 'wA:p1' } }] });
	writeFileSync(
		join(fixture.dir, 'herdr.json'),
		JSON.stringify({
			agents: [{ agent: 'claude', agent_session: { kind: 'id', value: 's-lead' }, agent_status: 'idle', cwd: '/home/someone/projects/lat', pane_id: 'wA:p1', tab_id: 'wA:t1', workspace_id: 'wA' }],
			panes: [{ pane_id: 'wA:p1', workspace_id: 'wA', cwd: '/home/someone/projects/lat' }],
			workspaces: [{ workspace_id: 'wA', number: 1, label: 'Alpha' }],
			tabs: [{ tab_id: 'wA:t1', workspace_id: 'wA', label: '主控' }]
		})
	);
	const present = join(fixture.dir, 'uploads', `0123456789abcdef-${'x'.repeat(80)}.docx`);
	mkdirSync(join(fixture.dir, 'uploads'), { recursive: true });
	writeFileSync(present, 'fixture');
	const MESSAGE = message(present);
	mkdirSync(join(fixture.dir, 'transcripts'), { recursive: true });
	writeFileSync(join(fixture.dir, 'transcripts', 's-lead.jsonl'), JSON.stringify({ kind: 'user', time: at(0), text: MESSAGE }) + '\n');
	const base = { controllerId: 's-lead', hcomName: 'lead' };
	const action = { agentId: 's-lead', name: 'lead', route: 'hcom', pane: null, ok: true, error: null };
	const entries = [
		{ ...base, id: 'sent', kind: 'message', time: at(1), text: MESSAGE, ok: true, error: null },
		{ ...base, id: 'failed', kind: 'message', time: at(2), text: TYPED, ok: false, error: '主控忙碌中，這次沒有送到它的輸入框，請稍後再試一次' },
		{ id: 'esc', kind: 'agent-action', action: 'interrupt', time: at(3), ...action, text: null },
		{ ...base, id: 'answer', kind: 'answer', time: at(4), questionId: 'ASK-1', revision: 1, title: LONG, answer: LONG, note: LONG, state: 'recorded' },
		{ ...base, id: 'launch', kind: 'launch', time: at(5), client: 'claude', folder: `/home/someone/projects/${'long-folder-name-'.repeat(8)}`, text: LONG, state: 'active' },
		{ id: 'bound', kind: 'launch-bound', time: at(5), launchId: 'launch', controllerId: 's-lead' },
		{ id: 'log', kind: 'agent-action', action: 'send', time: at(6), ...action, text: MESSAGE }
	];
	mkdirSync(join(fixture.dir, 'board-state'), { recursive: true });
	writeFileSync(join(fixture.dir, 'board-state', 'sent-log.jsonl'), entries.map((entry) => JSON.stringify(entry) + '\n').join(''));
	await fixture.refresh(cookie);
}, 30_000);
afterEach(async () => {
	await browser?.close();
	browser = undefined;
});
afterAll(async () => {
	await fixture?.cleanup();
});

/** A new Chrome on the controller's 送出紀錄; `largest` sets the board's largest text and a system font of 21px. */
async function visit(width: number, scheme: 'light' | 'dark', largest: boolean) {
	browser = await launchChrome({
		scripts: largest ? [`localStorage.setItem('lat-board-min-font', '24'); localStorage.setItem('lat-board-scale', '150')`] : []
	});
	tab = browser.tab;
	const [name, value] = cookie.split('=');
	await tab.send('Network.setCookie', { name, value, url: fixture.url });
	await tab.send('Emulation.setDeviceMetricsOverride', { width, height: width > 760 ? 900 : 800, deviceScaleFactor: 1, mobile: width <= 760 });
	await tab.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: scheme }] });
	if (largest) await tab.send('Page.setFontSizes', { fontSizes: { standard: 21 } });
	await tab.navigate(`${fixture.url}/?agent=s-lead`);
	await tab.until(`(document.querySelector('#tab-sent')?.click(), document.querySelectorAll('#panel-sent li[data-entry]').length === 5)`, 'the sent log');
	await tab.until(`!!document.querySelector('#panel-sent .attached .file') && !!document.querySelector('#panel-sent .attached .gone')`, 'the attachments');
}

type Row = {
	id: string;
	/** The blocks under the first line: how far each stops short of the row's inside, and whether it starts under the button. */
	blocks: { name: string; short: number; below: boolean }[];
	/** 查看對話: its size, its distance from the row's inside top and right, and whether it lies over any line of the first block. */
	button: { width: number; height: number; top: number; right: number; over: boolean; beside: boolean } | null;
	margins: string[];
	/** Blank space above each sent text, and under the row's last block. */
	above: number[];
	under: number;
	/** Elements reaching out of the row's inside, or cutting their own content off sideways. */
	out: string[];
};

/** Every row of the list in `panel`, measured. */
const rows = (panel: string) =>
	tab.eval<Row[]>(`[...document.querySelectorAll('${panel} li[data-entry], ${panel} li[data-action]')].map((row) => {
		const style = getComputedStyle(row), r = row.getBoundingClientRect(), px = (name) => parseFloat(style[name]);
		const inner = { left: r.left + px('borderLeftWidth') + px('paddingLeft'), right: r.right - px('borderRightWidth') - px('paddingRight'), top: r.top + px('borderTopWidth') + px('paddingTop'), bottom: r.bottom - px('borderBottomWidth') - px('paddingBottom') };
		const meta = row.querySelector('.meta'), button = row.querySelector('button.jump');
		const shown = [...row.querySelectorAll('.meta, .meta ~ p, .title, .text, .attached')].filter((node, i, all) => all.indexOf(node) === i && node.tagName !== 'BUTTON' && !node.closest('dialog'));
		const under = shown.filter((node) => node !== meta);
		const b = button?.getBoundingClientRect();
		const range = document.createRange();
		range.selectNodeContents(meta);
		const lines = [...range.getClientRects()];
		const m = meta.getBoundingClientRect();
		return {
			id: row.dataset.entry ?? row.dataset.action,
			blocks: under.map((node) => { const n = node.getBoundingClientRect(); return { name: node.className, short: Math.max(n.left - inner.left, inner.right - n.right), below: !b || n.top >= b.bottom - 0.5 }; }),
			button: b ? { width: b.width, height: b.height, top: b.top - inner.top, right: inner.right - b.right, over: lines.some((l) => l.right > b.left + 0.5 && l.left < b.right && l.bottom > b.top && l.top < b.bottom), beside: m.top < b.bottom && m.bottom > b.top && m.right <= b.left + 0.5 } : null,
			margins: [...row.querySelectorAll('p')].filter((p) => !p.closest('dialog')).map((p) => getComputedStyle(p).marginTop + ' ' + getComputedStyle(p).marginBottom),
			above: [...row.querySelectorAll('p.text')].filter((p) => !p.closest('dialog')).map((p) => { const before = [...row.querySelectorAll('*')].filter((node) => node !== p && !node.contains(p) && !p.contains(node) && node.compareDocumentPosition(p) & Node.DOCUMENT_POSITION_FOLLOWING && node.getBoundingClientRect().height); const edge = Math.max(inner.top, ...before.map((node) => node.getBoundingClientRect().bottom), b ? b.bottom : 0); return p.getBoundingClientRect().top - edge; }),
			under: inner.bottom - Math.max(...shown.map((node) => node.getBoundingClientRect().bottom), b ? b.bottom : 0),
			out: [...row.querySelectorAll('*')].filter((node) => { const n = node.getBoundingClientRect(); if (!n.width || node.closest('dialog, svg')) return false; return n.left < inner.left - 0.5 || n.right > inner.right + 0.5 || (node.clientWidth && node.scrollWidth > node.clientWidth + 1); }).map((node) => node.tagName + '.' + node.className)
		};
	})`);

const FITS = `document.documentElement.scrollWidth <= window.innerWidth`;

/** Each attached file's icon in `panel`: how far its size is from the 1.1em it is drawn at, and its
 *  place: at the link's left, the name to its right, the link inside its list. */
const icons = (panel: string) =>
	tab.eval<{ off: number; placed: boolean }[]>(`[...document.querySelectorAll('${panel} .attached .file > svg')].map((icon) => {
		const link = icon.parentElement, i = icon.getBoundingClientRect(), l = link.getBoundingClientRect(), list = link.closest('.attached').getBoundingClientRect();
		const name = document.createRange();
		name.selectNodeContents(link.lastChild);
		const size = 1.1 * parseFloat(getComputedStyle(link).fontSize);
		return { off: Math.max(Math.abs(i.width - size), Math.abs(i.height - size)), placed: Math.abs(i.left - l.left) <= 0.5 && [...name.getClientRects()].every((r) => r.left >= i.right) && l.left >= list.left - 0.5 && l.right <= list.right + 0.5 };
	})`);

/** What every row of either log holds to. */
function plain(row: Row) {
	for (const margin of row.margins) expect({ id: row.id, margin }).toEqual({ id: row.id, margin: '0px 0px' });
	for (const space of row.above) expect({ id: row.id, above: space <= 8 }).toEqual({ id: row.id, above: true });
	expect({ id: row.id, under: row.under <= 1 }).toEqual({ id: row.id, under: true });
	expect({ id: row.id, out: row.out }).toEqual({ id: row.id, out: [] });
}

for (const width of [360, 390, 1280]) {
	for (const largest of [false, true]) {
		for (const scheme of ['light', 'dark'] as const) {
			const look = `${width}px ${scheme}${largest ? ', the largest text' : ''}`;
			test.skipIf(!CHROME)(`${look}: a row's content uses its whole width under 查看對話 and the first line`, async () => {
				await visit(width, scheme, largest);
				if (largest) expect(await tab.eval<number>(`parseFloat(getComputedStyle(document.documentElement).fontSize)`)).toBeCloseTo(21 * 1.5, 0);
				const frame = `sent-log-${width}-${scheme}${largest ? '-largest' : ''}`;
				await shot(tab, frame);
				const measured = await rows('#panel-sent');
				expect(measured.map((row) => [row.id, !!row.button])).toEqual([
					['launch', true],
					['answer', false],
					['esc', false],
					['failed', false],
					['sent', true]
				]);
				for (const row of measured) {
					plain(row);
					for (const block of row.blocks) expect({ id: row.id, ...block, short: block.short <= 1 }).toEqual({ id: row.id, name: block.name, short: true, below: true });
					if (!row.button) continue;
					expect({ id: row.id, size: row.button.width >= 44 && row.button.height >= 44 }).toEqual({ id: row.id, size: true });
					expect(Math.abs(row.button.top)).toBeLessThanOrEqual(1);
					expect(Math.abs(row.button.right)).toBeLessThanOrEqual(1);
					expect({ id: row.id, over: row.button.over, beside: row.button.beside }).toEqual({ id: row.id, over: false, beside: true });
				}
				// The line breaks typed are kept, a blank line too.
				expect(await tab.eval<string>(`document.querySelector('#panel-sent li[data-entry="sent"] p.text').innerText`)).toBe(TYPED);
				expect(await tab.eval(`getComputedStyle(document.querySelector('#panel-sent li[data-entry="sent"] p.text')).whiteSpace`)).toBe('pre-wrap');
				expect(await tab.eval(FITS)).toBe(true);
				// A frame of the oldest row, a message with a button, from its top: on a tall screen, as the
				// largest text leaves little of the log under the page's header.
				await tab.send('Emulation.setDeviceMetricsOverride', { width, height: 2000, deviceScaleFactor: 1, mobile: width <= 760 });
				await tab.eval(`(() => { const row = document.querySelector('#panel-sent li[data-entry="sent"]'); row.style.scrollMarginTop = '220px'; row.scrollIntoView({ block: 'start' }); })()`);
				await shot(tab, `${frame}-sent`);

				const sentIcons = await icons('#panel-sent');

				await tab.eval(`document.querySelector('#tab-log').click()`);
				await tab.until(`!!document.querySelector('#panel-log:not([hidden]) li p.text')`, 'the action log');
				const actions = await rows('#panel-log');
				expect(actions.length).toBeGreaterThan(0);
				for (const row of actions) {
					plain(row);
					for (const block of row.blocks) expect({ id: row.id, name: block.name, short: block.short <= 1 }).toEqual({ id: row.id, name: block.name, short: true });
				}
				expect(await tab.eval(FITS)).toBe(true);
				await shot(tab, `${frame}-actions`);
				const logIcons = await icons('#panel-log');

				await tab.eval(`document.querySelector('#tab-transcript').click()`);
				await tab.until(`!!document.querySelector('#panel-transcript li.said .attached .file')`, 'the attachment in the conversation');
				await tab.eval(`document.querySelector('#panel-transcript li.said .attached').scrollIntoView({ block: 'center' })`);
				await shot(tab, `${frame}-transcript`);
				expect(await tab.eval(FITS)).toBe(true);
				for (const [panel, found] of [['sent', sentIcons], ['log', logIcons], ['transcript', await icons('#panel-transcript')]] as const) {
					expect({ panel, icons: found.map((icon) => ({ full: icon.off <= 0.5, placed: icon.placed })) }).toEqual({ panel, icons: [{ full: true, placed: true }] });
				}
				expect(tab.errors).toEqual([]);
			}, 60_000);
		}
	}
}
