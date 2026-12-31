// The pre-authorization tab of a controller's page, on one built board and the real helper: the
// branch table with its switches, standing yeses and site locks, the old settings of a project without
// one, the result and where each value comes from, changes saved as they are made, links into the settings
// dialog, a project [advisor] that is not in effect, broken files, a window only half set, a global
// change and another controller. Headless Chrome over its DevTools protocol;
// skipped when the host has no Chrome.
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { startFixture, uvPython, type Fixture } from '../harness.ts';
import { BRANCH_TABLE, siteLock } from '../branch-table.ts';
import { CHROME, launchChrome, shot, type Browser, type Tab } from '../browser.ts';

const SECTION = `document.querySelector('.detail section[aria-label="預先授權（專案）"]')`;
const DIALOG = `document.querySelector('dialog section[aria-label="預先授權（全域）"]')`;
const row = (action: string) => `${SECTION}.querySelector('tr[data-action="${action}"]')`;
const RESULT = (action: string) => `${row(action)}.querySelector('.result').innerText.replace(/\\s+/g, ' ')`;
const SUB = (action: string, label: string) => `(() => { for (let tr = ${row(action)}.nextElementSibling; tr?.classList.contains('sub'); tr = tr.nextElementSibling) if (tr.querySelector('.action').innerText === ${JSON.stringify(label)}) return tr; })()`;
const SUB_RESULT = (action: string, label: string) => `${SUB(action, label)}.querySelector('.result').innerText.replace(/\\s+/g, ' ')`;
const button = (scope: string, label: string) => `[...${scope}.querySelectorAll('button')].find((b) => b.innerText.trim() === ${JSON.stringify(label)})`;
const allow = (action: string, value: string) => `${row(action)}.querySelector('button.${value}')`;
const alertText = `[...${SECTION}.querySelectorAll('[role="alert"]')].map((a) => a.innerText).join(' ')`;
const SAVED = `${SECTION}.querySelector('[role="status"]')?.innerText === '已儲存'`;
const OPEN_DIALOG = `document.querySelector('dialog[aria-labelledby="settings-title"]')?.open || void [...document.querySelectorAll('[aria-label="設定"]')].find((b) => b.offsetParent !== null)?.click()`;
const GLOBAL = `[actions.push]
allow = false

[actions.deploy-test]
allow = true

[advisor]
may_settle = ["全域的一條"]
`;

let fixture: Fixture;
let cookie: string;
let config: string;
let globalFile: string;
let projectFile: string;
let sessionId: string;
let sameProject: string;
let otherProject: string;
let browser: Browser | undefined;

beforeAll(async () => {
	if (!CHROME) return;
	config = mkdtempSync(join(tmpdir(), 'lat-board-preauth-'));
	globalFile = join(config, 'lat/preauth.toml');
	mkdirSync(join(config, 'lat'));
	fixture = await startFixture({ env: { XDG_CONFIG_HOME: config } });
	const luna = fixture.bound('alpha', 'luna');
	spawnSync('git', ['init', '-q', '-b', 'dev', luna.workspace]);
	projectFile = join(luna.workspace, '.lat/preauth.toml');
	sessionId = luna.session_id;
	spawnSync('git', ['-C', luna.workspace, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'x']);
	const nova = fixture.bound('beta', 'nova');
	rmSync(nova.workspace, { recursive: true, force: true });
	spawnSync('git', ['-C', luna.workspace, 'worktree', 'add', '-q', nova.workspace]);
	sameProject = nova.session_id;
	const orin = fixture.bound('gamma', 'orin');
	spawnSync('git', ['init', '-q', '-b', 'dev', orin.workspace]);
	writeFileSync(join(orin.workspace, '.lat/preauth.toml'), '[actions.push]\nallow = false\n');
	otherProject = orin.session_id;
	fixture.setHelper({ output: { controllers: [luna, nova, orin] }, realPreauth: uvPython() });
	cookie = await fixture.login('preauth-controller-page');
	await fixture.refresh(cookie);
	browser = await launchChrome();
	const [name, value] = cookie.split('=');
	await browser.tab.send('Network.setCookie', { name, value, url: fixture.url });
}, 30_000);

afterAll(async () => {
	await browser?.close();
	await fixture?.cleanup();
	if (config) rmSync(config, { recursive: true, force: true });
});

/** The controller's page, with the tab open. */
async function openTab(): Promise<Tab> {
	const tab = browser!.tab;
	await tab.navigate(`${fixture.url}/?controller=${sessionId}`);
	// A click before the page is ready does nothing, so it clicks until the tab is open.
	await tab.until(`(() => { const open = document.querySelector('.detail [data-tab="preauth"]'); return open?.getAttribute('aria-selected') === 'true' || void open?.click(); })()`, 'the tab');
	return tab;
}

