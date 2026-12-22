// Answers through the real lat_panel.py while their controller is closed for its event task (#783,
// P1419): the real tool records an answer at once, so its card is 已回答. It says the controller
// reads it once it is back, also after a reload and at a phone's width, until it is back; an answer
// its controller was told of before it closed never does, although the file has another one
// undelivered. Nor does the tool's update of Herdr's sidebar, skipped or failed, change an answer or
// type anything. The tool runs only through a wrapper that first checks, at every run, that its home,
// plugin folders and every path it is given are the test's own and that `hcom` and `herdr` on its
// PATH are the fakes below. Frames go to LAT_BOARD_SHOTS when it is set, in both themes.
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test } from 'bun:test';
import { CHROME, launchChrome, shot, TEST_MS, type Browser, type Tab } from '../browser.ts';
import { closedForTask } from '../event-away-fixture.ts';
import { call, cleanupEventBoard, inState, injected, setup, type Board } from '../event-task-fixture.ts';
import { jsonLines, NODE, runCli, sleep, uvPython } from '../harness.ts';

const PANEL = join(import.meta.dirname, '../../../skills/local/lat/herdr-panel/lat_panel.py');

let browser: Browser | undefined;
let tab: Tab;
let bin = '';
afterEach(async () => {
	expect(tab?.errors ?? []).toEqual([]);
	await browser?.close();
	browser = undefined;
	await cleanupEventBoard();
	if (bin) rmSync(bin, { recursive: true, force: true });
	bin = '';
});

/** The fakes on the real tool's PATH and the wrapper that runs it, in a folder of their own. The fake
 *  hcom tells the controller, unless `closed` is in the folder: then it knows no such name. The fake
 *  herdr refuses to update the sidebar while `herdr-fails` is in it. */
function tools(): { path: string; wrapper: string } {
	bin = mkdtempSync(join(tmpdir(), 'lat-board-real-answer-'));
	const executable = (name: string, text: string) => {
		writeFileSync(join(bin, name), text);
		chmodSync(join(bin, name), 0o755);
	};
	writeFileSync(
		join(bin, 'fake.mjs'),
		`import { appendFileSync, existsSync } from 'node:fs';
const [name, ...args] = process.argv.slice(2);
const listed = existsSync(${JSON.stringify(join(bin, 'closed'))}) ? [] : [{ name: 'grp-ctrl', tool: 'claude', session_id: 'session-ctrl', status: 'listening' }];
appendFileSync(${JSON.stringify(join(bin, 'calls.jsonl'))}, JSON.stringify([name, ...args]) + '\\n');
if (name === 'herdr' && args[1] === 'report-metadata' && existsSync(${JSON.stringify(join(bin, 'herdr-fails'))})) { console.error('pane_not_found'); process.exit(1); }
else if (name === 'herdr') console.log(JSON.stringify(args[0] === 'plugin' ? { plugins: [{ plugin_id: 'lat.panel', enabled: true }] } : {}));
else if (args.join(' ') === 'list --json') console.log(JSON.stringify(listed));
else if (args[0] !== 'send' || !listed.some(({ name }) => args[1] === '@' + name)) { console.error('No active agent for ' + args[1]); process.exit(1); }
else console.log(JSON.stringify({ delivered_to: [args[1].slice(1)] }));
`
	);
	for (const name of ['hcom', 'herdr']) executable(name, `#!/bin/sh\nexec '${NODE}' '${bin}/fake.mjs' ${name} "$@"\n`);
	executable(
		'lat-panel',
		`#!/bin/sh
refuse() { echo "unsafe run of the real tool: $1" >&2; echo "$1" >> '${bin}/refused.log'; exit 97; }
base="\${HOME%/home}"
case "$base" in '${tmpdir()}'/lat-board-test-*) ;; *) refuse "HOME $HOME" ;; esac
[ "$HERDR_PLUGIN_CONFIG_DIR" = "$base/herdr-config" ] || refuse "config $HERDR_PLUGIN_CONFIG_DIR"
[ "$HERDR_PLUGIN_STATE_DIR" = "$base/herdr-state" ] || refuse "state $HERDR_PLUGIN_STATE_DIR"
[ -z "$XDG_CONFIG_HOME$XDG_STATE_HOME$HCOM_DIR" ] || refuse "XDG or HCOM folders are set"
[ "$(command -v hcom)" = '${bin}/hcom' ] || refuse "hcom $(command -v hcom)"
[ "$(command -v herdr)" = '${bin}/herdr' ] || refuse "herdr $(command -v herdr)"
for arg in "$@"; do
	value="\${arg#--*=}"
	case "$value" in *..*) refuse "path $value" ;; "$base"/*) ;; /*) refuse "path $value" ;; esac
done
echo ok >> '${bin}/checked.log'
exec '${uvPython()}' '${PANEL}' "$@"
`
	);
	return { path: `${bin}:${process.env.PATH}`, wrapper: join(bin, 'lat-panel') };
}

