// The refresh button in a real browser, on a board the test stops and starts: while the link is
// down it is red on every layout and nothing else says so; a refresh that fails then, or for want
// of an answer, is quiet, and one the server fails is a notice; its icon makes a whole turn.
import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test';
import { question, sleep, startFixture, type Fixture } from '../harness.ts';
import { launchChrome, TEST_MS, type Browser, type Tab } from '../browser.ts';

/** Lets the test make the next refreshes fail, as the server failing them or with no answer. */
const FAKE_REFRESH = `(() => { const fetch = window.fetch; window.fetch = async (input, init) => { if (String(input) === '/api/inbox/read') { window.markTries = (window.markTries ?? 0) + 1; if (window.failMark) return new Response('{}', { status: 500 }); } if (String(input).startsWith('/api/messages')) { window.messageReads = (window.messageReads ?? 0) + 1; if (window.failMessages) return new Response('{}', { status: 500 }); } if (String(input) === '/api/refresh' && window.slowRefresh) await new Promise((resolve) => setTimeout(resolve, window.slowRefresh)); if (String(input) === '/api/refresh' && window.failRefresh === 'http') return Promise.resolve(new Response('{}', { status: 500 })); if (String(input) === '/api/refresh' && window.failRefresh === 'network') return Promise.reject(new TypeError('Failed to fetch')); return fetch(input, init); }; })()`;
/** The refresh buttons a person can see now. */
const SHOWN = `[...document.querySelectorAll('button.tool.icon')].filter((button) => /重新整理|讀取中/.test(button.ariaLabel ?? '') && button.getClientRects().length && getComputedStyle(button).visibility === 'visible')`;
const NOTICES = `(document.querySelector('.dock .toasts')?.innerText ?? '').trim()`;
const FAILED = '重新整理失敗，請稍後再試。';
/** A whole turn; the page's clock reads in steps of 0.1 ms, so two readings can come out a little under it. */
const TURN = 999;

let fixture: Fixture, cookie: string, browser: Browser, tab: Tab, controller: ReturnType<Fixture['bound']>;

const size = (width: number, height: number) => tab.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width < 760 });
const button = async () => {
	await tab.until(`${SHOWN}.length === 1`, 'one refresh button in view');
	return tab.eval<{ offline: boolean; color: string; label: string; title: string }>(`(() => { const b = ${SHOWN}[0]; return { offline: b.classList.contains('offline'), color: getComputedStyle(b.querySelector('svg')).color, label: b.ariaLabel, title: b.title }; })()`);
};
const idle = () => tab.until(`!document.querySelector('button.tool.spinning')`, 'the refresh to end');
/**
 * Click the refresh button; how far its icon had turned when it stopped, and how it ended. The
 * turn is read when the button loses `spinning`, as the time since the animation started: a
 * sample per frame can land up to a frame before the stop, short of a turn the icon did make.
 */
const spin = (hold = 0) =>
	tab.eval<Promise<{ turned: number; turning: number }>>(`new Promise((resolve) => {
		const b = ${SHOWN}[0];
		let animation = null, turned = 0;
		const done = () => (stop.disconnect(), resolve({ turned, turning: b.querySelector('svg').getAnimations().length }));
		const stop = new MutationObserver(() => {
			if (b.classList.contains('spinning') || !animation) return;
			turned = performance.now() - animation.startTime;
			done();
		});
		stop.observe(b, { attributes: true, attributeFilter: ['class'] });
		b.click();
		// The page is busy right after the tap: its first frame, where the icon starts, comes late.
		for (const end = performance.now() + ${hold}; performance.now() < end; );
		const started = performance.now();
		const look = () => {
			const running = b.querySelector('svg').getAnimations()[0];
			if (running && running.startTime !== null) animation = running;
			if (performance.now() - started > 5000) return done();
			if (!turned) requestAnimationFrame(look);
		};
		requestAnimationFrame(look);
	})`);
/** Stop and start the test's board; a stopped one is started again after the test, pass or fail. */
let down = false;
const stopBoard = async () => ((down = true), await fixture.stop());
const startBoard = async () => (await fixture.start(), (down = false));

beforeAll(async () => {
	fixture = await startFixture();
	cookie = await fixture.login();
	controller = fixture.bound('alpha', 'tavi', { questions: [question({ id: 'Q-1' })] });
	fixture.list([controller]);
	await fixture.refresh(cookie);
	browser = await launchChrome({ scripts: [FAKE_REFRESH] });
	tab = browser.tab;
	const [name, value] = cookie.split('=');
	await tab.send('Network.setCookie', { name, value, url: fixture.url });
	await size(1280, 800);
	await tab.navigate(`${fixture.url}/`);
	await tab.boardStarted();
}, TEST_MS);
afterEach(async () => {
	if (down) await startBoard();
	// Also after a failure, so the tests after it see the icon turn.
	await tab.send('Emulation.setEmulatedMedia', { features: [] });
}, TEST_MS);
afterAll(async () => {
	await browser?.close();
	await fixture?.cleanup();
});