test.skipIf(!CHROME)('without a branch table the old branch settings are only to look at, with their results and sources', async () => {
	writeFileSync(globalFile, GLOBAL);
	const text = '# project notes\n[actions.push]\nallow = true\nbranches = ["dev", "release"]\n\n[actions.deploy-test]\nallow = false\ntarget = "stage"\n';
	writeFileSync(projectFile, text);
	const tab = await openTab();
	await tab.until(`(${RESULT('push')}) === '不問直接做 來自專案'`, 'the project value');
	expect(await tab.eval(SUB_RESULT('push', '分支'))).toBe('dev、release 來自專案');
	expect(await tab.eval(RESULT('deploy-test'))).toBe('會問你 來自專案');
	expect(await tab.eval(SUB_RESULT('deploy-test', '測試環境'))).toBe('stage 來自專案');
	expect(await tab.eval(RESULT('merge'))).toBe('會問你 沒有設定');
	expect(await tab.eval(`['merge', 'push', 'deploy-test', 'deploy-preview', 'deploy-prod'].map((name) => ${SECTION}.querySelector('tr[data-action="' + name + '"]').querySelectorAll('button:not(.to-global)').length)`)).toEqual([0, 0, 0, 0, 0]);
	expect(await tab.eval(`[...${SECTION}.querySelectorAll('input')].map((box) => box.getAttribute('aria-label'))`)).toEqual(['單次花費上限（美元）', '每月花費上限（美元）']);
	expect(await tab.eval(`${SECTION}.querySelector('[data-legacy]').innerText`)).toContain('尚未改用分支部署表');
	expect(await tab.eval(`${SECTION}.innerText`)).toContain('不符合時還是會問你');
	expect(await tab.eval(`${SECTION}.innerText`)).toContain('全域的一條');
	await both(tab, 'preauth-legacy', '[data-legacy]');

	// The settings that are not about a branch are still saved, and leave the old ones as they are.
	await tab.eval(`${allow('install-host', 'allow')}.click()`);
	await tab.until(`(${RESULT('install-host')}) === '不問直接做 來自專案'`, 'the saved choice');
	expect(readFileSync(projectFile, 'utf8')).toStartWith(`${text}\n[actions.install-host]\nallow = true\n`);
}, 60_000);

const branch = (name: string) => `${SECTION}.querySelector('tbody[data-branch="${name}"]')`;
const LABELS: Record<string, string> = { auto_merge: '自動合併', auto_push: '自動推送', auto_deploy: '自動部署' };
/** One of the two buttons of a branch's switch. */
const pick = (name: string, key: string, value: 'allow' | 'ask') => `${branch(name)}.querySelector('[aria-label="${name} ${LABELS[key]}"] button.${value}')`;
const on = (name: string, key: string) => `(${pick(name, key, 'allow')}?.getAttribute('aria-pressed') === 'true')`;
const sending = `!!${SECTION}.querySelector('[aria-busy="true"]')`;
const lockText = (name: string) => `${branch(name)}.querySelector('.lock').innerText.replace(/\\s+/g, ' ')`;
const press = async (tab: Tab, scope: string, label: string) => {
	await tab.until(`!!${button(scope, label)} && !${button(scope, label)}.disabled`, label);
	await tab.eval(`${button(scope, label)}.click()`);
};
/** The same place at both widths: a picture, and nothing cut off, too small to read or to press. */
async function both(tab: Tab, name: string, box: string, more: Record<string, object> = {}) {
	const desktop = { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false };
	for (const [size, metrics] of Object.entries({ phone: { width: 390, height: 844, deviceScaleFactor: 2, mobile: true }, ...more, desktop })) {
		await tab.send('Emulation.setDeviceMetricsOverride', metrics);
		await shot(tab, `${name}-${size}`, { box });
		const found: unknown = await tab.eval(`(() => {
			const section = ${SECTION}, edge = section.getBoundingClientRect().right + 1;
			const all = [...section.querySelectorAll('*')].filter((e) => e.offsetParent), said = (e) => e.innerText || e.getAttribute('aria-label') || e.className;
			return {
				at: ${JSON.stringify(`${name} ${size}`)},
				wide: all.filter((e) => e.getBoundingClientRect().right > edge).map(said),
				low: all.filter((e) => e.matches('button, input, summary') && e.getBoundingClientRect().height < 43.5).map(said),
				tiny: all.filter((e) => [...e.childNodes].some((n) => n.nodeType === 3 && n.data.trim()) && parseFloat(getComputedStyle(e).fontSize) < 16).map(said)
			};
		})()`);
		expect(found).toEqual({ at: `${name} ${size}`, wide: [], low: [], tiny: [] });
	}
}
const lockFile = () => join(projectFile, '../site-locks.json');
const setLocks = (sites: unknown) => writeFileSync(lockFile(), typeof sites === 'string' ? sites : JSON.stringify(sites));

