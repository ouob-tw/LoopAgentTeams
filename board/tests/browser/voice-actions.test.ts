// What the voice assistant did, as the 語音 tab shows it (#1121): each result told by a word and an
// icon, with long targets and contents whole, at a phone's and a computer's width in both themes.
// With LAT_BOARD_SHOTS each is photographed.
import { afterEach, expect, test } from 'bun:test';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { launchChrome, shot, type Browser } from '../browser.ts';
import { question, until, type Fixture } from '../harness.ts';
import { begin, setVoice, step, voiceBoard, voiceLog } from '../voice-call-fixture.ts';

const fixtures: Fixture[] = [];
const browsers: Browser[] = [];
afterEach(async () => {
	for (const browser of browsers.splice(0)) await browser.close();
	await Promise.all(fixtures.splice(0).map((fixture) => fixture.cleanup()));
});

const LONG_TITLE = '海報的下載按鈕要放在預覽圖的下面，還是固定在手機畫面的最底部，讓使用者捲動時也看得到？';
const LONG_TEXT = '先不要合併，等我晚上看過手機和電腦兩種寬度的畫面再說；另外請把 https://example.test/a-very-long-address-without-any-break/0123456789012345678901234567890123456789 的內容也整理進去。';
const PANEL = `document.querySelector('.detail [role=tabpanel]:not([hidden]) .voice')`;
const ACTIONS = `[...${PANEL}.querySelectorAll('.action')]`;

for (const [width, theme] of [[390, 'light'], [390, 'dark'], [1280, 'light'], [1280, 'dark']] as const) {
	test(`each result of an action, ${width} ${theme}: told in words, nothing cut off, no dialog`, async () => {
		const { fixture, cookie } = await voiceBoard(fixtures, { LAT_BOARD_VOICE_CALL_TOOL_SECONDS: '4' });
		const [poster, shop] = fixture.listed();
		fixture.setHelper({ output: { controllers: [{ ...poster, questions: [question({ id: 'Q-9', title: LONG_TITLE })] }, shop] }, notifyFails: 'hcom is down' });
		await fixture.refresh(cookie);
		writeFileSync(join(fixture.dir, 'inject.json'), JSON.stringify({ kilo: { sleepMs: 8_000 } }));
		const send = (target: string, text: string) => ({ name: 'send_message', args: { target, text } });
		setVoice(fixture, {
			turns: {
				兩件: { tools: [send('bure', LONG_TEXT), { name: 'board_operate', args: { operation: 'PUT /api/usage-style', body: { style: 'compact' } } }], reply: '兩件都做好了。' },
				海報: { tools: [{ name: 'board_status' }, { name: 'answer_question', args: { controller_id: 's-poster', question_id: 'Q-9', revision: 1, text: '固定在最底部' } }], reply: '答案記下了，但還沒通知到主控。' },
				推播: { tools: [{ name: 'board_operate', args: { operation: 'DELETE /api/push/subscription' } }], reply: '這要請你自己在看板上處理。' },
				商店: { tools: [send('kilo', '請先整理測試結果')], reply: '還不知道有沒有傳到。' }
			}
		});
		const browser = await launchChrome({ scripts: [`localStorage.setItem('lat-board-theme', '${theme}')`] });
		browsers.push(browser);
		const { tab } = browser;
		const [name, value] = cookie.split('=');
		await tab.send('Network.setCookie', { name, value, url: fixture.url });
		await tab.send('Emulation.setDeviceMetricsOverride', { width, height: width < 760 ? 1500 : 1100, deviceScaleFactor: 1, mobile: width < 760 });
		await tab.send('Page.navigate', { url: `${fixture.url}/?controller=s-poster` });
		await tab.boardStarted();
		const strip = `[...document.querySelectorAll('.detail [role=tab]')].find((tab) => tab.firstChild.textContent.trim() === '語音')`;
		await tab.until(`!!${strip}`, 'the tabs');
		await tab.eval(`${strip}.click()`);
		await begin(fixture, cookie);

		const states = (list: string[]) => tab.until(`JSON.stringify(${ACTIONS}.map((line) => line.dataset.state)) === '${JSON.stringify(list)}'`, list.join(), 12_000);
		const look = async (which: string) => {
			const bad = await tab.eval<string[]>(`(() => {
				const bad = [];
				if (document.documentElement.scrollWidth > innerWidth) bad.push('the page scrolls sideways');
				if (document.querySelector('dialog[open], [role=dialog], [role=alertdialog]')) bad.push('a dialog');
				for (const element of ${PANEL}.querySelectorAll('p, .action')) {
					const box = element.getBoundingClientRect();
					if (box.left < 0 || box.right > innerWidth + 0.5 || element.scrollWidth > element.clientWidth + 1) bad.push('cut off: ' + element.innerText);
				}
				return bad;
			})()`);
			expect(bad).toEqual([]);
			await shot(tab, `action-${which}-${width}-${theme}`);
		};
		step(fixture, { said: 'user', text: '兩件事：跟 bure 說先不要合併，用量列改精簡' });
		await states(['done', 'done']);
		await tab.until(`${PANEL}.innerText.includes('兩件都做好了')`, 'the reply', 12_000);
		step(fixture, { said: 'user', text: '海報那題，固定在最底部' });
		await states(['done', 'done', 'partly']);
		await tab.until(`${PANEL}.innerText.includes('答案記下了')`, 'the reply', 12_000);
		step(fixture, { said: 'user', text: '幫我關掉推播' });
		await states(['done', 'done', 'partly', 'failed']);
		await tab.until(`${PANEL}.innerText.includes('這要請你自己')`, 'the reply', 12_000);
		step(fixture, { said: 'user', text: '跟商店說先整理測試結果' });
		await states(['done', 'done', 'partly', 'failed', 'doing']);
		// Another device's call here, so the row does not word what it does.
		await tab.until(`${PANEL}.querySelector('.bar').dataset.phase === 'acting'`, 'acting');
		await look('doing');
		await states(['done', 'done', 'partly', 'failed', 'unknown']);
		await tab.until(`${PANEL}.innerText.includes('還不知道有沒有')`, 'the reply', 12_000);
		await look('all');
		const words = await tab.eval<string[]>(`${ACTIONS}.map((line) => line.innerText)`);
		for (const [i, word] of ['完成', '完成', '部分完成', '沒做成', '結果不明'].entries()) expect(words[i]).toStartWith(word);
		expect(words[0]).toContain(LONG_TEXT);
		expect(words[2]).toContain(LONG_TITLE);
		expect(words[3]).toContain('要你自己在看板上處理');
	}, 60_000);
}

