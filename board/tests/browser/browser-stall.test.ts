// A request Chrome never answers, or a Chrome that is gone, fails its own test and says why,
// instead of running into Bun's test timeout, which also kills the board a file shares.
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { afterEach, expect, test } from 'bun:test';
import { launchChrome, REQUEST_MS, START_MS, Tab, TEST_MS, type Browser } from '../browser.ts';

let browser: Browser | undefined;
afterEach(async () => {
	await browser?.close();
	browser = undefined;
});

test('an unanswered request fails its test by name and the next test still reaches the board', () => {
	const run = spawnSync(process.execPath, ['test', join(import.meta.dir, 'stall-case.ts')], { encoding: 'utf8', timeout: 50_000 });
	const output = run.stdout + run.stderr;
	expect(output).toContain(`no answer from Chrome in ${REQUEST_MS} ms to Runtime.evaluate new Promise(() => {})`);
	expect(output).not.toContain('dangling process');
	// The second test passed: Bun names only the failing one when its output is not a terminal.
	expect(output).toMatch(/ 1 pass\n 1 fail\n/);
}, 60_000);

/** A socket in place of Chrome's: it answers a check of `late` with true after 750 ms, and nothing else. */
class Transport extends EventTarget {
	send(text: string) {
		const { id, params } = JSON.parse(text);
		if (params.expression === 'late') setTimeout(() => this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ id, result: { result: { value: true } } }) })), 750);
	}
	close() {
		this.dispatchEvent(new Event('close'));
	}
}

test('Tab.until gives a check only the time left and takes no answer after its deadline', async () => {
	const tab = new Tab(new Transport() as unknown as WebSocket);
	const wait = (expression: string, ms: number) => tab.until(expression, 'the check', ms).then(() => 'met', (error: Error) => String(error));
	// The budget is what the error names, so a slow host cannot make this pass or fail.
	const never = await wait('never', 500);
	expect(never).toMatch(/^Error: timed out waiting for the check: no answer from Chrome in \d+ ms to Runtime\.evaluate never$/);
	expect(Number(/in (\d+) ms/.exec(never)![1])).toBeLessThanOrEqual(500);
	// A true that arrives after the deadline is a timeout (the check's own limit ends it first); one before it is met.
	expect(await wait('late', 500)).toStartWith('Error: timed out waiting for the check');
	expect(await wait('late', 5_000)).toBe('met');
	tab.close();
});

/** A socket in place of Chrome's whose page goes through the board's start stages at the times in
 *  `stages` (ms from now): loaded, then hydrated, then started; one not given is never reached. */
class StartingPage extends EventTarget {
	#begun = Date.now();
	constructor(private stages: number[]) {
		super();
	}
	send(text: string) {
		const { id } = JSON.parse(text);
		const passed = this.stages.filter((at) => Date.now() - this.#begun >= at).length;
		const value = { stage: Math.min(passed, 2), met: passed === 3 };
		queueMicrotask(() => this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ id, result: { result: { value } } }) })));
	}
	close() {
		this.dispatchEvent(new Event('close'));
	}
}

test('Tab.boardStarted waits START_MS, and its timeout says how long it waited and the stage it was stuck at', async () => {
	expect(START_MS).toBe(30_000);
	const wait = (stages: number[]) => new Tab(new StartingPage(stages) as unknown as WebSocket).boardStarted({ ms: 600 }).then(() => 'met', (error: Error) => String(error));
	expect(await wait([0, 100, 200])).toBe('met');
	// The times are only checked to be there and in order, so a slow host cannot make this fail.
	const seconds = (text: string) => [...text.matchAll(/(\d+\.\d) s/g)].map((match) => Number(match[1]));
	const never = await wait([]);
	expect(never).toMatch(/^Error: timed out after \d+\.\d s waiting for the board to start, stuck at loading the page$/);
	expect(seconds(never)[0]).toBeGreaterThanOrEqual(0.6);
	const hydrated = await wait([0, 150]);
	expect(hydrated).toMatch(
		/^Error: timed out after \d+\.\d s waiting for the board to start, stuck at its start check after hydration \(done: loading the page after \d+\.\d s, starting the page's scripts \(hydration\) after \d+\.\d s\)$/
	);
	const [waited, loaded, started] = seconds(hydrated);
	expect(loaded).toBeLessThanOrEqual(started);
	expect(started).toBeGreaterThanOrEqual(0.1);
	expect(started).toBeLessThanOrEqual(waited);
});

test('Tab.boardStarted in a real Chrome waits for the new page when the same address loads again, which keeps the history state of the page before', async () => {
	// As a page of the board starts: marked hydrated, then its depth written. The second load starts only
	// when the test says so, so a slow host cannot make this fail.
	let loads = 0;
	const server = Bun.serve({
		hostname: '127.0.0.1',
		port: 0,
		fetch(request) {
			if (new URL(request.url).pathname !== '/') return new Response(null, { status: 404 });
			const start = `window.start = () => { document.body.dataset.hydrated = ''; history.replaceState({ depth: 0 }, ''); };${++loads === 1 ? ' start();' : ''}`;
			return new Response(`<!doctype html><body><script>${start}</script>`, { headers: { 'content-type': 'text/html' } });
		}
	});
	try {
		browser = await launchChrome();
		const { tab } = browser;
		const url = `http://127.0.0.1:${server.port}/`;
		await tab.navigate(url);
		await tab.boardStarted();
		await tab.navigate(url);
		// What makes the state alone no sign of a start: it is there before the new page wrote any.
		expect(await tab.eval('[history.state?.depth, document.body.dataset.hydrated === undefined]')).toEqual([0, true]);
		let started = false;
		const waiting = tab.boardStarted().then(() => (started = true));
		await Bun.sleep(300);
		expect(started).toBe(false);
		await tab.eval('start()');
		await waiting;
		expect(loads).toBe(2);
	} finally {
		await server.stop(true);
	}
}, TEST_MS);

test('Tab.until in a real Chrome: a never answered check ends near the deadline, and one check gets at most REQUEST_MS', async () => {
	browser = await launchChrome();
	const wait = (ms: number) => browser!.tab.until('new Promise(() => {})', 'the check', ms).catch((error: Error) => String(error));
	let started = Date.now();
	expect(await wait(500)).toContain('timed out waiting for the check: no answer from Chrome in');
	expect(Date.now() - started).toBeLessThan(3_000);
	// A longer wait still gives one check no more than REQUEST_MS, well before Bun's limit (TEST_MS).
	started = Date.now();
	expect(await wait(30_000)).toContain(`timed out waiting for the check: no answer from Chrome in ${REQUEST_MS} ms`);
	expect(Date.now() - started).toBeLessThan(REQUEST_MS + 2_000);
}, TEST_MS);

test('a request waiting when Chrome ends fails at once with how Chrome ended, and so does the next', async () => {
	browser = await launchChrome();
	const { tab, pid } = browser;
	const pending = tab.eval('new Promise(() => {})').catch((error: Error) => error);
	process.kill(-pid, 'SIGKILL');
	const started = Date.now();
	expect(String(await pending)).toMatch(/the Chrome tab (closed|failed): Chrome exited with SIGKILL/);
	expect(Date.now() - started).toBeLessThan(3_000);
	expect(String(await tab.eval('1 + 1').catch((error: Error) => error))).toMatch(/Chrome exited with SIGKILL/);
}, TEST_MS);