test.skipIf(!CHROME)('a branch table: two parts, a switch saves at one press, and a standing yes over one that is off is shown and closed alone (#1154)', async () => {
	writeFileSync(globalFile, GLOBAL);
	writeFileSync(projectFile, BRANCH_TABLE);
	setLocks({ shared: siteLock('shared') });
	const tab = await openTab();
	await tab.until(`!!${branch('dev')}`, 'the table');
	expect(await tab.eval(`[...${SECTION}.querySelectorAll('h3')].map((h) => h.innerText)`)).toEqual(['分支部署與自動化表', '其他預先授權']);
	expect(await tab.eval(`${SECTION}.innerText`)).not.toMatch(/測試環境|部署測試版/);
	expect(await tab.eval(`[...${SECTION}.querySelectorAll('tr[data-action]')].map((tr) => tr.dataset.action)`)).toEqual(['install-host', 'appearance']);
	expect(await tab.eval(`${branch('dev')}.querySelector('a').href`)).toBe('https://lat-preview.example.net/');
	expect(await tab.eval(`${branch('release/1.0')}.innerText`)).toMatch(/lat\.example\.net[^]*正式站[^]*整套測試/);
	expect(await tab.eval(`${branch('main')}.innerText`)).toMatch(/無部署站點（里程碑）[^]*一律要問[^]*—/);
	expect(await tab.eval(`[...${branch('main')}.querySelectorAll('button')].map((b) => b.innerText.replace(/\\s+/g, ''))`)).toEqual(['✓自動', '?要問']);
	expect(await tab.eval(lockText('dev'))).toBe('驗收中 preview abcdef0 結束驗收／解鎖');
	// Wide enough, the branches are rows of one table.
	await both(tab, 'preauth-branches', 'tbody[data-branch="dev"]', { wide: { width: 1920, height: 1080, deviceScaleFactor: 1, mobile: false } });
	await both(tab, 'preauth-other', '.rest');
	await tab.eval(`document.documentElement.dataset.theme = 'dark'`);
	await both(tab, 'preauth-branches-dark', 'tbody[data-branch="dev"]');
	await tab.eval(`document.documentElement.dataset.theme = 'light'`);

	// Off, yet let through: said beside the switch, with where the yes came from.
	const standing = `${branch('dev')}.querySelector('[data-always="dev/push"]')`;
	expect(await tab.eval(on('dev', 'auto_push'))).toBe(false);
	expect(await tab.eval(`${standing}.innerText`)).toContain('自動同意生效中（來自 D12）');
	await tab.eval(`${standing}.querySelector('button').click()`);
	await tab.until(`!${standing}`, 'the yes closed', 2_000);
	expect(await tab.eval(on('dev', 'auto_push'))).toBe(false);
	await tab.eval(`${pick('dev', 'auto_push', 'allow')}.click()`);
	await tab.until(`${on('dev', 'auto_push')} && !${sending} && ${SAVED}`, 'the switch saved', 2_000);
	// Two at once: neither refuses the other.
	await tab.eval(`${pick('preview', 'auto_deploy', 'allow')}.click(); ${pick('release/1.0', 'auto_merge', 'allow')}.click()`);
	await tab.until(`${on('preview', 'auto_deploy')} && ${on('release/1.0', 'auto_merge')} && !${sending}`, 'both saved');
	const text = readFileSync(projectFile, 'utf8');
	expect(text).toContain('auto_merge = true  # fast lane\nauto_push = true\n');
	expect(text).toMatch(/source = "D12", at = "[^"]+", closed_at = /);
	expect(await tab.eval(alertText)).toBe('');

	// The mode of this controller, with the way to where it is set.
	expect(await tab.eval(`${SECTION}.querySelector('[aria-label="無人模式"]').innerText`)).toContain('人工確認');
	await press(tab, SECTION, '無人模式設定');
	await tab.until(`(() => { const r = document.querySelector('dialog[open] section[aria-label="新主控一開始的模式"]')?.getBoundingClientRect(); return r && r.height > 0 && r.top >= 0 && r.top < innerHeight; })()`, 'the unattended settings');
	await tab.eval(button(`document.querySelector('dialog[aria-labelledby="settings-title"]')`, '關閉') + '.click()');
}, 90_000);

test.skipIf(!CHROME)('a switch that is refused, or gets no answer, goes back and offers to read again (#1154)', async () => {
	writeFileSync(globalFile, GLOBAL);
	writeFileSync(projectFile, BRANCH_TABLE);
	setLocks({});
	const tab = await openTab();
	await tab.until(on('dev', 'auto_merge'), 'the table');
	writeFileSync(projectFile, `${BRANCH_TABLE}# changed elsewhere\n`);
	await tab.eval(`${pick('dev', 'auto_merge', 'ask')}.click()`);
	expect(await tab.eval(`${pick('dev', 'auto_merge', 'ask')}.disabled && !${on('dev', 'auto_merge')}`)).toBe(true);
	await tab.until(`${on('dev', 'auto_merge')} && (${alertText}).includes('設定檔已被改過')`, 'put back', 2_000);
	await both(tab, 'preauth-switch-409', '[role="alert"]');
	await press(tab, SECTION, '重新載入');
	await tab.until(`(${alertText}) === ''`, 'read again');
	// Now not allowed any more: the site was taken out by hand, and the page read before that.
	await answerWith(tab, 422, { status: 'invalid', reason: '沒有寫入：dev 沒有部署站點，不能自動部署' });
	await tab.eval(`${pick('preview', 'auto_deploy', 'allow')}.click()`);
	await tab.until(`(${alertText}).includes('不能自動部署') && !(${on('preview', 'auto_deploy')})`, 'the 422 put back', 2_000);
	await press(tab, SECTION, '重新載入');
	await tab.until(`(${alertText}) === ''`, 'read again');
	// No answer within ten seconds.
	await neverAnswer(tab);
	await tab.eval(`${pick('dev', 'auto_merge', 'ask')}.click()`);
	await tab.until(`(${alertText}).includes('未能確認是否已寫入')`, 'the time limit', 12_000);
	expect(await tab.eval(on('dev', 'auto_merge'))).toBe(true);
	await press(tab, SECTION, '重新載入');
	await tab.until(`(${alertText}) === '' && !${sending}`, 'read again');
	expect(readFileSync(projectFile, 'utf8')).toBe(`${BRANCH_TABLE}# changed elsewhere\n`);
}, 90_000);

