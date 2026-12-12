// #870 (ouob-tw/LoopAgentTeams-work#870): a question whose answer is on its way leaves the roster
// badge, the inbox and the pinned 待決 bar at once, while its card in the conversation stays,
// locked on 送出中…. A refusal or a lost connection brings it back to all three with the reason and
// the draft kept; an answer written but not told to the controller shows the notice and 重新通知.
// The reply is held in the page, so the pending moment can be looked at as long as needed.
// In a real browser: headless Chrome driven over its DevTools protocol, on the built board with fake
// data. Skipped when the host has no Chrome. With LAT_BOARD_SHOTS set, frames are saved there.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { question, sleep, startFixture, type Fixture, type HelperPlan } from '../harness.ts';
import { CHROME, launchChrome, shot, type Browser } from '../browser.ts';

let fixture: Fixture;
let cookie: string;
let browser: Browser | undefined;
const send = (method: string, params: object = {}) => browser!.tab.send(method, params);
const evaluate = <T>(expression: string) => browser!.tab.eval<T>(expression);
const until = (expression: string, what?: string) => browser!.tab.until(expression, what);

beforeAll(async () => {
	if (!CHROME) return;
	fixture = await startFixture();
	fixture.setClock(Date.parse('2026-10-20T02:00:00.000Z'));
	cookie = await fixture.login('answer-hides');
	browser = await launchChrome();
	const [name, value] = cookie.split('=');
	await send('Network.setCookie', { name, value, url: fixture.url });
	await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
}, 30_000);

afterAll(async () => {
	await browser?.close();
	await fixture?.cleanup();
});

const OPTIONS = [
	{ letter: 'A', label: '甲', impact: '', recommended: true },
	{ letter: 'B', label: '乙', impact: '', recommended: false }
];
const ask = (id: string, title: string, minute: number) =>
	question({ id, title, kind: 'single', options: OPTIONS, asked_at: `2026-10-20T00:${String(minute)}:00.000Z`, section_sha256: id.slice(-1).repeat(64) });

/** A controller with these questions, opened on its first one with the answer form showing. */
async function open(project: string, ids: string[], plan: Omit<HelperPlan, 'output'> = {}) {
	const controller = fixture.bound(project, `h${project.replace(/\W/g, '')}`, { questions: ids.map((id, index) => ask(id, `${id}題`, 50 + index)) });
	const message = `請決定。\n\nDECIDE: ${ids[0]} r1 · ${ids[0]}題`;
	mkdirSync(join(fixture.dir, 'transcripts'), { recursive: true });
	writeFileSync(join(fixture.dir, 'transcripts', `${controller.session_id}.jsonl`), JSON.stringify({ kind: 'assistant', time: '2026-10-20T01:00:30.000Z', text: message }) + '\n');
	fixture.report(controller.session_id, { tag: 'DECIDE', summary: '等你決定', message, hcom_name: controller.hcom_name, workspace: controller.workspace, time: '2026-10-20T01:00:31.000Z' });
	fixture.setHelper({ output: { controllers: [controller] }, ...plan });
	await fixture.refresh(cookie);
	await send('Page.navigate', { url: `${fixture.url}/?controller=${encodeURIComponent(controller.session_id)}` });
	const key = (id: string) => `q:${controller.session_id}:${id}`;
	await until(`!!${cardOf(key(ids[0]!))}?.querySelector('form.answer') && !!document.querySelector('.questions .question')`, 'the card and the bar');
	return { controller, key };
}

const cardOf = (key: string) => `document.querySelector('.history [data-content="${key}"]')`;
const inboxRows = `[...document.querySelectorAll('.row[data-item]')].map((row) => row.dataset.item)`;
const barTitles = `[...document.querySelectorAll('.questions .question .title')].map((title) => title.innerText.trim().split('\\n')[0])`;
/** The "N 待決" total above the roster. */
const TOTAL = `Number(document.querySelector('.stat b')?.textContent)`;
const BAR = `(document.querySelector('.questions')?.innerText ?? '').replace(/\\s+/g, ' ')`;
/** The number on the controller's roster card (the full roster); null when no badge is shown. */
const badge = (project: string) =>
	evaluate<number | null>(`(() => {
		const card = [...document.querySelectorAll('.roster button')].find((button) => button.innerText.includes(${JSON.stringify(project)}));
		const mark = card?.querySelector('.badge');
		return mark ? Number(mark.textContent) : null;
	})()`);

