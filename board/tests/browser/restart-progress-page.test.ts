import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { guardAgy, lateAgy } from '../agy-fixture.ts';
import { CHROME, launchChrome, shot, type Browser, type Tab } from '../browser.ts';
import { startFixture, until } from '../harness.ts';

const BOX = '.dock textarea';
const WRONG = /切換未完成|切換尚未完成|繼續切換|放棄切換/;
const screen = ['─'.repeat(45), '> ', '─'.repeat(45), 'Gemini Helium L · /tmp · 5h 100% · 7d 26%'].join('\n');

for (const { width, offline, reopen } of [
	{ width: 390, offline: true, reopen: true },
	{ width: 390, offline: true, reopen: false },
	{ width: 390, offline: false, reopen: false },
	{ width: 1280, offline: false, reopen: false }
]) {
	test.skipIf(!CHROME)(`${width}px: ${reopen ? 'an agy switch is found by its original ID after replacing the offline document' : offline ? 'an agy switch survives a one-minute phone outage' : 'a slow agy switch stays in progress while hcom is still resuming'}`, async () => {
		const fixture = await startFixture({ env: { LAT_BOARD_LAUNCH_WAIT_SECONDS: '45' } });
		const browsers: Browser[] = [];
		const session = randomUUID();
		const pane = 'wA:p-old';
		const back = 'wA:p-back';
		const barrier = { ready: join(fixture.dir, 'resume-ready'), release: join(fixture.dir, 'resume-release') };
		let old: Awaited<ReturnType<typeof lateAgy>> | undefined;
		let switching: Promise<Response> | undefined;
		try {
			const cookie = await fixture.login();
			const home = join(fixture.dir, 'home');
			const workspace = join(home, 'proj');
			mkdirSync(workspace);
			guardAgy(home, true);
			fixture.list([fixture.bound('proj', 'lead', { session_id: session, client: 'agy', session_status: 'inactive', workspace, herdr_pane: pane })]);
			fixture.report(session, { tag: 'DONE', hcom_name: 'lead', client: 'agy', workspace, summary: '切換測試' });
			mkdirSync(join(fixture.dir, 'transcripts'));
			writeFileSync(join(fixture.dir, 'transcripts', session + '.jsonl'), JSON.stringify({ kind: 'user', time: new Date().toISOString(), text: 'existing' }) + '\n');
			writeFileSync(join(fixture.dir, 'hcom-events.jsonl'), JSON.stringify({
				id: 1, instance: 'lead', type: 'life', ts: new Date().toISOString(),
				data: { action: 'stopped', by: 'cli', reason: 'killed', snapshot: { name: 'lead', tool: 'antigravity', session_id: session, launch_args: '["--mode","plan"]' } }
			}) + '\n');
			old = await lateAgy(fixture, { session, pane, name: 'lead', args: ['--mode', 'plan'], cwd: workspace, says: { staysUnlinked: true } });
			const plan = join(fixture.dir, 'herdr.json');
			const setHerdr = (fields: object) => writeFileSync(plan, JSON.stringify({ ...JSON.parse(readFileSync(plan, 'utf8')), ...fields }));
			setHerdr({ screens: { [pane]: [screen], [back]: [screen] }, exitOnPrompt: { [pane]: { ends: old.pid, foreground: [] } } });
			fixture.setHcom({ agents: [], resumeBarrier: barrier, mustBeGone: [old.pid], agyClient: {},
				resumed: { name: 'lead', session_id: session, status: 'listening', launch_context: { pane_id: back } } });
			async function open(search: string): Promise<Tab> {
				const browser = await launchChrome();
				browsers.push(browser);
				const tab = browser.tab;
				const [name, value] = cookie.split('=');
				await tab.send('Network.setCookie', { name, value, url: fixture.url });
				await tab.send('Emulation.setDeviceMetricsOverride', { width, height: 800, deviceScaleFactor: 1, mobile: width < 761 });
				await tab.send('Page.navigate', { url: fixture.url + '/' + search });
				await tab.boardStarted();
				return tab;
			}
			await fixture.refresh(cookie);
			const detail = await open((offline ? '?controller=' : '?agent=') + session);
			if (offline) {
				await detail.eval(`(() => {
					if (!${reopen}) Object.defineProperty(window, 'sessionStorage', { get() { throw new DOMException('Unavailable', 'SecurityError'); } });
					const send = window.fetch;
					window.switchReads = [];
					window.switchNotices = [];
					new MutationObserver(() => {
						for (const toast of document.querySelectorAll('.dock .toast')) {
							if (!window.switchNotices.includes(toast.innerText)) window.switchNotices.push(toast.innerText);
						}
					}).observe(document.body, { subtree: true, childList: true, characterData: true });
					window.fetch = (url, init) => {
						if (String(url).includes('/api/model?') && String(url).includes('requestId=')) {
							return send(url, init).then(async response => {
								window.switchReads.push([new URL(url, location.href).searchParams.get('requestId'), (await response.clone().json()).state]);
								return response;
							}, error => { window.switchReads.push(['offline']); throw error; });
						}
						if (String(url).includes('/api/model?') && String(url).includes('recovery=1')) {
							return Promise.resolve(Response.json({ state: 'missing' }));
						}
						if (url !== '/api/model' || init?.method !== 'POST') return send(url, init);
						window.press = JSON.parse(init.body).requestId;
						return Promise.race([send(url, init), new Promise((_, reject) => {
							window.dropAnswer = () => reject(new TypeError('Connection lost'));
						})]);
					};
				})()`);
				const effort = '.dock .picker .part:nth-of-type(2)';
				await detail.until(`document.querySelector('${effort}')?.getAttribute('aria-disabled') === 'false'`, 'the effort menu is available');
				await detail.eval(`document.querySelector('${effort}').click()`);
				await detail.until("!!document.querySelector('.dock [role=menuitemradio]')", 'effort choices');
				await detail.eval(`[...document.querySelectorAll('.dock [role=menuitemradio]')].find(item => item.querySelector('small')?.innerText === 'medium').click()`);
				await detail.eval("document.querySelector('.dock button[aria-label^=套用]').click()");
				await detail.until('!!window.press', 'the browser sent the switch');
			} else {
				switching = fixture.fetch('/api/agents/model', {
					method: 'POST', cookie, headers: { 'content-type': 'application/json' },
					body: JSON.stringify({ session, requestId: randomUUID(), model: 'gemini-4-hydrogen', effort: 'low' })
				});
			}
			await until(() => existsSync(barrier.ready), 15_000, 'the old client exited and hcom is resuming');
			if (offline) {
				const connection = { latency: 0, downloadThroughput: -1, uploadThroughput: -1 };
				await detail.send('Network.enable');
				await detail.send('Network.emulateNetworkConditions', { ...connection, offline: true });
				await detail.eval('window.dropAnswer(); window.wentOffline = performance.now();');
				const press = await detail.eval<string>('window.press');
				if (reopen) {
					await detail.send('Page.navigate', { url: 'about:blank' });
					await detail.until(`location.href === 'about:blank'`, 'the original document is gone');
				}
				writeFileSync(barrier.release, '');
				const query = new URLSearchParams({ session, requestId: press });
				let done = false;
				const deadline = Date.now() + 20_000;
				while (!done && Date.now() < deadline) {
					const result = await (await fixture.fetch('/api/agents/model?' + query, { cookie })).json();
					done = result.state === 'finished' && result.answer.entry?.state === 'done';
					if (!done) await Bun.sleep(250);
				}
				expect(done).toBe(true);
				if (reopen) {
					fixture.setClock(Date.now() + 40_000);
					const latest = await fixture.fetch('/api/model?controller=' + session + '&recovery=1', { cookie });
					expect(await latest.json()).toEqual({ state: 'missing' });
					await detail.send('Page.addScriptToEvaluateOnNewDocument', { source: `
						window.exactPresses = [];
						window.successes = new Set();
						const send = window.fetch;
						window.fetch = (url, init) => {
							if (String(url).includes('requestId=')) window.exactPresses.push(new URL(url, location.href).searchParams.get('requestId'));
							return send(url, init);
						};
						new MutationObserver(() => {
							for (const toast of document.querySelectorAll('.dock .toast')) if (toast.innerText.includes('已切換')) window.successes.add(toast);
						}).observe(document, { subtree: true, childList: true });
					` });
					await detail.send('Network.emulateNetworkConditions', { ...connection, offline: false });
					await detail.navigate(fixture.url + '/?controller=' + session);
					await detail.boardStarted();
					await detail.until(`window.exactPresses.includes(${JSON.stringify(press)})`, 'the reopened page reads the original press', 5_000);
					await detail.until('window.successes.size === 1', 'one recovered success');
					await detail.navigate(fixture.url + '/?controller=' + session + '&reopened=1');
					await detail.boardStarted();
					await detail.until("document.querySelector('.dock .picker .part') !== null", 'the reopened picker');
					expect(await detail.eval('window.successes.size')).toBe(0);
					expect(await detail.eval('window.exactPresses')).toEqual([]);
					return;
				}
				await detail.until("document.querySelector('.dock')?.innerText.includes('連線中斷，恢復後會查詢結果')", 'recovery kept visible offline');
				await shot(detail, 'restart-progress-offline-390');
				// A backgrounded phone page can also stop running its timers until it wakes.
				const elapsed = await detail.eval<number>('performance.now() - window.wentOffline');
				await detail.send('Page.setWebLifecycleState', { state: 'frozen' });
				await Bun.sleep(Math.max(0, 60_000 - elapsed));
				await detail.send('Network.emulateNetworkConditions', { ...connection, offline: false });
				await detail.send('Page.setWebLifecycleState', { state: 'active' });
				await detail.until(`window.switchReads.some(([id, state]) => id === ${JSON.stringify(press)} && state === 'finished')`, 'the exact finishing record after reconnection', 8_000);
				await detail.until("window.switchNotices.some(text => text.includes('已切換'))", 'success from the original press after reconnection');
				expect(await detail.eval("window.switchNotices.filter(text => text.includes('不確定') || text.includes('失敗'))")).toEqual([]);
				expect(await detail.eval("!!document.querySelector('.dock button[aria-label^=套用]')")).toBe(false);
				const calls = readFileSync(join(fixture.dir, 'hcom-calls.jsonl'), 'utf8').trim().split('\n');
				expect(calls.map((line) => JSON.parse(line).args[0]).filter((verb) => verb === 'r')).toHaveLength(1);
				await shot(detail, 'restart-progress-reconnected-390');
				return;
			}
			const heldAt = Date.now();
			setHerdr({ agents: [] });
			const offRoster = await fixture.refresh(cookie);
			expect(offRoster.agents.find((agent) => agent.id === session)).toMatchObject({ inHerdr: false, switch: expect.any(Object) });

			async function active(tab: Tab) {
				await tab.until("document.querySelector('.dock')?.innerText.includes('切換中…')", 'switch in progress');
				expect(await tab.eval("document.querySelector('.detail')?.innerText")).not.toMatch(WRONG);
				expect(await tab.eval(`document.querySelector('${BOX}')?.placeholder`)).toBe('切換中…');
				expect(await tab.eval("!!document.querySelector('.dock [data-action=switch-status]')")).toBe(false);
			}
			await active(detail);
			await shot(detail, `restart-progress-agent-${width}`);
			const controller = await open('?controller=' + session);
			await active(controller);
			await shot(controller, `restart-progress-controller-${width}`);
			await detail.send('Page.reload');
			await detail.boardStarted();
			await active(detail);
			await detail.eval(`document.querySelector('[data-middle="agents"]').click()`);
			const card = `document.querySelector('.inbox [data-agent="${session}"]')`;
			await detail.until(`${card}?.innerText.includes('切換中…')`, 'switching card');
			expect(await detail.eval(`${card}.innerText`)).not.toMatch(WRONG);
			await shot(detail, `restart-progress-card-${width}`);
			// Stay past the original 20-second deadline, checking the visible card and detail.
			while (Date.now() - heldAt < 21_000) {
				await active(controller);
				expect(await detail.eval(`${card}.innerText`)).not.toMatch(WRONG);
				await Bun.sleep(500);
			}

			writeFileSync(barrier.release, '');
			expect(await (await switching)?.json()).toMatchObject({ ok: true, entry: { state: 'done' } });
			await fixture.refresh(cookie);
			await controller.until(`document.querySelector('${BOX}')?.disabled === false && !document.querySelector('.dock')?.innerText.includes('切換中…')`, 'switch finished');
			await shot(controller, `restart-progress-done-${width}`);
		} finally {
			writeFileSync(barrier.release, '');
			await switching?.catch(() => undefined);
			await Promise.all(browsers.map((browser) => browser.close()));
			old?.kill();
			await fixture.cleanup();
		}
	}, 125_000);
}