test.skipIf(!CHROME)('要問 pressed on a switch that is off already ends the standing yes there, and only there (#1154)', async () => {
	writeFileSync(globalFile, GLOBAL);
	writeFileSync(projectFile, BRANCH_TABLE.replace('always = [', 'always = [{action = "merge", kinds = ["no-ticket"], source = "D13", at = "2026-12-24T00:00:00+00:00"}, '));
	setLocks({});
	const tab = await openTab();
	const open = `[...${SECTION}.querySelectorAll('[data-always]')].map((e) => e.dataset.always).join()`;
	await tab.until(`${open} === 'dev/merge,dev/push'`, 'both yeses');
	expect(await tab.eval(on('dev', 'auto_push'))).toBe(false);
	await tab.pointerClick(`tbody[data-branch="dev"] [aria-label="dev 自動推送"] button.ask`);
	await tab.until(`${open} === 'dev/merge' && !${sending}`, 'the yes ended', 2_000);
	expect(await tab.eval(on('dev', 'auto_push'))).toBe(false);
	const text = readFileSync(projectFile, 'utf8');
	expect(text).toContain('auto_push = false');
	expect(text).toMatch(/source = "D13", at = "[^"]+"\}/);
	expect(text).toMatch(/source = "D12", at = "[^"]+", closed_at = /);
	// With nothing left to end, pressing it again writes nothing.
	await tab.eval(`${pick('dev', 'auto_push', 'ask')}.click()`);
	expect(await tab.eval(sending)).toBe(false);
	expect(readFileSync(projectFile, 'utf8')).toBe(text);
}, 60_000);

test.skipIf(!CHROME)('several standing yeses to one action are all shown, and end together by 關閉 or 要問 (#1154)', async () => {
	const yes = (action: string, source: string) => `{action = "${action}", kinds = ["allow-false"], source = "${source}", at = "2026-12-25T00:00:00+00:00"}, `;
	const several = BRANCH_TABLE.replace('always = [', `always = [${yes('merge', 'D13')}${yes('push', 'D14')}`);
	writeFileSync(globalFile, GLOBAL);
	setLocks({});
	const push = `${branch('dev')}.querySelector('[data-always="dev/push"]')`;
	const merge = `${branch('dev')}.querySelector('[data-always="dev/merge"]')`;
	for (const way of [`${push}.querySelector('button')`, pick('dev', 'auto_push', 'ask')]) {
		writeFileSync(projectFile, several);
		const tab = await openTab();
		await tab.until(`!!${push}`, 'the yeses');
		expect(await tab.eval(`[...${push}.querySelectorAll('summary')].map((e) => e.innerText)`)).toEqual(['自動同意生效中（來自 D14）', '自動同意生效中（來自 D12）']);
		// One button, as it ends them all.
		expect(await tab.eval(`[...${push}.querySelectorAll('button')].map((b) => b.innerText)`)).toEqual(['全部關閉']);
		await both(tab, 'preauth-several-yeses', '[data-always="dev/push"]');
		await tab.eval(`${way}.click()`);
		await tab.until(`!${push} && !${sending}`, 'both ended', 2_000);
		expect(await tab.eval(`${merge}.innerText`)).toContain('來自 D13');
		const text = readFileSync(projectFile, 'utf8');
		for (const source of ['D12', 'D14']) expect(text).toMatch(new RegExp(`source = "${source}", at = "[^"]+", closed_at = `));
		expect(text).toMatch(/source = "D13", at = "[^"]+"\}/);
	}
	// The same in a project without a branch table.
	writeFileSync(projectFile, `[actions.merge]\nalways = [${['D12', 'D14'].map((source) => `{branch = "main", kinds = ["unset"], source = "${source}", at = "2026-12-24T00:00:00+00:00"}`).join(', ')}]\n`);
	const tab = await openTab();
	await tab.until(`${SECTION}.querySelectorAll('tr.always').length === 2`, 'both old yeses');
}, 60_000);

test.skipIf(!CHROME)('two switches pressed while the connection hangs both go back within ten seconds, and the waiting one is never sent (#1154)', async () => {
	writeFileSync(globalFile, GLOBAL);
	writeFileSync(projectFile, BRANCH_TABLE);
	setLocks({});
	const tab = await openTab();
	await tab.until(on('dev', 'auto_merge'), 'the table');
	// Only the first hangs: were the second sent late, it would reach the file.
	await neverAnswer(tab);
	const pressed = performance.now();
	await tab.eval(`${pick('dev', 'auto_merge', 'ask')}.click(); ${pick('preview', 'auto_deploy', 'allow')}.click()`);
	expect(await tab.eval(`!${on('dev', 'auto_merge')} && ${on('preview', 'auto_deploy')}`)).toBe(true);
	await tab.until(`!${sending} && ${on('dev', 'auto_merge')} && !${on('preview', 'auto_deploy')}`, 'both put back', 11_500);
	expect(performance.now() - pressed).toBeLessThan(11_500);
	expect(await tab.eval(alertText)).toContain('未能確認是否已寫入');
	await Bun.sleep(1_500);
	expect(readFileSync(projectFile, 'utf8')).toBe(BRANCH_TABLE);
}, 60_000);