/** From now on the page's next /api/answers waits for `window.reply(how)`: the server's own reply
 *  (`'real'`), a made-up acceptance the board's data does not show yet (`'submitted'`), a made-up refusal (`'refuse'` question_changed, `'invalid'` invalid_answer, `'ended'` controller closed, HTTP 409 like the server's) or a lost connection (`'network'`). */
const holdAnswer = () =>
	evaluate(`(() => {
		const real = window.fetch;
		let go;
		window.reply = (how) => go(how);
		window.fetch = (input, init) => {
			// Only the board's own answer endpoint: same origin, path exactly /api/answers.
			// An address that cannot be parsed goes to the original fetch, which rejects it as the browser does.
			const target = (() => { try { return new URL(input instanceof Request ? input.url : String(input), location.href); } catch { return null; } })();
			if (!target || target.origin !== location.origin || target.pathname !== '/api/answers') return real(input, init);
			// Only a request the server would take is answered with a made-up reply.
			const body = (() => { try { return JSON.parse(init?.body ?? ''); } catch { return null; } })() ?? {};
			// The endpoint's own validation (routes/api/answers/+server.ts): what it would refuse goes to the real server.
			const text = (value) => typeof value === 'string';
			const valid = init?.method === 'POST' && text(body.controllerId) && body.controllerId && text(body.questionId) && body.questionId && Number.isInteger(body.revision) && text(body.sectionSha256) && Array.isArray(body.select) && body.select.every((position) => Number.isInteger(position) && position > 0) && text(body.text) && text(body.note);
			if (!valid) return real(input, init);
			return new Promise((resolve, reject) => {
				go = (how) => {
					window.fetch = real;
					if (how === 'network') return reject(new TypeError('Failed to fetch'));
					if (how === 'submitted') return resolve(new Response(JSON.stringify({ status: 'submitted', notified: true, pendingListed: false, reason: null, entry: null, logError: null }), { status: 200, headers: { 'content-type': 'application/json' } }));
					const refused = { invalid: [422, 'invalid_answer', '選項超出範圍'], ended: [409, 'ended', '這個主控已關閉，它的待決題不能再作答。'] }[how];
					if (refused) return resolve(new Response(JSON.stringify({ status: refused[1], notified: null, pendingListed: false, reason: refused[2], entry: null, logError: null }), { status: refused[0], headers: { 'content-type': 'application/json' } }));
					if (how === 'refuse') return resolve(new Response(JSON.stringify({ status: 'question_changed', notified: null, pendingListed: false, reason: '題目已變更', entry: null, logError: null }), { status: 409, headers: { 'content-type': 'application/json' } }));
					resolve(real(input, init));
				};
			});
		};
	})()`);

/** What the fake leaves alone: a well-formed answer POST to any other address goes to the original fetch. */
const OTHER_ADDRESSES = ['/api/answers-typo', '/api/answers/notify', 'https://other.example/api/answers'];

async function answer(key: string, option = 1) {
	await evaluate(`${cardOf(key)}.querySelectorAll('input[type=radio]')[${option - 1}].click()`);
	await until(`!!${cardOf(key)}.querySelector('button.primary:not(:disabled)')`);
	await evaluate(`${cardOf(key)}.querySelector('button.primary').click()`);
}
/** Records, at every change of the page, what the roster badge and the inbox row of `key` show, so
 *  a look that lasts one frame is caught too; `window.seen()` lists the distinct looks in order. */
