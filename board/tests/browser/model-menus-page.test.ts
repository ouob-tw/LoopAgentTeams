// Every model menu of the board with a model of the host's settings added (#1078), at 375px and
// 1280px: the new-controller and new-agent forms, a running controller's switch, an ended one's wake,
// an agent's switch, a closed controller's 接回 and the 自動化 form. Each has what it had without the settings plus that model
// once, its name whole. Frames go to LAT_BOARD_SHOTS when it is set. Skipped without Chrome.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { setModels, startFixture, type Fixture } from '../harness.ts';
import { BOARD_STARTED, CHROME, launchChrome, shot, type Browser, type Tab } from '../browser.ts';

/** One the short names know nothing of, and longer than any built-in one. */
const OWN = 'claude-opus-9-preview-with-a-long-name-20270101-extended';
let fixture: Fixture;
let cookie: string;
let browser: Browser | undefined;
let tab: Tab;

const lastTurn = (session: string) => {
	mkdirSync(join(fixture.dir, 'transcripts'), { recursive: true });
	writeFileSync(join(fixture.dir, 'transcripts', `${session}.jsonl`), '');
	writeFileSync(join(fixture.dir, 'transcripts', `${session}.current.json`), JSON.stringify({ model: 'claude-opus-5-6', effort: 'medium', time: '2026-12-01T09:00:00Z' }));
};

beforeAll(async () => {
	if (!CHROME) return;
	fixture = await startFixture();
	cookie = await fixture.login('model-menus');
	const luna = fixture.bound('alpha', 'luna', { session_id: 's-luna' });
	mkdirSync(join(luna.workspace, '.git'), { recursive: true });
	fixture.report('s-luna', { tag: 'DONE', summary: '好了', hcom_name: 'luna', workspace: luna.workspace });
	fixture.report('s-gone', { tag: 'DONE', summary: '交付', hcom_name: 'rana', client: 'claude', workspace: luna.workspace });
	fixture.list([luna]);
	const listed = (session: string) => ({ agent: 'claude', agent_session: { kind: 'id', value: session }, agent_status: 'idle', cwd: luna.workspace, pane_id: `wA:p-${session}`, tab_id: `wA:t-${session}`, workspace_id: 'wA' });
	writeFileSync(
		join(fixture.dir, 'herdr.json'),
		JSON.stringify({ agents: [listed('s-luna'), listed('s-plain')], panes: ['s-luna', 's-plain'].map((s) => ({ pane_id: `wA:p-${s}`, tab_id: `wA:t-${s}`, workspace_id: 'wA', cwd: luna.workspace })), workspaces: [{ workspace_id: 'wA', number: 1, label: 'Alpha' }] })
	);
	fixture.setHcom({ agents: [['luna', 's-luna'], ['boro', 's-plain']].map(([name, session]) => ({ name, session_id: session, status: 'listening', launch_context: { pane_id: `wA:p-${session}` } })) });
	for (const session of ['s-luna', 's-gone', 's-plain']) lastTurn(session);
	// A controller seen in Herdr and then gone: a closed one.
	const gone = fixture.bound('alpha', 'vera', { session_id: 's-closed' });
	fixture.list([luna, gone]);
	const herdr = JSON.parse(readFileSync(join(fixture.dir, 'herdr.json'), 'utf8'));
	writeFileSync(join(fixture.dir, 'herdr.json'), JSON.stringify({ ...herdr, agents: [...herdr.agents, listed('s-closed')], panes: [...herdr.panes, { pane_id: 'wA:p-s-closed', tab_id: 'wA:t-s-closed', workspace_id: 'wA', cwd: luna.workspace }] }));
	lastTurn('s-closed');
	// Only one with a saved conversation is listed.
	writeFileSync(join(fixture.dir, 'transcripts', 's-closed.jsonl'), JSON.stringify({ kind: 'user', text: '幫我看一下', time: '2026-12-01T09:00:00Z' }) + '\n');
	await fixture.refresh(cookie);
	writeFileSync(join(fixture.dir, 'herdr.json'), JSON.stringify(herdr));
	const stopped = { data: { action: 'stopped', by: 'cli', reason: 'killed', snapshot: { name: 'vera', session_id: 's-closed', tool: 'claude', directory: luna.workspace } }, ts: new Date().toISOString(), type: 'life', instance: 'vera', id: 2 };
	writeFileSync(join(fixture.dir, 'hcom-events.jsonl'), JSON.stringify(stopped) + '\n');
	await fixture.refresh(cookie);
	browser = await launchChrome({ screen: `location.search + ' ' + document.body.innerText.slice(0, 800)` });
	tab = browser.tab;
	const [name, value] = cookie.split('=');
	await tab.send('Network.setCookie', { name, value, url: fixture.url });
}, 30_000);
afterAll(async () => {
	await browser?.close();
	await fixture?.cleanup();
});

