// A page that still believes a delivered controller runs sends it a message after its client is gone
// (#1006): the board answers that it is closed and the page brings the conversation back with that
// text, once, with nothing more for the user to press. When the resume fails the text stays in the box.
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NODE, startFixture, type Fixture } from '../harness.ts';
import { CHROME, launchChrome, type Browser } from '../browser.ts';

const commandDir = mkdtempSync(join(tmpdir(), 'lat-board-send-wake-'));
let fixture: Fixture;
let cookie: string;
let browser: Browser | undefined;

beforeAll(async () => {
	if (!CHROME) return;
	fixture = await startFixture({
		env: {
			LAT_BOARD_HERDR_COMMAND: JSON.stringify([NODE, join(import.meta.dir, '../fake-herdr.mjs'), commandDir]),
			LAT_BOARD_INJECT_COMMAND: JSON.stringify([NODE, join(import.meta.dir, '../fake-inject.mjs'), commandDir])
		}
	});
	cookie = await fixture.login('send-wake');
	browser = await launchChrome();
}, 30_000);
afterAll(async () => {
	await browser?.close();
	await fixture?.cleanup();
	rmSync(commandDir, { recursive: true, force: true });
});

const resumes = () => {
	const file = join(fixture.dir, 'hcom-calls.jsonl');
	return existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as { args: string[] }).filter((call) => call.args[0] === 'r') : [];
};

for (const failing of [false, true]) {
	test.skipIf(!CHROME)(`a delivered controller closed since the page last read: the message brings it back${failing ? ', and a failed resume keeps the text' : ''}`, async () => {
		const binding = fixture.bound(failing ? 'beta' : 'alpha', failing ? 'nova' : 'luna', { session_status: 'inactive' });
		writeFileSync(join(commandDir, 'herdr.json'), JSON.stringify({ panes: [{ workspace_id: 'wA', cwd: binding.workspace, pane_id: 'wA:p1' }], workspaces: [{ workspace_id: 'wA', number: 1, label: 'alpha' }] }));
		fixture.report(binding.session_id, { tag: 'DONE', summary: '交付了', hcom_name: binding.hcom_name, workspace: binding.workspace });
		fixture.list([binding]);
		fixture.setHcom({ agents: [{ name: binding.hcom_name, session_id: binding.session_id }] });
		await fixture.refresh(cookie);
		const tab = browser!.tab;
		const [name, value] = cookie.split('=');
		await tab.send('Network.setCookie', { name, value, url: fixture.url });
		await tab.navigate(`${fixture.url}/?controller=${binding.session_id}`);
		await tab.boardStarted();
		await tab.until(`!!document.querySelector('.cmd button.send') && !document.querySelector('.cmd button.send').innerText.includes('喚醒')`, 'the line sending to it');
		const before = resumes().length;
		// Its client goes away; the page has not heard.
		fixture.setHcom({ agents: [], ...(failing ? { exit: 1, stderr: 'no saved conversation' } : {}) });
		await tab.eval(`(() => { const box = document.querySelector('.cmd textarea'); box.focus(); box.value = '再改一下'; box.dispatchEvent(new Event('input', { bubbles: true })); })()`);
		await tab.until(`!document.querySelector('.cmd button.send').disabled`, 'the send button ready');
		await tab.eval(`document.querySelector('.cmd button.send').click()`);
		for (let waited = 0; resumes().length === before && waited < 100; waited++) await Bun.sleep(100);
		expect(resumes().slice(before).map((call) => call.args.slice(0, 2))).toEqual([['r', binding.session_id]]);
		if (failing) {
			await tab.until(`document.body.innerText.includes('文字還在輸入框裡')`, 'the failure said');
			expect(await tab.eval(`document.querySelector('.cmd textarea').value`)).toBe('再改一下');
		} else {
			await tab.until(`document.querySelector('.cmd textarea').value === ''`, 'the box cleared');
		}
		expect(resumes().length).toBe(before + 1);
	}, 60_000);
}