const watchLooks = (project: string, key: string) =>
	evaluate(`(() => {
		const looks = [];
		const look = () => {
			const card = [...document.querySelectorAll('.roster button')].find((button) => button.innerText.includes(${JSON.stringify(project)}));
			const row = document.querySelector('.row[data-item="${key}"]');
			const text = JSON.stringify({ badge: card?.querySelector('.badge')?.textContent ?? null, row: row ? row.innerText.replace(/\\s+/g, ' ') : null, bar: document.querySelectorAll('.questions .question').length, total: Number(document.querySelector('.stat b')?.textContent) });
			if (looks.at(-1) !== text) looks.push(text);
		};
		new MutationObserver(look).observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true });
		look();
		window.seen = () => looks.map((text) => JSON.parse(text));
	})()`);
const SENDING = (key: string) => `(${cardOf(key)}?.innerText ?? '').includes('送出中…')`;

test.skipIf(!CHROME)('while the answer is on its way the question is gone from roster, inbox and bar; another one of the controller stays', async () => {
	const { key } = await open('hide-two', ['Q-1', 'Q-2']);
	expect(await badge('hide-two')).toBe(2);
	expect(await evaluate<string[]>(inboxRows)).toEqual(expect.arrayContaining([key('Q-1'), key('Q-2')]));
	expect(await evaluate<string[]>(barTitles)).toHaveLength(2);

	await holdAnswer();
	await answer(key('Q-1'));
	await until(SENDING(key('Q-1')), 'the card locked on 送出中…');
	// The card stays and is locked; the question is out of the three lists, the other one is not.
	expect(await evaluate<boolean>(`${cardOf(key('Q-1'))}.querySelector('button.primary').disabled`)).toBe(true);
	expect(await badge('hide-two')).toBe(1);
	expect(await evaluate<number>(TOTAL)).toBe(1);
	const rows = await evaluate<string[]>(inboxRows);
	expect(rows).not.toContain(key('Q-1'));
	expect(rows).toContain(key('Q-2'));
	expect(await evaluate<string[]>(barTitles)).toEqual(['▲ 待決：Q-2題']);
	await sleep(1200);
	expect(await badge('hide-two')).toBe(1);
	await shot(browser!.tab, 'hide-two-held');

	// The server answers: written, the controller told. The question does not come back at any point.
	await evaluate(`window.reply('real')`);
	await until(`!${cardOf(key('Q-1'))}?.querySelector('form.answer')`, 'the answer recorded');
	// The other question is still waiting: its bar and the badge stay.
	expect(await badge('hide-two')).toBe(1);
	expect(await evaluate<string[]>(barTitles)).toEqual(['▲ 待決：Q-2題']);
}, 60_000);

test.skipIf(!CHROME)('the only question of a controller: its roster badge is gone while sending, back after a refusal with the reason and the draft', async () => {
	const { key } = await open('hide-one', ['Q-1']);
	expect(await badge('hide-one')).toBe(1);
	await holdAnswer();
	await evaluate(`${cardOf(key('Q-1'))}.querySelectorAll('input[type=radio]')[1].click()`);
	await evaluate(`(() => { const note = ${cardOf(key('Q-1'))}.querySelector('label.field:last-of-type textarea'); note.value = '我的備註'; note.dispatchEvent(new Event('input', { bubbles: true })); })()`);
	await evaluate(`${cardOf(key('Q-1'))}.querySelector('button.primary').click()`);
	await until(SENDING(key('Q-1')), 'the card locked on 送出中…');
	expect(await badge('hide-one')).toBeNull();
	expect(await evaluate<number>(TOTAL)).toBe(0);
	expect(await evaluate<string[]>(inboxRows)).not.toContain(key('Q-1'));
	expect(await evaluate<string[]>(barTitles)).toEqual([]);
	await shot(browser!.tab, 'hide-one-held');

	await evaluate(`window.reply('refuse')`);
	await until(`${BAR}.includes('答覆被退回')`, 'the bar back with the reason');
	expect(await badge('hide-one')).toBe(1);
	expect(await evaluate<number>(TOTAL)).toBe(1);
	expect(await evaluate<string[]>(inboxRows)).toContain(key('Q-1'));
	expect(await evaluate<string[]>(barTitles)).toEqual(['▲ 待決：Q-1題']);
	expect(await evaluate<string>(BAR)).toContain('題目已改版');
	expect(await evaluate<boolean>(`(document.querySelector('.toasts')?.innerText ?? '').includes('題目已變更')`)).toBe(true);
	// The draft is kept: the note is still typed in, and the form can be sent again.
	expect(await evaluate<string>(`${cardOf(key('Q-1'))}.querySelector('label.field:last-of-type textarea').value`)).toBe('我的備註');
	expect(await evaluate<boolean>(`!!${cardOf(key('Q-1'))}.querySelector('form.answer')`)).toBe(true);
	await shot(browser!.tab, 'hide-one-refused');
}, 60_000);