const PICKER = '.dock .picker .part';
/** Open the model part's menu; its models. */
async function picker(search: string): Promise<string[]> {
	await tab.navigate(`${fixture.url}/${search}`);
	return openModels(PICKER, search);
}
/** A closed controller's page from the Herdr 分頁, its 接回 pressed. */
async function closedResume(): Promise<string[]> {
	await tab.navigate(`${fixture.url}/?tab=agents`);
	await tab.until(`${BOARD_STARTED} && !!document.querySelector('.inbox .closed .trigger')`, 'the closed row');
	await tab.eval(`document.querySelector('[data-closed="s-closed"]') || document.querySelector('.inbox .closed .trigger').click()`);
	await tab.until(`!!document.querySelector('[data-closed="s-closed"]')`, 'the closed controller');
	await tab.eval(`document.querySelector('[data-closed="s-closed"]').click()`);
	await tab.until(`!!document.querySelector('.detail .controls [data-action="resume"]')`, 'its 接回');
	await tab.eval(`document.querySelector('.detail .controls [data-action="resume"]').click()`);
	return openModels('.detail .wake .picker .part', '接回');
}
async function openModels(part: string, search: string): Promise<string[]> {
	await tab.until(`document.querySelector('${part}')?.getAttribute('aria-disabled') === 'false'`, `the model part of ${search}`);
	await tab.eval(`document.querySelector('${part}').click()`);
	await tab.until(`!!document.querySelector('.picker .menu')`, `the menu of ${search}`);
	return tab.eval(`[...document.querySelectorAll('.picker .menu [role=menuitemradio]')].map((item) => (item.querySelector('small') ?? item).textContent.trim().replace(/^✓ /, '')).filter((id) => id.startsWith('claude-'))`);
}
async function form(search: string): Promise<string[]> {
	await tab.navigate(`${fixture.url}/${search}`);
	await tab.until(`document.querySelectorAll('.new .settings select')[0]?.options.length > 2`, `the form of ${search}`);
	return tab.eval(`[...document.querySelectorAll('.new .settings select')[0].options].map((option) => option.value).filter(Boolean)`);
}
async function automation(id: string): Promise<string[]> {
	await tab.navigate(`${fixture.url}/?tab=automation`);
	await tab.until(`${BOARD_STARTED} && !!document.querySelector('.automation .add')`, 'the 自動化 list');
	await tab.eval(`document.querySelector('.automation .add').click()`);
	await tab.until(`!!document.querySelector('.detail form [data-kind="agent"]')`, 'the 自動化 form');
	await tab.eval(`document.querySelector('.detail form [data-kind="agent"]').click()`);
	await tab.until(`!!document.querySelector('.detail form [name=reviewModel]')`, 'the checker');
	await tab.eval(`document.querySelector('.detail form [data-review-client="claude"]').click()`);
	await tab.until(`document.querySelectorAll('#${id} option').length > 0`, 'the offered models');
	return tab.eval(`[...document.querySelectorAll('#${id} option')].map((option) => option.value)`);
}
const MENUS: [name: string, open: () => Promise<string[]>][] = [
	['1-new-controller', () => form('?launch')],
	['2-new-agent', () => form('?new-agent=wA')],
	['3-controller-switch', () => picker('?controller=s-luna')],
	['4-wake', () => picker('?controller=s-gone')],
	['5-agent-switch', () => picker('?agent=s-plain')],
	['6-automation', () => automation('automation-models')],
	['7-automation-checker', () => automation('automation-review-models')],
	['8-closed-resume', closedResume]
];

/** Nothing cut: each choice's text fits its box, the box is within the window, and neither end is
 *  under a neighbouring pane or above the top. */