test.skipIf(!CHROME)('after an earlier file is put back, reading it again lets the next press through; a write that cannot be read back is not called unwritten (#1154)', async () => {
	writeFileSync(globalFile, GLOBAL);
	writeFileSync(projectFile, BRANCH_TABLE);
	setLocks({});
	const tab = await openTab();
	await tab.until(on('dev', 'auto_merge'), 'the table');
	await tab.eval(`${pick('dev', 'auto_merge', 'ask')}.click()`);
	await tab.until(`!${on('dev', 'auto_merge')} && !${sending}`, 'saved');
	writeFileSync(projectFile, BRANCH_TABLE);
	await tab.eval(`${pick('preview', 'auto_deploy', 'allow')}.click()`);
	await tab.until(`(${alertText}).includes('設定檔已被改過') && !${sending}`, 'the refusal');
	await press(tab, SECTION, '重新載入');
	await tab.until(`(${alertText}) === '' && ${on('dev', 'auto_merge')}`, 'the earlier file');
	await tab.eval(`${pick('dev', 'auto_push', 'ask')}.click()`);
	await tab.until(`!${SECTION}.querySelector('[data-always]') && !${sending}`, 'the yes ended');
	expect(await tab.eval(alertText)).toBe('');
	expect(readFileSync(projectFile, 'utf8')).toMatch(/source = "D12", at = "[^"]+", closed_at = /);

	chmodSync(globalFile, 0);
	try {
		await tab.eval(`${pick('preview', 'auto_deploy', 'allow')}.click()`);
		await tab.until(`(${alertText}).includes('已寫入，但無法讀回設定') && !${sending}`, 'what happened');
		expect(await tab.eval(alertText)).not.toContain('沒有寫入');
	} finally {
		chmodSync(globalFile, 0o600);
	}
	await press(tab, SECTION, '重新載入');
	await tab.until(`(${alertText}) === '' && ${on('preview', 'auto_deploy')}`, 'what was written');
}, 60_000);

test.skipIf(!CHROME)('a lock ended on an old page does not let an edit there undo a change made elsewhere (#1154)', async () => {
	writeFileSync(globalFile, GLOBAL);
	writeFileSync(projectFile, BRANCH_TABLE);
	setLocks({ shared: siteLock('shared') });
	const tab = await openTab();
	await press(tab, branch('dev'), '結束驗收／解鎖');
	const elsewhere = BRANCH_TABLE.replace('[actions.install-host]\nallow = true', '[actions.install-host]\nallow = false');
	expect(elsewhere).not.toBe(BRANCH_TABLE);
	writeFileSync(projectFile, elsewhere);
	await tab.eval(`(() => { const real = window.fetch; window.fetch = async (path, init) => { if (init?.method !== 'PUT') return real(path, init); window.fetch = real; const answer = await real(path, init); await new Promise((go) => (window.letGo = go)); return answer; }; })()`);
	await press(tab, branch('dev'), '確認解鎖');
	await tab.until(`!!window.letGo`, 'the answer held back');
	// Both wait behind it: an edit of the form, and a switch.
	await tab.eval(`${allow('appearance', 'allow')}.click(); ${pick('dev', 'auto_merge', 'ask')}.click()`);
	await tab.eval(`window.letGo()`);
	await tab.until(`(${lockText('dev')}) === '已解鎖' && (${alertText}).includes('設定檔已被改過') && !${sending}`, 'unlocked, and the edits refused');
	expect(await tab.eval(`${allow('appearance', 'allow')}.getAttribute('aria-pressed')`)).toBe('false');
	expect(await tab.eval(on('dev', 'auto_merge'))).toBe(true);
	expect(readFileSync(projectFile, 'utf8')).toBe(elsewhere);
}, 60_000);

test.skipIf(!CHROME)('a lock answer that does not tell what was done says so, and one without the present locks offers to read them (#1154)', async () => {
	writeFileSync(globalFile, GLOBAL);
	writeFileSync(projectFile, BRANCH_TABLE);
	setLocks({ shared: siteLock('shared') });
	const tab = await openTab();
	const dev = branch('dev');
	for (const [status, body, said] of [
		[502, '<html>Bad Gateway</html>', '未確認解鎖結果'],
		[504, '', '未確認解鎖結果'],
		[500, JSON.stringify({ status: 'error', reason: '輔助工具逾時' }), '未確認解鎖結果'],
		[422, JSON.stringify({ status: 'invalid', reason: '沒有變更：操作格式不對' }), '沒有變更：操作格式不對']
	] as const) {
		await press(tab, dev, '結束驗收／解鎖');
		await answerWith(tab, status, body);
		await press(tab, dev, '確認解鎖');
		await tab.until(`!!${dev}.querySelector('.outcome')`, String(status), 2_000);
		expect(await tab.eval(`${dev}.querySelector('.outcome').innerText.replace(/\\s+/g, ' ')`)).toBe(`${said} 重新讀取狀態`);
		expect(await tab.eval(lockText('dev'))).toStartWith('驗收中 preview abcdef0');
		if (status === 502) await both(tab, 'preauth-unlock-unknown', 'tbody[data-branch="dev"] .lock');
		await press(tab, dev, '重新讀取狀態');
		await tab.until(`!${dev}.querySelector('.outcome')`, 'read again');
	}
	// A switch that a gateway gave up on may have been written, too.
	await answerWith(tab, 502, '<html>Bad Gateway</html>');
	await tab.eval(`${pick('dev', 'auto_merge', 'ask')}.click()`);
	await tab.until(`(${alertText}).includes('未能確認是否已寫入') && ${on('dev', 'auto_merge')}`, 'the switch put back', 2_000);
}, 60_000);