test.skipIf(!CHROME)('a lost connection brings the question back to roster, inbox and bar, the draft kept', async () => {
	const { key } = await open('hide-net', ['Q-1']);
	await holdAnswer();
	await answer(key('Q-1'), 2);
	await until(SENDING(key('Q-1')), 'the card locked on 送出中…');
	expect(await badge('hide-net')).toBeNull();
	await evaluate(`window.reply('network')`);
	await until(`!(${SENDING(key('Q-1'))})`, 'the card unlocked');
	expect(await badge('hide-net')).toBe(1);
	expect(await evaluate<string[]>(inboxRows)).toContain(key('Q-1'));
	expect(await evaluate<string[]>(barTitles)).toEqual(['▲ 待決：Q-1題']);
	expect(await evaluate<boolean>(`(document.querySelector('.toasts')?.innerText ?? '').includes('沒有收到看板伺服器的回應')`)).toBe(true);
	expect(await evaluate<boolean[]>(`[...${cardOf(key('Q-1'))}.querySelectorAll('input[type=radio]')].map((input) => input.checked).slice(0, 2)`)).toEqual([false, true]);
	await shot(browser!.tab, 'hide-net-lost');
}, 60_000);

test.skipIf(!CHROME)('an answer written but not told to the controller: the bar says so and 重新通知 is offered', async () => {
	const { key } = await open('hide-notify', ['Q-1'], { notifyFails: 'hcom 沒有回應' });
	await answer(key('Q-1'));
	await until(`${BAR}.includes('已送出，但通知主控失敗')`, 'the bar with the notification failure');
	expect(await evaluate<string[]>(barTitles)).toEqual(['▲ 待決：Q-1題']);
	expect(await evaluate<boolean>(`(${cardOf(key('Q-1'))}?.innerText ?? '').includes('重新通知')`)).toBe(true);
	await shot(browser!.tab, 'hide-notify-failed');
}, 60_000);

test.skipIf(!CHROME)('an accepted answer does not flash the question back into roster or inbox while the board catches up', async () => {
	const { key } = await open('hide-flash', ['Q-1']);
	await holdAnswer();
	await answer(key('Q-1'));
	await until(SENDING(key('Q-1')), 'the card locked on 送出中…');
	await watchLooks('hide-flash', key('Q-1'));
	// Accepted, but the board's own data still lists the question as waiting: as when the reply
	// comes before the board has read the question file again.
	await evaluate(`window.reply('submitted')`);
	await until(`!(${SENDING(key('Q-1'))})`, 'the reply taken in');
	await sleep(1500);
	const seen = await evaluate<{ badge: string | null; row: string | null; bar: number; total: number }[]>(`window.seen()`);
	// Never the roster badge or header total, never an inbox row that still reads as waiting, never a bar.
	expect(seen.filter((look) => look.badge !== null || look.bar > 0 || look.total > 0)).toEqual([]);
	expect(seen.filter((look) => look.row !== null && !look.row.includes('已送出'))).toEqual([]);
	await shot(browser!.tab, 'hide-flash-after-accepted');
}, 60_000);