const logOf = (dir: string, name: string) => (existsSync(join(dir, name)) ? (jsonLines(join(dir, name)) as string[][]) : []);

const OLD = 'REAL-OLD';
const NEW = 'REAL-NEW';
const keyOf = (id: string) => `q:session-ctrl:${id}`;
const cardText = (id: string) => `(document.querySelector('.content[data-content="${keyOf(id)}"]')?.innerText ?? '')`;
const LINE = '它回來後才會讀到';

async function open(s: Board, id: string, width = 1280) {
	await tab.send('Emulation.setDeviceMetricsOverride', { width, height: 900, deviceScaleFactor: 1, mobile: width < 761 });
	await tab.send('Page.navigate', { url: `${s.board.url}/?item=${encodeURIComponent(keyOf(id))}` });
	await tab.boardStarted();
}
async function frames(name: string) {
	await tab.eval(`document.querySelector('.content[data-content="${keyOf(NEW)}"] .state').scrollIntoView({ block: 'center' })`);
	for (const scheme of ['light', 'dark']) {
		await tab.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: scheme }] });
		await shot(tab, `${name}-${scheme}`);
	}
	await tab.send('Emulation.setEmulatedMedia', { features: [] });
}

/** The controller bound through the real tool to its pane, with both questions waiting. */
async function twoQuestions(s: Board, wrapper: string): Promise<{ questions: string; decisions: string }> {
	// Outside Herdr, so that only the answer can update the sidebar.
	const { HERDR_WORKSPACE_ID: _, ...env } = s.board.serverEnv();
	const tool = async (...args: string[]) => {
		const run = await runCli(wrapper, args, { env, timeoutMs: 20_000 });
		expect({ args, code: run.code, stderr: run.code ? run.stderr : '' }).toEqual({ args, code: 0, stderr: '' });
		return run.stdout;
	};
	const questions = join(s.ctrl.folder, '.lat/questions/grp-ctrl.md');
	const decisions = join(s.ctrl.folder, '.lat/decisions');
	for (const folder of [decisions, join(s.ctrl.folder, '.lat/questions')]) mkdirSync(folder, { recursive: true });
	await tool('bind', '--hcom-name', 'grp-ctrl', '--client', 'claude', '--session-id', 'session-ctrl', '--workspace', s.ctrl.folder, '--herdr-workspace', 'wW', '--herdr-tab', 'wW:t-ctrl', '--herdr-pane', 'wW:p-ctrl');
	const sections: string[] = [];
	for (const id of [OLD, NEW]) {
		const title = `先處理哪一項（${id}）？`;
		sections.push(`## ${title}\n${id} · r1 · 待答\n\n請選一項。\n\nA. 先補驗收（建議）\nB. 先整理文件\n\n答覆：\n\n- [ ] 送出\n`);
		writeFileSync(join(decisions, `${id}.md`), `# ${id} ${title}\n\n- status: pending\n- advisor: exempt requirement-discussion\n- session: session-ctrl\n- version: r1\n- question: ${title}\n- options: A 先補驗收（建議） / B 先整理文件\n`);
	}
	writeFileSync(questions, sections.join('\n'));
	return { questions, decisions };
}