/** The page's next save is answered with this, or never, in place of the board's answer. */
const answerWith = (tab: Tab, status: number, body: object | string) => tab.eval(`(() => { const real = window.fetch; window.fetch = (path, init) => { if (init?.method !== 'PUT') return real(path, init); window.fetch = real; return Promise.resolve(new Response(${JSON.stringify(typeof body === 'string' ? body : JSON.stringify(body))}, { status: ${status} })); }; })()`);
const neverAnswer = (tab: Tab) => tab.eval(`(() => { const real = window.fetch; window.fetch = (path, init) => { if (init?.method !== 'PUT') return real(path, init); window.fetch = real; return new Promise((_, no) => init.signal.addEventListener('abort', () => no(init.signal.reason))); }; })()`);

test.skipIf(!CHROME)('a site lock is ended in two presses; one renewed meanwhile stays and is shown (#1154)', async () => {
	writeFileSync(globalFile, GLOBAL);
	writeFileSync(projectFile, BRANCH_TABLE);
	setLocks({ shared: siteLock('shared') });
	const tab = await openTab();
	const dev = branch('dev');
	await press(tab, dev, '結束驗收／解鎖');
	expect(await tab.eval(lockText('dev'))).toContain('鎖定：preview abcdef0（鎖版本 1798700000001）');
	await both(tab, 'preauth-unlock-confirm', 'tbody[data-branch="dev"] .ask');
	await press(tab, dev, '取消');
	expect(JSON.parse(readFileSync(lockFile(), 'utf8')).shared.revision).toBe(1798700000001);
	await press(tab, dev, '結束驗收／解鎖');
	setLocks({ shared: siteLock('shared', { commit: '9'.repeat(40), revision: 1798700000002 }) });
	await press(tab, dev, '確認解鎖');
	await tab.until(`(${lockText('dev')}).includes('驗收鎖已更新為新版本，未解除') && (${lockText('preview')}).includes('9999999')`, 'the newer lock', 2_000);
	await both(tab, 'preauth-unlock-409', 'tbody[data-branch="dev"] .lock');
	expect(JSON.parse(readFileSync(lockFile(), 'utf8')).shared.revision).toBe(1798700000002);
	// No answer: the lock stays shown, with a way to read it again.
	await press(tab, dev, '結束驗收／解鎖');
	await neverAnswer(tab);
	await press(tab, dev, '確認解鎖');
	expect(await tab.eval(lockText('dev'))).toContain('解鎖中…');
	await tab.until(`(${lockText('dev')}).includes('未確認解鎖結果')`, 'the time limit', 12_000);
	await press(tab, dev, '重新讀取狀態');
	await tab.until(`!(${lockText('dev')}).includes('未確認')`, 'read again');
	await press(tab, dev, '結束驗收／解鎖');
	await press(tab, dev, '確認解鎖');
	await tab.until(`(${lockText('dev')}) === '已解鎖' && !${branch('preview')}.querySelector('.badge')`, 'unlocked', 2_000);
	expect(readFileSync(lockFile(), 'utf8')).toBe('{}\n');
}, 90_000);

test.skipIf(!CHROME)('a damaged lock is repaired alone, a damaged lock file is reset as a whole, each in two presses (#1154)', async () => {
	writeFileSync(globalFile, GLOBAL);
	writeFileSync(projectFile, BRANCH_TABLE);
	setLocks({ shared: 'damaged', other: siteLock('other') });
	const tab = await openTab();
	const preview = branch('preview');
	await press(tab, preview, '修復單站鎖');
	await both(tab, 'preauth-repair-confirm', 'tbody[data-branch="preview"] .ask');
	setLocks({ shared: 'damaged', other: siteLock('other', { revision: 1798700000009 }) });
	await press(tab, preview, '確認修復');
	await tab.until(`(${lockText('preview')}).includes('鎖檔已更新，未覆蓋')`, 'the refusal', 2_000);
	await press(tab, preview, '修復單站鎖');
	await press(tab, preview, '確認修復');
	await tab.until(`(${lockText('preview')}) === '已修復'`, 'repaired', 2_000);
	expect(Object.keys(JSON.parse(readFileSync(lockFile(), 'utf8')))).toEqual(['other']);

	setLocks('{broken');
	await openTab();
	const file = `${SECTION}.querySelector('[data-lock-file]')`;
	await press(tab, file, '備份並重設鎖檔');
	expect(await tab.eval(`${file}.innerText`)).toContain('受影響的共用站點：shared');
	expect(await tab.eval(lockText('dev'))).toBe('鎖檔已損毀');
	await both(tab, 'preauth-reset-confirm', '[data-lock-file]');
	setLocks('{broken again');
	await press(tab, file, '確認重設');
	await tab.until(`${file}.innerText.includes('鎖檔已更新，未覆蓋')`, 'the refusal', 2_000);
	expect(readFileSync(lockFile(), 'utf8')).toBe('{broken again');
	await press(tab, file, '備份並重設鎖檔');
	await press(tab, file, '確認重設');
	await tab.until(`${file}.innerText === '已重設鎖檔'`, 'reset', 2_000);
	expect(readFileSync(lockFile(), 'utf8')).toBe('{}\n');
}, 90_000);