test('a reload of the page turns the icon too, and it stops', async () => {
	await tab.navigate(`${fixture.url}/`);
	await tab.until(`document.querySelector('button.tool.spinning')`, 'the icon turning after a load');
	await idle();
}, TEST_MS);

test('the icon makes at least a whole turn for a quick answer, and stops; with reduced motion it does not turn', async () => {
	await idle();
	const { turned, turning } = await spin();
	expect(turned).toBeGreaterThanOrEqual(TURN);
	expect(turning).toBe(0);

	await tab.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
	// Nothing turns, but the busy state (spinning, off, 讀取中) still lasts a whole turn's time for a quick answer.
	await tab.eval(`(() => {
		const b = ${SHOWN}[0];
		const start = performance.now();
		window.busyFor = new Promise((resolve) => {
			const stop = new MutationObserver(() => b.classList.contains('spinning') || (stop.disconnect(), resolve(performance.now() - start)));
			stop.observe(b, { attributes: true, attributeFilter: ['class'] });
		});
		b.click();
	})()`);
	await tab.until(`document.querySelector('button.tool.spinning')`, 'the refresh under reduced motion');
	expect(await tab.eval<number>(`${SHOWN}[0].querySelector('svg').getAnimations().length`)).toBe(0);
	expect(await tab.eval(`[${SHOWN}[0].ariaLabel, ${SHOWN}[0].disabled]`)).toEqual(['讀取中', true]);
	const busyFor = await tab.eval<number>(`window.busyFor`);
	// The end of the whole turn the answer fell in (the answer's own time, read in the page).
	const answered = await tab.eval<number>(`(() => { const read = performance.getEntriesByType('resource').filter((entry) => entry.name.endsWith('/api/refresh')).at(-1); return read.responseEnd - read.startTime; })()`);
	expect(busyFor).toBeGreaterThanOrEqual(TURN);
	expect(busyFor).toBeLessThan(Math.max(1, Math.ceil(answered / 1_000)) * 1_000 + 500);
}, TEST_MS);

test('a late first frame does not shorten the turn: the icon still makes a whole one', async () => {
	await idle();
	const { turned } = await spin(150);
	expect(turned).toBeGreaterThanOrEqual(TURN);
}, TEST_MS);

test('an icon that is taken out of sight while it turns still stops once the answer is in', async () => {
	await idle();
	await tab.eval(`window.slowRefresh = 600`);
	await tab.eval(`${SHOWN}[0].click()`);
	await tab.until(`document.querySelector('button.tool.spinning')`, 'the icon turning');
	await tab.eval(`document.querySelectorAll('button.tool.icon').forEach((button) => (button.style.display = 'none'))`);
	await tab.until(`!document.querySelector('button.tool.spinning')`, 'the icon to stop with nothing turning', 8_000);
	await tab.eval(`document.querySelectorAll('button.tool.icon').forEach((button) => (button.style.display = ''))`);
	await tab.eval(`window.slowRefresh = undefined`);
}, TEST_MS);

test('a slow refresh stops the icon at the end of a turn', async () => {
	await idle();
	await tab.eval(`window.slowRefresh = 3_200`);
	const { turned } = await spin();
	await tab.eval(`window.slowRefresh = undefined`);
	expect(turned).toBeGreaterThanOrEqual(3_000 + TURN);
	expect(turned).toBeLessThan(4_150);
}, TEST_MS);

test('with the link up a refresh the server failed is a notice; one that got no answer is not', async () => {
	await idle();
	await tab.eval(`window.failRefresh = 'network'`);
	await spin();
	expect(await tab.eval<string>(NOTICES)).toBe('');
	await tab.eval(`window.failRefresh = 'http'`);
	await spin();
	await tab.until(`${NOTICES}.includes(${JSON.stringify(FAILED)})`, 'the failure notice');
	await tab.eval(`document.querySelector('.dock .toasts button')?.click(); window.failRefresh = undefined`);
	await tab.until(`!${NOTICES}`, 'the notice closed');
}, TEST_MS);