// The board's data is not refreshed in these cases, so the question stays listed as the page
// restores it; with a real closed controller the next snapshot drops it (server test answers.test.ts).
// What each refusal shows: the reason is in a toast, and the bar says it too for the two kinds it words
// (a question changed, a format not accepted); the others leave a plain bar.
for (const [how, project, toast, bar] of [
	['invalid', 'hide-invalid', '答覆不符合這一題的格式，沒有送出：選項超出範圍', '答覆被退回：格式不符'],
	['ended', 'hide-ended', '這個主控已關閉，它的待決題不能再作答。', null]
] as const) {
	test.skipIf(!CHROME)(`a refusal of kind ${how}: roster badge, header total, inbox row and bar come back, a reason shows, the note is kept`, async () => {
		const { key } = await open(project, ['Q-1']);
		await holdAnswer();
		await evaluate(`${cardOf(key('Q-1'))}.querySelectorAll('input[type=radio]')[1].click()`);
		await evaluate(`(() => { const note = ${cardOf(key('Q-1'))}.querySelector('label.field:last-of-type textarea'); note.value = '我的備註'; note.dispatchEvent(new Event('input', { bubbles: true })); })()`);
		await evaluate(`${cardOf(key('Q-1'))}.querySelector('button.primary').click()`);
		await until(SENDING(key('Q-1')), 'the card locked on 送出中…');
		expect(await badge(project)).toBeNull();
		expect(await evaluate<number>(TOTAL)).toBe(0);
		expect(await evaluate<string[]>(inboxRows)).not.toContain(key('Q-1'));
		expect(await evaluate<string[]>(barTitles)).toEqual([]);
		await evaluate(`window.reply('${how}')`);
		await until(`(document.querySelector('.toasts')?.innerText ?? '').includes(${JSON.stringify(toast)})`, 'the reason in a toast');
		expect(await badge(project)).toBe(1);
		expect(await evaluate<number>(TOTAL)).toBe(1);
		expect(await evaluate<string[]>(inboxRows)).toContain(key('Q-1'));
		expect(await evaluate<string[]>(barTitles)).toEqual(['▲ 待決：Q-1題']);
		if (bar) expect(await evaluate<string>(BAR)).toContain(bar);
		else expect(await evaluate<number>(`document.querySelectorAll('.questions .question .problem').length`)).toBe(0);
		expect(await evaluate<string>(`${cardOf(key('Q-1'))}.querySelector('label.field:last-of-type textarea').value`)).toBe('我的備註');
		expect(await evaluate<boolean>(`!!${cardOf(key('Q-1'))}.querySelector('form.answer button.primary:not(:disabled)')`)).toBe(true);
		await shot(browser!.tab, `hide-refused-${how}`);
	}, 60_000);
}

test.skipIf(!CHROME)('the fake takes only the board\'s own /api/answers; any other address goes to the original fetch', async () => {
	await open('hide-addr', ['Q-1']);
	// The original fetch is a spy that never reaches the network, so an other-origin address is only observed.
	await evaluate(`(() => {
		window.handedOff = [];
		window.fetch = async (input) => { window.handedOff.push(new URL(input instanceof Request ? input.url : String(input), location.href).href); return new Response('handed-off', { status: 202 }); };
	})()`);
	await holdAnswer();
	const body = JSON.stringify({ controllerId: 'c', questionId: 'Q-1', revision: 1, sectionSha256: 'a', select: [1], text: '', note: '' });
	const outcome = await evaluate<{ other: string[]; own: string }>(`(async () => {
		const other = [];
		for (const address of ${JSON.stringify(OTHER_ADDRESSES)}) {
			const response = await window.fetch(address, { method: 'POST', body: ${JSON.stringify(body)} });
			other.push(response.status + ':' + await response.text());
		}
		// The board's own endpoint is held by the fake, not handed on.
		const own = await Promise.race([window.fetch('/api/answers', { method: 'POST', body: ${JSON.stringify(body)} }).then(() => 'answered'), new Promise((resolve) => setTimeout(() => resolve('held'), 300))]);
		return { other, own };
	})()`);
	expect(outcome.other).toEqual(OTHER_ADDRESSES.map(() => '202:handed-off'));
	expect(outcome.own).toBe('held');
	// The page's own background requests pass through the spy too; only the answer addresses matter here.
	const handedOff = (await evaluate<string[]>(`window.handedOff`)).filter((href) => href.includes('/api/answers'));
	expect(handedOff).toEqual([`${fixture.url}/api/answers-typo`, `${fixture.url}/api/answers/notify`, 'https://other.example/api/answers']);
}, 60_000);