test.skipIf(!CHROME)('the old standing yes of a project without a branch table is shown with its source and reasons, and has no button (#1071, #1154)', async () => {
	const entry = (branch: string, source: string) => `{branch = "${branch}", kinds = ["unset", "missing-record"], source = "${source}", at = "2026-12-24T00:00:00+00:00"}`;
	writeFileSync(globalFile, '');
	writeFileSync(projectFile, `[actions.merge]\nalways = [${entry('main', 'D12')}, ${entry('release/1.0', 'D13')}]\n`);
	const tab = await openTab();
	const ALWAYS = `[...${SECTION}.querySelectorAll('tr.always')]`;
	await tab.until(`${ALWAYS}.length === 2`, 'both entries');
	const shown = await tab.eval(`${ALWAYS}.map((tr) => tr.innerText.replace(/\\s+/g, ' ')).join(' | ')`);
	for (const words of ['main 來自 D12', 'release/1.0 來自 D13', '不問直接做', '自動放過：沒有預先授權設定、審查或驗收紀錄不齊']) expect(shown).toContain(words);
	expect(await tab.eval(`${ALWAYS}.flatMap((tr) => [...tr.querySelectorAll('button')]).length`)).toBe(0);
	expect(await tab.eval(`[...${SECTION}.querySelectorAll('button')].some((b) => b.innerText.includes('關閉'))`)).toBe(false);
	await both(tab, 'preauth-legacy-standing', 'tr.always');
}, 60_000);

test.skipIf(!CHROME)('外觀修改 offers 沿用全域 on the project layer and saves each choice to [actions.appearance]', async () => {
	writeFileSync(globalFile, `${GLOBAL}\n[actions.appearance]\nallow = true\n`);
	writeFileSync(projectFile, '# project notes\n');
	const tab = await openTab();
	await tab.until(`(${RESULT('appearance')}) === '不問直接做 來自全域'`, 'the global value');
	expect(await tab.eval(`${allow('appearance', 'inherit')}.getAttribute('aria-pressed')`)).toBe('true');
	await tab.eval(`${allow('appearance', 'ask')}.click()`);
	await tab.until(`(${RESULT('appearance')}) === '會問你 來自專案'`, 'the project value');
	expect(readFileSync(projectFile, 'utf8')).toMatch(/\[actions\.appearance\]\nallow = false\n/);
	await tab.eval(`${allow('appearance', 'inherit')}.click()`);
	await tab.until(`(${RESULT('appearance')}) === '不問直接做 來自全域'`, 'back to the global value');
	expect(readFileSync(projectFile, 'utf8')).not.toContain('allow = false');
	expect(await tab.eval(alertText)).toBe('');
}, 60_000);