test('while the link is down the button is red on every layout, nothing else says so, and refreshing is quiet; back up it is its own colour', async () => {
	await idle();
	const usual = await button();
	expect(usual).toMatchObject({ offline: false, label: '重新整理', title: '立即重新讀取所有資料' });

	await stopBoard();
	await tab.until(`document.querySelector('button.tool.offline')`, 'the button to turn red', 15_000);
	const red = await button();
	expect(red).toMatchObject({ offline: true, label: '連線中斷，重新整理' });
	expect(red.title).toContain('連線中斷');
	expect(red.color).not.toBe(usual.color);
	expect(await tab.eval<string>(NOTICES)).toBe('');

	// Roster folded.
	await tab.eval(`document.querySelector('.tool.fold').click()`);
	expect((await button()).color).toBe(red.color);

	// A phone: the lists' screen and a content screen.
	await size(390, 800);
	expect((await button()).color).toBe(red.color);
	await tab.eval(`document.querySelector('nav.roster .unfolded [data-controller], nav.roster .unfolded li button').click()`);
	await tab.until(`document.querySelector('.topbar')?.getClientRects().length`, 'a content screen');
	expect((await button()).color).toBe(red.color);
	await size(1280, 800);
	// Opening that page could not read its records: quiet too.
	expect(await tab.eval<string>(NOTICES)).toBe('');

	// A refresh now, whether the request gets no answer or an answer of a broken proxy.
	const { turned } = await spin();
	expect(turned).toBeGreaterThanOrEqual(TURN);
	await tab.eval(`window.failRefresh = 'http'`);
	await spin();
	await tab.eval(`window.failRefresh = undefined`);
	expect(await tab.eval<string>(NOTICES)).toBe('');
	expect((await button()).offline).toBe(true);

	await startBoard();
	await tab.until(`!document.querySelector('button.tool.offline')`, 'the button its own colour again', 15_000);
	expect((await button()).color).toBe(usual.color);
	expect(await tab.eval<string>(NOTICES)).toBe('');
}, 60_000);

test('a read of the page that failed is quiet while the link is down, comes back only if it still fails, and does not stay', async () => {
	const SENT = '的送出紀錄讀取失敗';
	const reads = () => tab.eval<number>(`window.messageReads ?? 0`);
	const open = `document.querySelector('nav.roster .unfolded [data-controller], nav.roster .unfolded li button').click()`;
	const report = (summary: string) => `[...document.querySelectorAll('.inbox [data-item]')].find((row) => row.innerText.includes('${summary}'))`;
	for (const summary of ['first report', 'second report']) fixture.report(controller.session_id, { tag: 'DONE', summary, hcom_name: 'tavi', workspace: controller.workspace });
	await fixture.refresh(cookie);
	await tab.navigate(`${fixture.url}/`);
	await tab.boardStarted();
	await idle();
	await tab.until(`!document.querySelector('button.tool.offline')`, 'the link up');

	// A failure from before the link was seen to be down goes when it is. With the link up, marking
	// an opened report read that failed still says so.
	await tab.eval(`window.failRefresh = 'http'`);
	await spin();
	await tab.until(`${NOTICES}.includes(${JSON.stringify(FAILED)})`, 'the failure notice');
	await tab.eval(`window.failRefresh = undefined; window.failMark = true`);
	await tab.until(report('first report'), 'the first report');
	await tab.eval(`${report('first report')}.querySelector('.main').click()`);
	await tab.until(`${NOTICES}.includes('沒有標為已讀')`, 'the notice of a mark that failed');
	await tab.eval(`window.failMark = false; window.markTries = 0`);

	// Opened while down: its read fails with no answer, and nothing says so.
	await stopBoard();
	await tab.until(`document.querySelector('button.tool.offline')`, 'the link down', 15_000);
	expect(await tab.eval<string>(NOTICES)).toBe('');

	// A report opened while down: not marked read, and nothing says so; its row stays unread.
	await tab.eval(`${report('second report')}.querySelector('.main').click()`);
	await tab.until(`window.markTries > 0`, 'the mark to be tried');
	await sleep(300);
	expect(await tab.eval<string>(NOTICES)).toBe('');
	expect(await tab.eval<boolean>(`${report('second report')}.classList.contains('fresh')`)).toBe(true);

	await tab.eval(`document.querySelector('.tool.fold') && getComputedStyle(document.querySelector('nav.roster .unfolded')).display === 'none' && document.querySelector('nav.roster .folded > *').click()`);
	await tab.eval(open);
	await tab.until(`window.messageReads > 0`, 'the read of the sent log');
	await sleep(300);
	expect(await tab.eval<string>(NOTICES)).toBe('');

	// Back up and it still fails: now it says so.
	await tab.eval(`window.failMessages = true`);
	const failedReads = await reads();
	await startBoard();
	await tab.until(`window.messageReads > ${failedReads}`, 'the read tried again', 15_000);
	await tab.until(`${NOTICES}.includes(${JSON.stringify(SENT)})`, 'the notice after a read that still fails', 15_000);

	// Down again: taken away, and with reads working again it does not come back.
	await stopBoard();
	await tab.until(`!${NOTICES}`, 'the notice taken away while down', 15_000);
	await tab.eval(`window.failMessages = false`);
	const before = await reads();
	// Every notice shown from here on, however short.
	await tab.eval(`window.notices = []; new MutationObserver(() => window.notices.push(${NOTICES})).observe(document.querySelector('.dock'), { childList: true, subtree: true, characterData: true })`);
	await startBoard();
	await tab.until(`window.messageReads > ${before} && !document.querySelector('button.tool.offline')`, 'the read tried again', 15_000);
	await sleep(300);
	expect(await tab.eval<string>(NOTICES)).toBe('');
	expect((await tab.eval<string[]>(`window.notices`)).filter(Boolean)).toEqual([]);
}, 60_000);