async function choicesSeen(name: string) {
	expect([name, await tab.eval(`[...document.querySelectorAll('.picker .menu [role=menuitemradio]')].filter((item) => { item.scrollIntoView({ block: 'nearest' }); const box = item.getBoundingClientRect(); return !(item.scrollWidth <= item.clientWidth + 1 && box.left >= 0 && box.right <= innerWidth && [box.left + 2, box.right - 2].every((x) => item.contains(document.elementFromPoint(x, box.top + box.height / 2)))); }).map((item) => item.textContent.trim())`)]).toEqual([name, []]);
}

// The detail pane is narrowest just past the phone layout, narrower than a long name.
test.skipIf(!CHROME)('a closed controller’s 接回 menu is on screen at every width', async () => {
	setModels(fixture, `[models]\nopus = "${OWN}"\n`);
	for (const width of [320, 375, 600, 761, 768, 1024, 1280, 1440]) {
		await tab.send('Emulation.setDeviceMetricsOverride', { width, height: 800, deviceScaleFactor: 1, mobile: width < 700 });
		await closedResume();
		await choicesSeen(`${width}px`);
		expect([width, await tab.eval('document.documentElement.scrollWidth <= innerWidth')]).toEqual([width, true]);
		await tab.eval(`document.querySelector('.detail .wake .picker .menu').scrollIntoView({ block: 'nearest' })`);
		await shot(tab, `${width}-closed-resume-widths`);
	}
}, 90_000);

for (const width of [375, 1280]) {
	test.skipIf(!CHROME)(`${width}px: every model menu has the settings' model once, its name whole, and the rest as before`, async () => {
		await tab.send('Emulation.setDeviceMetricsOverride', { width, height: 900, deviceScaleFactor: 1, mobile: width < 700 });
		for (const [name, open] of MENUS) {
			setModels(fixture, null);
			const before = await open();
			await shot(tab, `${width}-${name}-before`);
			setModels(fixture, `[models]\nopus = "${OWN}"\n`);
			expect([name, await open()]).toEqual([name, [...before, OWN]]);
			await choicesSeen(name);
			expect(await tab.eval(`[...document.querySelectorAll('.picker .menu > .note')].every((note) => note.getBoundingClientRect().right <= note.parentElement.getBoundingClientRect().right)`)).toBe(true);
			// The built-in ones stay on one line each.
			expect(
				await tab.eval(`[...document.querySelectorAll('.picker .menu [role=menuitemradio] small')].every((id) => Math.abs(id.getBoundingClientRect().bottom - id.parentElement.getBoundingClientRect().bottom) < 12 && id.parentElement.getBoundingClientRect().height < 40)`)
			).toBe(true);
			// The first select shows the model picked, for the frame.
			if (name.includes('new-')) await tab.eval(`(() => { const select = document.querySelectorAll('.new .settings select')[0]; select.value = '${OWN}'; select.dispatchEvent(new Event('change', { bubbles: true })); select.scrollIntoView({ block: 'center' }); })()`);
			else if (name.includes('automation')) await tab.eval(`document.querySelector('[list="${name.includes('checker') ? 'automation-review-models' : 'automation-models'}"]').scrollIntoView({ block: 'center' })`);
			else await tab.eval(`[...document.querySelectorAll('.picker .menu [role=menuitemradio]')].find((item) => item.textContent.includes('${OWN}')).scrollIntoView({ block: 'nearest' })`);
			await shot(tab, `${width}-${name}-after`);
		}
	}, 90_000);

	test.skipIf(!CHROME)(`${width}px: a broken settings file is said beside the menus`, async () => {
		await tab.send('Emulation.setDeviceMetricsOverride', { width, height: 900, deviceScaleFactor: 1, mobile: width < 700 });
		setModels(fixture, '[models]\nopus = \n');
		for (const [name, open] of [MENUS[0], MENUS[2], MENUS[5]]) {
			await open();
			await tab.until(`document.querySelector('[data-model-notice]')?.textContent.includes('第 2 行語法錯誤')`, `the notice of ${name}`);
			expect(await tab.eval('document.documentElement.scrollWidth <= innerWidth')).toBe(true);
			await tab.eval(`document.querySelector('[data-model-notice]').scrollIntoView({ block: 'center' })`);
			await shot(tab, `${width}-${name}-broken`);
		}
	}, 60_000);
}
