import { afterEach, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { CHROME, launchChrome, shot, type Browser, type Tab } from '../browser.ts';
import { runCli, startFixture, uvPython, type Fixture } from '../harness.ts';

const LAT = join(import.meta.dirname, '../../../skills/local/lat');
const SESSION = 'issue985';
const NAME = 'acceptance';
const CARD = `button[data-controller="${NAME}"]`;
let fixture: Fixture | undefined;
let browser: Browser | undefined;

afterEach(async () => {
	await browser?.close();
	await fixture?.cleanup();
});

async function frames(tab: Tab, stage: string) {
	for (const [width, device] of [[375, 'phone'], [1280, 'desktop']] as const) {
		await tab.send('Emulation.setDeviceMetricsOverride', { width, height: 850, deviceScaleFactor: 1, mobile: false });
		for (const scheme of ['light', 'dark']) {
			await tab.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: scheme }] });
			await shot(tab, `issue985-${stage}-${device}-${scheme}`);
		}
	}
}

test.skipIf(!CHROME)('deactivate keeps a controller without a report, and the board can close it after its pane is gone', async () => {
	const python = uvPython();
	const panel = join(LAT, 'herdr-panel/lat_panel.py');
	const board = fixture = await startFixture({
		port: Number(process.env.LAT_985_TEST_PORT ?? 0),
		env: { LAT_BOARD_HELPER_COMMAND: JSON.stringify([python, panel]) }
	});
	const binding = board.bound('issue-985', NAME, { session_id: SESSION, client: 'codex' });
	const env: Record<string, string> = {
		...board.serverEnv(),
		CODEX_THREAD_ID: SESSION, HCOM_INSTANCE_NAME: NAME,
		HERDR_WORKSPACE_ID: binding.herdr_workspace, HERDR_TAB_ID: binding.herdr_tab, HERDR_PANE_ID: binding.herdr_pane
	};
	const lat = (...args: string[]) => runCli(python, [join(LAT, 'scripts/lat.py'), 'session', ...args], { env });
	const activated = await lat('activate', '--workspace', binding.workspace);
	expect(activated.code).toBe(0);
	const statePath = activated.stdout.trim();
	board.setHcom({ agents: [{ name: NAME, session_id: SESSION, status: 'listening' }] });
	const cookie = await board.login();
	await board.refresh(cookie);
	browser = await launchChrome();
	const tab = browser.tab;
	const [name, value] = cookie.split('=');
	await tab.send('Network.setCookie', { name, value, url: board.url });
	await tab.send('Page.navigate', { url: board.url });
	await tab.boardStarted();
	await tab.until(`document.querySelector('${CARD} [aria-label="進行中"]')`, 'the working controller');
	await frames(tab, '01-before-delivery');
	const position = () => tab.eval(`[...document.querySelectorAll('button[data-controller]')].findIndex((card) => card.matches('${CARD}'))`);
	const priorPosition = await position();

	expect((await lat('deactivate')).code).toBe(0);
	board.setHcom({ agents: [] });
	await board.refresh(cookie);
	const delivered = `document.querySelector('${CARD} [aria-label="已交付"]')`;
	await tab.until(delivered, 'the delivered controller without a report');
	expect(await position()).toBe(priorPosition);
	await frames(tab, '02-after-deactivate');

	// A report still in the inbox must not restore the roster entry after close.
	board.report(SESSION, { tag: 'DONE', summary: '交付完成', workspace: binding.workspace, hcom_name: NAME, client: 'codex' });
	await board.refresh(cookie);
	await tab.eval(`document.querySelector('${CARD}').click()`);
	const close = '.detail [data-action="close"]';
	await tab.until(`document.querySelector('${close}')?.textContent.trim() === '關閉'`, 'the controller-only close button');
	await tab.eval(`document.querySelector('${close}').click()`);
	await tab.eval(`document.querySelector('.detail [data-action="confirm-close"]').click()`);
	await tab.until(`!document.querySelector('${CARD}')`, 'the controller to disappear after close');
	expect(JSON.parse(readFileSync(statePath, 'utf8')).status).toBe('inactive');
	const registry = JSON.parse(readFileSync(join(env.HERDR_PLUGIN_CONFIG_DIR!, 'bindings.json'), 'utf8'));
	expect(registry.bindings[SESSION]).toBeUndefined();
	expect((await board.refresh(cookie)).inbox.some((item: { controllerId: string }) => item.controllerId === SESSION)).toBe(true);
	await tab.send('Page.navigate', { url: board.url });
	await tab.boardStarted();
	await frames(tab, '03-after-close');
}, 60_000);