for (const width of [390, 1280]) {
	test(`a question that changed in the talk is not answered, and its line opens the question's card, ${width}`, async () => {
		const read = { name: 'board_status' };
		const { fixture, cookie } = await voiceBoard(fixtures);
		setVoice(fixture, { turns: { 哪些: { tools: [read] }, 選: { tools: [read, { name: 'answer_question', args: { controller_id: 's-poster', question_id: 'Q-1', revision: 2, options: ['A'] } }], reply: '這一題剛才改過，請到看板上回答。' } } });
		const browser = await launchChrome();
		browsers.push(browser);
		const { tab } = browser;
		const [name, value] = cookie.split('=');
		await tab.send('Network.setCookie', { name, value, url: fixture.url });
		await tab.send('Emulation.setDeviceMetricsOverride', { width, height: 900, deviceScaleFactor: 1, mobile: width < 760 });
		// The call is on another controller's page than the question's.
		await tab.send('Page.navigate', { url: `${fixture.url}/?controller=s-shop` });
		await tab.boardStarted();
		const strip = `[...document.querySelectorAll('.detail [role=tab]')].find((tab) => tab.firstChild.textContent.trim() === '語音')`;
		await tab.until(`!!${strip}`, 'the tabs');
		await tab.eval(`${strip}.click()`);
		await begin(fixture, cookie);
		step(fixture, { said: 'user', text: '有哪些題' });
		await until(() => voiceLog(fixture).filter((entry) => entry.tool).length === 1, 8_000, 'the first reading');
		fixture.list(fixture.listed().map((controller) => ({ ...controller, questions: controller.questions.map((entry) => (controller.session_id === 's-poster' && entry.id === 'Q-1' ? { ...entry, revision: 2, title: '要不要刪除備份？', section_sha256: 'b'.repeat(64) } : entry)) })));
		await fixture.refresh(cookie);
		step(fixture, { said: 'user', text: '第一題選 A' });
		await tab.until(`${ACTIONS}[0]?.innerText.includes('這一題剛才改過，沒有送出；請到看板上回答')`, 'the line', 12_000);
		await shot(tab, `action-changed-${width}`);
		await tab.eval(`${ACTIONS}[0].querySelector('[data-action=answer]').click()`);
		await tab.until(`[...document.querySelectorAll('[data-content]')].some((card) => card.dataset.content.includes('Q-1') && card.innerText.includes('要不要刪除備份？') && card.getClientRects().length)`, 'the card');
		expect(tab.errors).toEqual([]);
		expect(fixture.helperArgs('answer')).toEqual([]);
	}, 60_000);
}