test.skipIf(!CHROME)(
	'real lat_panel.py: an answer recorded at once while the controller is closed for its event task says it is read on return, after a reload too, until it is back; one it was told of before it closed does not',
	async () => {
		const { path, wrapper } = tools();
		// Before the board or the tool runs: the wrapper refuses another home, and a PATH without the fakes.
		const home = join(tmpdir(), 'lat-board-test-none/home');
		const folders = { HOME: home, HERDR_PLUGIN_CONFIG_DIR: join(home, '../herdr-config'), HERDR_PLUGIN_STATE_DIR: join(home, '../herdr-state') };
		for (const unsafe of [{ ...folders, PATH: path, HOME: '/nonexistent/home' }, { ...folders, PATH: '/usr/bin:/bin' }]) {
			expect((await runCli(wrapper, ['--help'], { env: unsafe })).code).toBe(97);
		}
		expect(readFileSync(join(bin, 'refused.log'), 'utf8')).toMatch(/^HOME \/nonexistent\/home\nhcom/);
		expect(existsSync(join(bin, 'checked.log'))).toBe(false);
		rmSync(join(bin, 'refused.log'));
		const s = await setup({ LAT_BOARD_EVENT_AWAY_CLOSE_SECONDS: '0.1', LAT_BOARD_HELPER_TIMEOUT_SECONDS: '15', PATH: path, LAT_BOARD_HELPER_COMMAND: JSON.stringify([wrapper]) });
		const { questions, decisions } = await twoQuestions(s, wrapper);
		const refresh = async () => (await call(s.board, 'POST', '/api/refresh', { cookie: s.cookie })).json();
		const asked = (await refresh()).inbox.find((item: { key: string }) => item.key === keyOf(OLD)).question;

		// Told of at once. The test board's clock, which dates the wait, is behind the tool's: this
		// answer is after the wait's start by it, as one given before the close is.
		const told = await call(s.board, 'POST', '/api/answers', { cookie: s.cookie, body: { controllerId: 'session-ctrl', questionId: OLD, revision: asked.revision, sectionSha256: asked.section_sha256, select: [1], text: '', note: '' } });
		expect(await told.json()).toMatchObject({ status: 'submitted', notified: true });
		// The tool's times are whole seconds: the stop below is in a later one, and the next answer after it.
		await sleep(1_100);
		writeFileSync(join(bin, 'closed'), '');
		const task = await closedForTask(s, { name: '等測試檔後接回原主控' });
		await sleep(1_100);

		browser = await launchChrome();
		tab = browser.tab;
		const [name, value] = s.cookie.split('=');
		await tab.send('Network.setCookie', { name, value, url: s.board.url });
		await open(s, NEW);
		const form = `.content[data-content="${keyOf(NEW)}"] form.answer`;
		await tab.until(`!!document.querySelector('${form}')`, 'the question');
		await tab.eval(`document.querySelector('.content[data-content="${keyOf(NEW)}"] input[type="radio"]').click()`);
		await tab.eval(`document.querySelector('${form} textarea').focus()`);
		await tab.send('Input.insertText', { text: '先完成驗收' });
		await tab.until(`!document.querySelector('${form} button.primary').disabled`, '送出答覆');
		await tab.eval(`document.querySelector('${form} button.primary').click()`);
		const answered = `['已回答', '先補驗收', '先完成驗收', '${LINE}'].every((part) => ${cardText(NEW)}.includes(part))`;
		await tab.until(answered, 'the recorded answer, read on return');
		for (const wrong of ['主控已記錄', '通知主控失敗', '重新通知']) expect(await tab.eval<string>(cardText(NEW))).not.toContain(wrong);
		expect(readFileSync(questions, 'utf8')).toMatch(/REAL-NEW · r1 · 已記錄/);
		await frames('event-wait-1280-real-recorded');

		// From the board's data alone, at both widths; the one told of earlier says nothing.
		const board = await refresh();
		expect(board.readOnReturnKeys).toEqual([keyOf(NEW)]);
		for (const width of [1280, 390]) {
			await open(s, NEW, width);
			await tab.until(answered, `the answer after a reload at ${width}px`);
			if (width === 390) await frames('event-wait-390-real-recorded');
			await open(s, OLD, width);
			await tab.until(`${cardText(OLD)}.includes('已回答')`, 'the earlier answer');
			expect(await tab.eval<string>(cardText(OLD))).not.toContain(LINE);
		}

		// Back: the open page loses the line with no reload, and the stored answer is as it was.
		await open(s, NEW);
		await tab.until(answered, 'the answer before the return');
		const stored = [questions, join(decisions, `${NEW}.md`)].map((file) => readFileSync(file, 'utf8'));
		expect((await call(s.board, 'POST', `/api/automation/${task}/trigger`, { cookie: s.cookie })).status).toBe(202);
		await inState(s, task, 'done');
		await tab.until(`${cardText(NEW)}.includes('已回答') && !${cardText(NEW)}.includes('${LINE}')`, 'the line gone');
		expect([questions, join(decisions, `${NEW}.md`)].map((file) => readFileSync(file, 'utf8'))).toEqual(stored);

		// Every run of the tool passed its checks.
		expect(existsSync(join(bin, 'refused.log'))).toBe(false);
		expect(existsSync(join(bin, 'checked.log'))).toBe(true);
	},
	TEST_MS * 2
);