test.skipIf(!CHROME)('a chosen button is filled in the colour of its meaning, readable in both themes', async () => {
	writeFileSync(globalFile, GLOBAL);
	writeFileSync(projectFile, '[actions.install-host]\nallow = true\n\n[actions.appearance]\nallow = false\n');
	const tab = await openTab();
	await tab.until(`(${RESULT('appearance')}).includes('會問你')`, 'the page');
	const channel = (value: number) => ((value /= 255) <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
	const light = (color: string) => {
		const [r, g, b] = color.match(/[\d.]+/g)!.map(Number);
		return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
	};
	const contrast = (a: string, b: string) => (Math.max(light(a), light(b)) + 0.05) / (Math.min(light(a), light(b)) + 0.05);
	const look = (selector: string) => tab.eval<{ background: string; color: string; weight: string }>(`(() => { const s = getComputedStyle(${selector}); return { background: s.backgroundColor, color: s.color, weight: s.fontWeight }; })()`);
	for (const theme of ['dark', 'light']) {
		await tab.eval(`document.documentElement.dataset.theme = ${JSON.stringify(theme)}`);
		const chosen = [await look(allow('install-host', 'allow')), await look(allow('appearance', 'ask'))];
		expect(new Set(chosen.map((style) => style.background)).size).toBe(2);
		for (const style of chosen) {
			expect(contrast(style.background, style.color)).toBeGreaterThanOrEqual(7);
			expect(Number(style.weight)).toBeGreaterThanOrEqual(600);
		}
	}
	await tab.eval(`document.documentElement.dataset.theme = 'dark'`);
	expect(await tab.eval(`${allow('install-host', 'allow')}.innerText.replace(/\\s+/g, '')`)).toBe('✓允許');
	expect(await tab.eval(`${allow('install-host', 'inherit')}.innerText.replace(/\\s+/g, '')`)).toBe('↑沿用全域');
}, 60_000);

test.skipIf(!CHROME)('a value from the global file opens the dialog at its action, marked for a moment; project values are no links', async () => {
	writeFileSync(globalFile, GLOBAL);
	writeFileSync(projectFile, '[actions.push]\nallow = true\nbranches = ["dev"]\n');
	const tab = await openTab();
	await tab.until(`(${RESULT('deploy-test')}) === '會問你 缺測試環境'`, 'the page');
	expect(await tab.eval(`!!${row('push')}.querySelector('.to-global')`)).toBe(false);
	await tab.eval(`${row('deploy-test')}.querySelector('.to-global').click()`);
	await tab.until(`!!${DIALOG}?.querySelector('[data-anchor="deploy-test"].highlight')`, 'the marked action');
	expect(await tab.eval(`document.querySelector('dialog[open] [role="tab"][aria-selected="true"]').textContent.trim()`)).toBe('自動化');
	const inView = await tab.eval(`(() => { const r = ${DIALOG}.querySelector('[data-anchor="deploy-test"]').getBoundingClientRect(); return r.top >= 0 && r.bottom <= innerHeight; })()`);
	expect(inView).toBe(true);
	await tab.until(`!${DIALOG}.querySelector('.highlight')`, 'the mark gone');
	await tab.eval(button(`document.querySelector('dialog[aria-labelledby="settings-title"]')`, '關閉') + '.click()');
	await tab.eval(`${SECTION}.querySelector('.advisor .to-global').click()`);
	await tab.until(`!!${DIALOG}?.querySelector('[data-anchor="advisor"].highlight')`, 'the marked advisor lists');
	await tab.eval(button(`document.querySelector('dialog[aria-labelledby="settings-title"]')`, '關閉') + '.click()');
}, 60_000);

test.skipIf(!CHROME)('a project [advisor] is marked as not in effect, and the global scope is what shows', async () => {
	writeFileSync(globalFile, GLOBAL);
	writeFileSync(projectFile, '[advisor]\nmay_settle = ["專案的一條"]\n');
	const tab = await openTab();
	await tab.until(`${SECTION}.innerText.includes('[advisor] 不生效')`, 'the mark');
	expect(await tab.eval(`${SECTION}.querySelector('.advisor').innerText`)).toContain('全域的一條');
	expect(await tab.eval(`${SECTION}.querySelector('.advisor').innerText`)).not.toContain('專案的一條');

	// An error elsewhere makes every result ask, and leaves this mark and the project's controls.
	writeFileSync(globalFile, `${GLOBAL}surprise = 1\n`);
	await openTab();
	await tab.until(`(${alertText}).includes('surprise')`, 'the error');
	expect(await tab.eval(`${SECTION}.innerText`)).toContain('[advisor] 不生效');
	expect(await tab.eval(RESULT('merge'))).toBe('會問你 設定檔有錯');
	expect(await tab.eval(`!!${allow('install-host', 'allow')}`)).toBe(true);
}, 60_000);

test.skipIf(!CHROME)('a broken project file shows its error and offers no controls', async () => {
	writeFileSync(globalFile, GLOBAL);
	const broken = '[actions.push]\nallow = true\nsurprise = 1\n';
	writeFileSync(projectFile, broken);
	const tab = await openTab();
	await tab.until(`(${alertText}).includes('surprise')`, 'the error');
	expect(await tab.eval(alertText)).toContain('所有查詢都會要問');
	expect(await tab.eval(`!!${SECTION}.querySelector('table')`)).toBe(false);
	expect(readFileSync(projectFile, 'utf8')).toBe(broken);
}, 60_000);

test.skipIf(!CHROME)('a window only half set across the layers shows on the page and in the settings dialog; both files stay editable', async () => {
	writeFileSync(globalFile, '[actions.push]\nhours = "09:00-18:00"\n');
	writeFileSync(projectFile, '[actions.push]\nallow = true\n');
	const tab = await openTab();
	await tab.until(`(${alertText}).includes('timezone')`, 'the error');
	expect(await tab.eval(alertText)).toContain('所有查詢都會要問');
	expect(await tab.eval(`!!${allow('install-host', 'ask')}`)).toBe(true);

	await tab.until(OPEN_DIALOG, 'the settings dialog');
	await tab.until(`(${DIALOG}.querySelector('[role="alert"]')?.innerText ?? '').includes('timezone')`, 'the error in the dialog');
	expect(await tab.eval(`${DIALOG}.querySelector('[role="alert"]').innerText`)).toContain('專案沒補上另一個時，所有查詢都會要問');
	expect(await tab.eval(`!!${DIALOG}.querySelector('[role="group"][aria-label="推送"]')`)).toBe(true);
	await tab.eval(button(`document.querySelector('dialog[aria-labelledby="settings-title"]')`, '關閉') + '.click()');
}, 60_000);

test.skipIf(!CHROME)('a change in the dialog updates what the open tab shows', async () => {
	writeFileSync(globalFile, GLOBAL);
	writeFileSync(projectFile, '');
	const tab = await openTab();
	await tab.until(`(${RESULT('merge')}) === '會問你 沒有設定'`, 'the merged result');
	await tab.until(OPEN_DIALOG, 'the settings dialog');
	const merge = `${DIALOG}.querySelector('[role="group"][aria-label="合併"]')`;
	await tab.until(`!!${merge}`, 'the dialog form');
	await tab.eval(`${merge}.querySelector('button.allow').click()`);
	await tab.until(`(${RESULT('merge')}) === '會問你 缺分支清單'`, 'the tab brought up to date');
	await tab.eval(button(`document.querySelector('dialog[aria-labelledby="settings-title"]')`, '關閉') + '.click()');
}, 60_000);

test.skipIf(!CHROME)('another controller of the project shows the same file; one of another project its own', async () => {
	writeFileSync(globalFile, GLOBAL);
	writeFileSync(projectFile, '[actions.push]\nallow = true\nbranches = ["dev"]\n');
	const tab = await openTab();
	await tab.until(`(${RESULT('push')}) === '不問直接做 來自專案'`, 'the first controller');
	const card = (name: string) => `[...document.querySelectorAll('button')].find((b) => b.innerText.includes(${JSON.stringify(name)}))`;
	await tab.eval(`${card('gamma')}.click()`);
	await tab.until(`location.search.includes(${JSON.stringify(otherProject)})`, 'the other project\'s page');
	await tab.until(`(${RESULT('push')}) === '會問你 來自專案'`, 'its own file');
	await tab.eval(`${card('beta')}.click()`);
	await tab.until(`location.search.includes(${JSON.stringify(sameProject)})`, 'the worktree controller\'s page');
	await tab.until(`(${RESULT('push')}) === '不問直接做 來自專案'`, 'the same file');
}, 60_000);