// F's check of the count says nothing about whose pane it is: the tool does not look.
for (const { name, env, sidebar } of [
	{ name: 'skipped, the board having no HERDR_WORKSPACE_ID', env: {}, sidebar: [] },
	{
		name: 'failed',
		env: { HERDR_WORKSPACE_ID: 'wW' },
		sidebar: [['plugin', 'list', '--plugin', 'lat.panel', '--json'], ['pane', 'report-metadata', 'wW:p-ctrl', '--source', 'lat.panel.status', '--seq', expect.any(String), '--display-agent', 'ctrl ⚠待答1']]
	}
] as { name: string; env: Record<string, string>; sidebar: string[][] }[]) {
	test(`real lat_panel.py: an answer to a controller closed for its event task is recorded and read on return, and nothing is typed, with the sidebar's update ${name}`, async () => {
		const { path, wrapper } = tools();
		const s = await setup({ LAT_BOARD_EVENT_AWAY_CLOSE_SECONDS: '0.1', LAT_BOARD_HELPER_TIMEOUT_SECONDS: '15', PATH: path, LAT_BOARD_HELPER_COMMAND: JSON.stringify([wrapper]), ...env });
		const { questions, decisions } = await twoQuestions(s, wrapper);
		for (const file of ['closed', 'herdr-fails']) writeFileSync(join(bin, file), '');
		await closedForTask(s, { name: '等測試檔後接回原主控' });
		// The tool's times are whole seconds: the answer is in a later one than the stop.
		await sleep(1_100);
		const refresh = async () => (await call(s.board, 'POST', '/api/refresh', { cookie: s.cookie })).json();
		const { question } = (await refresh()).inbox.find((item: { key: string }) => item.key === keyOf(NEW));
		const herdr = () => logOf(bin, 'calls.jsonl').filter(([tool]) => tool === 'herdr').map(([, ...args]) => args);
		expect(herdr()).toEqual([]);
		const typed = () => [injected(), ...['herdr-calls.jsonl', 'herdr-socket-calls.jsonl'].map((log) => logOf(s.board.dir, log).filter((call) => /send|prompt/.test(JSON.stringify(call))))];
		const before = typed();

		const response = await call(s.board, 'POST', '/api/answers', { cookie: s.cookie, body: { controllerId: 'session-ctrl', questionId: NEW, revision: question.revision, sectionSha256: question.section_sha256, select: [1], text: '', note: '先完成驗收' } });

		expect(await response.json()).toMatchObject({ status: 'submitted', notified: false, readOnReturn: true });
		expect(herdr()).toEqual(sidebar);
		expect(typed()).toEqual(before);
		const written = readFileSync(questions, 'utf8');
		expect(written).toMatch(/REAL-NEW · r1 · 已記錄/);
		expect(written).toMatch(/REAL-OLD · r1 · 待答/);
		const decision = readFileSync(join(decisions, `${NEW}.md`), 'utf8');
		for (const part of ['- status: answered', '先補驗收', '先完成驗收']) expect(decision).toContain(part);
		expect(readFileSync(join(decisions, `${OLD}.md`), 'utf8')).toContain('- status: pending');
		expect((await refresh()).readOnReturnKeys).toEqual([keyOf(NEW)]);
		expect(existsSync(join(bin, 'refused.log'))).toBe(false);
	}, 60_000);
}
