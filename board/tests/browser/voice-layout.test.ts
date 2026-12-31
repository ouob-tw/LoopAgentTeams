// The 語音 tab's layout while a call is on (#1136): the call's row in place of the command line, the
// loading view, the conversation filling the column, the collapsed header, the call on another
// device and a wave that does not move while nothing is heard. With LAT_BOARD_SHOTS each state is
// photographed at a phone's and a computer's width, light and dark.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test';
import { startFixture, type Fixture } from '../harness.ts';
import { launchChrome, shot, type Browser, type Tab } from '../browser.ts';
import { begin, setVoice, step, voiceBoard } from '../voice-call-fixture.ts';

let fixture: Fixture;
let cookie: string;
const fixtures: Fixture[] = [];
const browsers: Browser[] = [];

/** A microphone and a connection that connect to nothing: `slowMic` waits for `answerMic()`,
 *  `noMic` refuses, `neverConnects` stays connecting, `callState` changes the connection's. */
const FAKE_CALL = `(() => {
	window.tracks = [];
	Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { addEventListener() {}, enumerateDevices: async () => [], getUserMedia: async () => {
		if (window.slowMic) await new Promise((resolve) => (window.answerMic = resolve));
		if (window.noMic) throw new DOMException('no', 'NotAllowedError');
		const track = { kind: 'audio', enabled: true, live: true, stop() { this.live = false; } };
		tracks.push(track);
		return { getTracks: () => [track], getAudioTracks: () => [track] };
	} } });
	// What the browser says of the microphone permission: \`micPermission\`, or nothing with 'unsupported'.
	Object.defineProperty(navigator, 'permissions', { configurable: true, value: { query: async () => {
		if (window.micPermission === 'unsupported') throw new TypeError('no such permission');
		return { state: window.micPermission ?? 'prompt' };
	} } });
	// \`offline\`: the call's requests do not reach the board, which keeps its own view of the call.
	const fetch = window.fetch;
	window.fetch = (input, init) => (window.offline && String(input).includes('/api/voice-call') ? Promise.reject(new TypeError('offline')) : fetch(input, init));
	window.RTCPeerConnection = class {
		connectionState = 'new';
		iceGatheringState = 'complete';
		constructor() { window.peer = this; window.callState = (state) => { this.connectionState = state; this.onconnectionstatechange?.(); }; }
		addTrack() {}
		hearVoice() { this.ontrack({ streams: [{}] }); }
		createDataChannel() { return {}; }
		async createOffer() { return { type: 'offer', sdp: 'v=0\\r\\nfake-offer' }; }
		async setLocalDescription(description) { this.localDescription = description; }
		async setRemoteDescription() { if (!window.neverConnects) setTimeout(() => callState('connected'), 20); }
		close() { this.connectionState = 'closed'; }
	};
	// A voiced sound as loud as \`micLevel\` and \`voiceLevel\` say, the microphone listened to first;
	// \`clicking\` puts a key's click in the microphone instead.
	let analysers = 0;
	window.AudioContext = class {
		sampleRate = 48000;
		resume = async () => {};
		close = async () => {};
		createMediaStreamSource() { return { connect() {} }; }
		createAnalyser() {
			const which = analysers++ % 2 ? 'voiceLevel' : 'micLevel';
			return { fftSize: 0, getFloatTimeDomainData: (samples) => {
				// \`blip\`: that many of the microphone's next readings are voiced, as a key's can be.
				const blip = which === 'micLevel' && window.blip > 0 && window.blip--;
				for (let i = 0; i < samples.length; i++) {
					const phase = 2 * Math.PI * 180 * i / 48000;
					samples[i] = which === 'micLevel' && window.clicking
						? (i >= samples.length - 144 ? 0.8 * Math.sin(i * i) : 0)
						: (blip ? 0.1 : window[which] ?? 0) * (Math.sin(phase) + 0.5 * Math.sin(2 * phase) + 0.35 * Math.sin(3 * phase));
				}
			} };
		}
	};
	window.Audio = class { muted = false; play = async () => {}; pause() {} };
})()`;

beforeAll(async () => {
	({ fixture, cookie } = await voiceBoard(fixtures));
});
afterEach(async () => {
	for (const browser of browsers.splice(0)) await browser.close();
});
afterAll(async () => {
	for (const each of fixtures) await each.cleanup();
});

const tabButton = (label: string) => `[...document.querySelectorAll('.detail [role=tab]')].find((tab) => tab.firstChild.textContent.trim() === '${label}')`;
const PANEL = `document.querySelector('.detail [role=tabpanel]:not([hidden]) .voice')`;
const button = (action: string) => `${PANEL}?.querySelector('[data-action="${action}"]')`;
const status = (text: string) => `${PANEL}?.querySelector('.status')?.innerText === '${text}'`;
/** Whether an element takes room on the screen. */
const shown = (selector: string) => `[...document.querySelectorAll('${selector}')].some((element) => element.getClientRects().length > 0)`;

type Theme = 'light' | 'dark';
async function open(width = 1440, theme: Theme = 'light', place = 'controller=s-poster'): Promise<Tab> {
	const browser = await launchChrome({ scripts: [`localStorage.setItem('lat-board-theme', '${theme}')`, FAKE_CALL] });
	browsers.push(browser);
	const { tab } = browser;
	const [name, value] = (await fixture.login(`voice-layout-${width}-${theme}`)).split('=');
	await tab.send('Network.setCookie', { name, value, url: fixture.url });
	await tab.send('Emulation.setDeviceMetricsOverride', { width, height: width < 760 ? 844 : 900, deviceScaleFactor: 1, mobile: width < 760 });
	await tab.send('Page.navigate', { url: `${fixture.url}/?${place}` });
	await tab.boardStarted();
	await tab.until(`!!${tabButton('語音')}`, 'the tabs');
	return tab;
}
const openVoice = async (tab: Tab) => {
	await tab.eval(`${tabButton('語音')}.click()`);
	await tab.until(`!!${PANEL}`, 'the panel');
};
const start = async (tab: Tab) => {
	await tab.until(`!!${button('start')}`, 'the start button');
	await tab.eval(`${button('start')}.click()`);
};
const talk = async (tab: Tab) => {
	await start(tab);
	await tab.until(status('在聽你說'), 'the call');
};
/** Whether the conversation's scroll is at its end. */
const AT_END = `(() => { const box = ${PANEL}.querySelector('.talk'); return box.scrollHeight - box.scrollTop - box.clientHeight < 2; })()`;
/** The call's row whole on screen at the bottom of the window, nothing cut off or too small. */
const sound = async (tab: Tab, width: number) => {
	const found = await tab.eval<string[]>(`(() => {
		const bad = [];
		if (document.documentElement.scrollWidth > innerWidth) bad.push('the page scrolls sideways');
		const bar = ${PANEL}.querySelector('.bar');
		if (bar) {
			const box = bar.getBoundingClientRect();
			if (box.bottom > innerHeight + 0.5 || box.bottom < innerHeight - 8) bad.push('the call row ends at ' + box.bottom + ' of ' + innerHeight);
		}
		for (const element of ${PANEL}.querySelectorAll('p, button, .status')) {
			const box = element.getBoundingClientRect();
			if (box.width === 0) continue;
			if (box.left < 0 || box.right > innerWidth + 0.5 || element.scrollWidth > element.clientWidth + 1) bad.push('cut off: ' + element.innerText);
			if (element.tagName === 'BUTTON' && (box.height < 44 || box.width < 44)) bad.push('small: ' + element.innerText);
			if (element.tagName !== 'BUTTON' && parseFloat(getComputedStyle(element).fontSize) < 16) bad.push('small text: ' + element.innerText);
		}
		return bad;
	})()`);
	expect([width, found]).toEqual([width, []]);
};

test('the call row takes the command line’s place, and typed text and files are there after every switch', async () => {
	setVoice(fixture, {});
	const tab = await open();
	await openVoice(tab);
	expect(await tab.eval(shown('.dock .cmd'))).toBe(true);
	await tab.eval(`(() => {
		const box = document.querySelector('.dock .cmd textarea');
		box.value = '還沒送出的話';
		box.dispatchEvent(new Event('input', { bubbles: true }));
		const files = new DataTransfer();
		files.items.add(new File(['abc'], 'note.txt', { type: 'text/plain' }));
		const input = document.querySelector('.dock .cmd input[type=file]');
		input.files = files.files;
		input.dispatchEvent(new Event('change', { bubbles: true }));
	})()`);
	await tab.until(`document.querySelector('.dock .cmd').innerText.includes('note.txt')`, 'the attachment');
	const kept = `[document.querySelector('.dock .cmd textarea').value, document.querySelector('.dock .cmd').innerText.includes('note.txt')]`;

	await talk(tab);
	expect(await tab.eval(shown('.dock .cmd'))).toBe(false);
	expect(await tab.eval(shown('.detail .profile'))).toBe(false);
	await tab.eval(`${tabButton('對話紀錄')}.click()`);
	await tab.until(shown('.dock .cmd'), 'the command line back on another tab');
	expect(await tab.eval(kept)).toEqual(['還沒送出的話', true]);
	expect(await tab.eval(shown('.detail .profile'))).toBe(true);
	await openVoice(tab);
	expect(await tab.eval(shown('.dock .cmd'))).toBe(false);
	await tab.eval(`${button('end')}.click()`);
	await tab.until(shown('.dock .cmd'), 'the command line after the end');
	expect(await tab.eval(kept)).toEqual(['還沒送出的話', true]);
	expect(tab.errors).toEqual([]);
}, 60_000);

test('the title keeps an entry to a waiting question', async () => {
	setVoice(fixture, {});
	const tab = await open();
	await openVoice(tab);
	await talk(tab);
	const entry = `document.querySelector('.detail .voice-head button')`;
	expect(await tab.eval(`${entry}.innerText`)).toContain('2 題待決');
	await tab.eval(`${entry}.click()`);
	await tab.until(`new URLSearchParams(location.search).has('item')`, 'the question opened');
	expect(tab.errors).toEqual([]);
}, 60_000);

test('on a phone the waiting question sits in the header row, the tabs right under it with their mark in sight', async () => {
	setVoice(fixture, {});
	const tab = await open(390);
	await openVoice(tab);
	await talk(tab);
	const entry = `document.querySelector('.detail .topbar .voice-waiting')`;
	await tab.until(`!!${entry}`, 'the entry in the header');
	expect(await tab.eval(`${entry}.innerText.trim()`)).toBe('2 題待決');
	expect(await tab.eval<number>(`document.querySelector('.detail .tabbar').getBoundingClientRect().top - document.querySelector('.detail .topbar').getBoundingClientRect().bottom`)).toBeLessThan(10);
	// No scrollbar lies over the open tab's mark.
	expect(await tab.eval(`(() => { const strip = document.querySelector('.detail [role=tablist]'); return strip.offsetHeight - strip.clientHeight; })()`)).toBe(0);
	await sound(tab, 390);
	await tab.eval(`${entry}.click()`);
	await tab.until(`new URLSearchParams(location.search).has('item')`, 'the question opened');
	expect(tab.errors).toEqual([]);
}, 60_000);

test('loading from the press until it can talk; a failed try says why and can be retried', async () => {
	setVoice(fixture, {});
	const tab = await open();
	await openVoice(tab);
	await tab.eval(`window.neverConnects = true; window.slowMic = true`);
	await start(tab);
	await tab.until(`!!${PANEL}.querySelector('.loading') && ${status('連線中')}`, 'the loading view');
	await tab.until(`${PANEL}.querySelector('.loading').innerText.includes('允許')`, 'told to allow the microphone');
	await tab.eval(`window.slowMic = false; answerMic()`);
	await tab.until(`!${PANEL}.querySelector('.loading').innerText.includes('允許') && !!window.peer?.localDescription`, 'connecting');
	await tab.eval(`window.neverConnects = false; callState('connected')`);
	await tab.until(`!${PANEL}.querySelector('.loading') && ${status('在聽你說')}`, 'ready');
	await tab.eval(`${button('end')}.click(); window.noMic = true`);
	await start(tab);
	await tab.until(`${PANEL}.querySelector('[role=alert]')?.innerText.includes('沒有麥克風權限') && ${button('start')}?.innerText.trim() === '重試'`, 'the reason');
	expect(tab.errors).toEqual([]);
}, 60_000);

test('the conversation ends at the call row, follows new lines, and stays where the user reads', async () => {
	setVoice(fixture, {});
	const tab = await open(390);
	await openVoice(tab);
	await talk(tab);
	step(fixture, { said: 'user', text: '第一句' });
	await tab.until(`${PANEL}.innerText.includes('第一句')`, 'the first line');
	const gap = `(() => { const lines = ${PANEL}.querySelector('.lines').getBoundingClientRect(); return ${PANEL}.querySelector('.bar').getBoundingClientRect().top - lines.bottom; })()`;
	expect(await tab.eval<number>(gap)).toBeLessThan(40);
	const long = (n: number) => ({ said: n % 2 ? 'assistant' : 'user', text: `第 ${n} 句。${'很長的一段話，'.repeat(12)}` });
	step(fixture, ...Array.from({ length: 8 }, (_, n) => long(n + 2)));
	await tab.until(`${PANEL}.innerText.includes('第 9 句')`, 'a long conversation');
	await tab.until(AT_END, 'the newest line in view');
	await sound(tab, 390);
	await tab.eval(`(() => { const box = ${PANEL}.querySelector('.talk'); box.scrollTop = 0; box.dispatchEvent(new Event('scroll')); })()`);
	step(fixture, long(10));
	await tab.until(`${PANEL}.innerText.includes('第 10 句')`, 'one more');
	expect(await tab.eval(`${PANEL}.querySelector('.talk').scrollTop`)).toBe(0);
	// The keyboard up on a phone: a shorter window keeps the row at its bottom.
	await tab.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 460, deviceScaleFactor: 1, mobile: true });
	await sound(tab, 390);
	await tab.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
	await tab.eval(`(() => { const box = ${PANEL}.querySelector('.talk'); box.scrollTop = box.scrollHeight; box.dispatchEvent(new Event('scroll')); })()`);
	await tab.eval(`${button('end')}.click()`);
	// After the call the page is back to normal, with the newest line still in sight above the command line.
	await tab.until(`(() => { const last = ${PANEL}.querySelector('.lines > :last-child').getBoundingClientRect(); return last.bottom > 0 && last.bottom <= document.querySelector('.dock').getBoundingClientRect().top; })()`, 'the newest line after the end');
	expect(tab.errors).toEqual([]);
}, 60_000);

test('a wave heard nothing does not move, the call’s own and the tab’s', async () => {
	setVoice(fixture, {});
	const tab = await open();
	await openVoice(tab);
	await talk(tab);
	const heights = `[...document.querySelectorAll('.wave i')].map((bar) => bar.getBoundingClientRect().height)`;
	const before = await tab.eval<number[]>(heights);
	await Bun.sleep(700);
	expect(await tab.eval<number[]>(heights)).toEqual(before);
	expect(await tab.eval(`document.getAnimations().filter((animation) => animation.effect.target.closest('.wave')).length`)).toBe(0);
	await tab.eval(`${button('end')}.click()`);
}, 60_000);

test('the wave rises with the user’s voice and the assistant’s, not with typing or while muted', async () => {
	setVoice(fixture, {});
	const tab = await open();
	await openVoice(tab);
	await talk(tab);
	const tall = `Math.max(...[...${PANEL}.querySelectorAll('.bar .wave i')].map((bar) => bar.getBoundingClientRect().height))`;
	const tabTall = `Math.max(...[...${tabButton('語音')}.querySelectorAll('.wave i')].map((bar) => bar.getBoundingClientRect().height))`;
	await tab.eval(`peer.hearVoice()`);
	await Bun.sleep(200);
	const flat = await tab.eval<number>(tall);
	const flatTab = await tab.eval<number>(tabTall);
	await tab.eval(`window.micLevel = 0.05`);
	await tab.until(`${tall} > ${flat} + 4 && ${tabTall} > ${flatTab}`, 'the wave up with the user');
	const quiet = await tab.eval<number>(tall);
	await tab.eval(`window.micLevel = 0.2`);
	await tab.until(`${tall} > ${quiet} + 4`, 'higher when louder');
	await tab.eval(`window.micLevel = 0; window.clicking = true`);
	await Bun.sleep(400);
	expect(await tab.eval<number>(tall)).toBe(flat);
	await tab.eval(`window.clicking = false; window.voiceLevel = 0.1`);
	await tab.until(`${tall} > ${flat} + 4`, 'the wave up with the assistant');
	await tab.eval(`${button('mute')}.click(); window.micLevel = 0.2`);
	await Bun.sleep(400);
	expect(await tab.eval<number>(tall)).toBe(flat);
	await tab.eval(`${button('end')}.click()`);
	expect(tab.errors).toEqual([]);
}, 60_000);

test('a key in a pause right after speech does not lift the wave', async () => {
	setVoice(fixture, {});
	const tab = await open();
	await openVoice(tab);
	await talk(tab);
	await tab.eval(`peer.hearVoice(); window.micLevel = 0.1`);
	await Bun.sleep(300);
	// The height the wave is given, every 10 ms from the last voiced sound: a silence, then a click.
	const seen = await tab.eval<number[]>(`new Promise((resolve) => {
		const seen = [];
		const height = () => Math.max(...[...${PANEL}.querySelectorAll('.bar .wave i')].map((bar) => Number(bar.style.transform.match(/[0-9.]+/)[0])));
		window.micLevel = 0;
		const sampling = setInterval(() => seen.push(height()), 10);
		setTimeout(() => (window.clicking = true), 70);
		setTimeout(() => { clearInterval(sampling); resolve(seen); }, 400);
	})`);
	expect(seen.filter((height, n) => n > 0 && height > seen[n - 1] + 0.001)).toEqual([]);
	expect(seen.at(-1)).toBeLessThan(0.29);
	await tab.eval(`${button('end')}.click()`);
}, 60_000);

test('one voiced reading alone does not lift the wave', async () => {
	setVoice(fixture, {});
	const tab = await open();
	await openVoice(tab);
	await talk(tab);
	await tab.eval(`peer.hearVoice()`);
	await Bun.sleep(200);
	const seen = await tab.eval<number[]>(`new Promise((resolve) => {
		const seen = [];
		const height = () => Math.max(...[...${PANEL}.querySelectorAll('.bar .wave i')].map((bar) => Number(bar.style.transform.match(/[0-9.]+/)[0])));
		window.blip = 1;
		const sampling = setInterval(() => seen.push(height()), 10);
		setTimeout(() => { clearInterval(sampling); resolve(seen); }, 300);
	})`);
	expect(await tab.eval(`window.blip`)).toBe(0);
	expect(Math.max(...seen)).toBeLessThan(0.29);
	await tab.eval(`${button('end')}.click()`);
}, 60_000);

test('taking another device’s call over that fails says why and can be retried', async () => {
	setVoice(fixture, {});
	const tab = await open();
	await openVoice(tab);
	await begin(fixture, cookie);
	await tab.until(status('另一台裝置通話中'), 'the other call');
	await tab.eval(`window.noMic = true; ${button('start')}.click()`);
	await tab.until(`${PANEL}.querySelector('[role=alert]')?.innerText.includes('沒有麥克風權限') && ${button('start')}?.innerText.trim() === '重試'`, 'the reason');
	await shot(tab, 'takeover-failed-390-light', { phone: true });
	await sound(tab, 390);
	await tab.eval(`window.noMic = false; ${button('start')}.click()`);
	await tab.until(`${status('在聽你說')} && !${PANEL}.querySelector('[role=alert]')`, 'taken over');
	await tab.eval(`${button('end')}.click()`);
}, 60_000);

test('this device’s own call lost offline is shown as lost, not as another device’s', async () => {
	setVoice(fixture, {});
	const tab = await open();
	await openVoice(tab);
	await talk(tab);
	await tab.eval(`window.offline = true; callState('failed')`);
	await tab.until(`${PANEL}.querySelector('[role=alert]')?.innerText.includes('已斷線') && ${button('start')}?.innerText.trim() === '重新連線'`, 'lost, with a retry');
	await Bun.sleep(500);
	expect(await tab.eval(`${PANEL}.innerText.includes('另一台裝置通話中')`)).toBe(false);
	await tab.eval(`window.offline = false; ${button('start')}.click()`);
	await tab.until(status('在聽你說'), 'connected again');
	await tab.eval(`${button('end')}.click()`);
}, 60_000);

test('the loading view asks to allow the microphone only when the browser is asking', async () => {
	setVoice(fixture, {});
	const tab = await open();
	await openVoice(tab);
	const loading = `${PANEL}.querySelector('.loading')?.innerText`;
	for (const [state, told] of [['granted', '正在接通語音'], ['unsupported', '等待麥克風，如有詢問請按「允許」'], ['prompt', '請按「允許」使用麥克風']] as const) {
		await tab.eval(`window.micPermission = '${state}'; window.slowMic = true`);
		await start(tab);
		await Bun.sleep(700);
		expect([state, await tab.eval(`${loading}?.trim()`)]).toEqual([state, told]);
		await tab.eval(`${button('end')}.click(); window.slowMic = false; answerMic()`);
	}
	expect(tab.errors).toEqual([]);
}, 60_000);

test('a call on another device is seen here and can be taken over', async () => {
	setVoice(fixture, {});
	const tab = await open();
	await openVoice(tab);
	await begin(fixture, cookie);
	await tab.until(`${status('另一台裝置通話中')} && !!${button('start')}`, 'the other call');
	expect(await tab.eval(`!!${PANEL}.querySelector('.bar .wave')`)).toBe(false);
	expect(await tab.eval(shown('.dock .cmd'))).toBe(false);
	await tab.eval(`${button('start')}.click()`);
	await tab.until(`${status('在聽你說')} && !!${button('end')}`, 'taken over');
	await tab.eval(`${button('end')}.click()`);
}, 60_000);

for (const [width, theme] of [[390, 'light'], [390, 'dark'], [1440, 'light'], [1440, 'dark']] as const) {
	test(`every state, ${width} ${theme}`, async () => {
		const look = async (tab: Tab, name: string) => {
			await sound(tab, width);
			await shot(tab, `${name}-${width}-${theme}`);
		};
		writeFileSync(join(fixture.dir, 'inject.json'), JSON.stringify({ kilo: { sleepMs: 4_000 } }));
		setVoice(fixture, { turns: { 哪幾個: { hang: true }, 先休息: { tools: [{ name: 'send_message', args: { target: 'kilo', text: '先休息' } }], reply: '已經傳給 kilo 了。' } } });
		const tab = await open(width, theme);
		await openVoice(tab);
		await look(tab, 'not-started');
		await tab.eval(`window.slowMic = true; window.neverConnects = true`);
		await start(tab);
		await tab.until(`!!${PANEL}.querySelector('.loading')`, 'loading');
		await look(tab, 'loading');
		await tab.until(`${PANEL}.querySelector('.loading').innerText.includes('允許')`, 'waiting for the microphone');
		await look(tab, 'permission');
		await tab.eval(`answerMic(); window.slowMic = false`);
		await tab.until(`!!window.peer?.localDescription`, 'the offer');
		await tab.eval(`window.neverConnects = false; callState('connected')`);
		await tab.until(status('在聽你說'), 'listening');
		await look(tab, 'listening');
		await tab.eval(`peer.hearVoice(); window.micLevel = 0.12`);
		await Bun.sleep(200);
		await look(tab, 'user-speaking');
		await tab.eval(`window.micLevel = 0`);
		step(fixture, { said: 'user', text: '看板現在有幾題在等我？' }, { said: 'assistant', text: '目前有三題在等你回答。' });
		await tab.until(`${PANEL}.innerText.includes('三題')`, 'a conversation');
		step(fixture, { said: 'user', text: '跟 kilo 說先休息' });
		await tab.until(status('在操作'), 'acting', 12_000);
		await look(tab, 'acting');
		await tab.until(`${PANEL}.innerText.includes('已經傳給 kilo')`, 'done', 12_000);
		step(fixture, { handoff: 'item_1', words: ['哪幾個'] }, { said: 'user', text: '順便說一下是哪幾個主控在等。' });
		await tab.until(status('在查看板'), 'checking');
		await look(tab, 'checking');
		step(fixture, { part: 'assistant', text: '現在有三題在等你，兩題是 bure 的，一題是 kilo 的。' });
		await tab.until(status('助理在說'), 'speaking');
		await look(tab, 'speaking');
		await tab.eval(`${button('mute')}.click()`);
		await tab.until(status('已靜音'), 'muted');
		await look(tab, 'muted');
		step(fixture, ...Array.from({ length: 8 }, (_, n) => ({ said: n % 2 ? 'assistant' : 'user', text: `第 ${n + 1} 句很長的對話。${'看板上的進度、待答題與主控狀態，'.repeat(3)}` })));
		await tab.until(`${PANEL}.innerText.includes('第 8 句')`, 'long');
		await look(tab, 'long');
		await tab.eval(`callState('failed')`);
		await tab.until(`${button('start')}?.innerText.trim() === '重新連線'`, 'lost');
		await shot(tab, `lost-${width}-${theme}`);
		await tab.eval(`${button('start')}.click()`);
		await tab.until(status('在聽你說'), 'back');
		await begin(fixture, cookie);
		await tab.until(status('另一台裝置通話中'), 'taken');
		await look(tab, 'other-device');
		await tab.eval(`${button('start')}.click()`);
		await tab.until(status('在聽你說'), 'taken back');
		await tab.eval(`${button('end')}.click()`);
		expect(tab.errors).toEqual([]);
	}, 90_000);
}

/** Where the banners, the header, the tabs and the call's row sit; `bad` names what is covered or out of place. */
const AT_TOP = (call: boolean) => `(() => {
	const box = (element) => element?.getClientRects().length ? element.getBoundingClientRect() : null;
	const hit = (element) => { const r = element.getBoundingClientRect(); return element.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)); };
	const bad = [];
	const bands = Math.max(0, ...[...document.querySelectorAll('.page > .test-band, .page > [data-preview-band]')].map((each) => each.getBoundingClientRect().bottom));
	const bar = document.querySelector('.detail .topbar');
	const head = box(bar);
	const strips = [...document.querySelectorAll('.pd-banner')].map(box).filter(Boolean);
	if (head && Math.abs(head.top - bands) > 1) bad.push('the header starts at ' + head.top + ', the banners end at ' + bands);
	for (const strip of strips) if (Math.abs(strip.top - head.bottom) > 1) bad.push('the pd strip starts at ' + strip.top + ', the header ends at ' + head.bottom);
	if (${call}) {
		const tabs = document.querySelector('.detail .tabbar').getBoundingClientRect();
		const covered = Math.max(bands, head?.bottom ?? 0, ...strips.map((each) => each.bottom));
		if (tabs.top < covered - 0.5) bad.push('the tabs start at ' + tabs.top + ', covered down to ' + covered);
		for (const tab of document.querySelectorAll('.detail [role=tab]')) if (tab.getAttribute('aria-selected') === 'true' && !hit(tab)) bad.push('the open tab cannot be pressed');
		const waiting = [...document.querySelectorAll('.detail .voice-waiting, .detail .voice-head button')].find(box);
		if (!waiting || !hit(waiting)) bad.push('the waiting question cannot be pressed');
		const row = ${PANEL}.querySelector('.bar')?.getBoundingClientRect();
		if (row && (row.bottom > innerHeight + 0.5 || row.bottom < innerHeight - 8)) bad.push('the call row ends at ' + row.bottom + ' of ' + innerHeight);
		for (const button of ${PANEL}.querySelectorAll('.bar button')) if (!hit(button)) bad.push('cannot be pressed: ' + button.getAttribute('aria-label'));
	}
	return bad;
})()`;

test('on a phone under banners the header stays right below them, the tabs in sight, in a call and after', async () => {
	const peer = mkdtempSync(join(tmpdir(), 'lat-board-voice-peer-'));
	const preview = await voiceBoard(fixtures, { LAT_BOARD_PREVIEW: '1', LAT_BOARD_PEER_STATE_DIR: peer, LAT_BOARD_PD_SECONDS: '1' });
	const issued = await preview.fixture.cli('test-login', '--label', 'qa', '--url', preview.fixture.url);
	const redeemed = await preview.fixture.fetch('/api/login/test', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: issued.stdout.match(/login\/test#(\S+)/)![1] }) });
	const testDevice = redeemed.headers.getSetCookie()[0]!.split(';')[0]!;
	const password = await preview.fixture.login('banner-preview');

	const cases = [
		{ name: 'none', board: fixture, session: await fixture.login('banner-none'), bands: 0, pd: false },
		{ name: 'preview', board: preview.fixture, session: password, bands: 1, pd: false },
		{ name: 'preview-test', board: preview.fixture, session: testDevice, bands: 2, pd: false },
		{ name: 'preview-test-pd', board: preview.fixture, session: testDevice, bands: 2, pd: true }
	];
	const problems: string[] = [];
	for (const { name, board, session, bands, pd } of cases) {
		for (const width of [390, 1440]) {
			setVoice(board, {});
			writeFileSync(join(board.dir, 'pd.json'), JSON.stringify({ pending: pd ? [{ id: 3, waiting: 5, caller: 'codex', item: 'npm token', item_id: 'i-3', fields: ['password'], argv: ['npm', 'publish'], cwd: '/srv' }] : [] }));
			const browser = await launchChrome({ scripts: [FAKE_CALL] });
			browsers.push(browser);
			const { tab } = browser;
			const [cookieName, value] = session.split('=');
			await tab.send('Network.setCookie', { name: cookieName, value, url: board.url });
			await tab.send('Emulation.setDeviceMetricsOverride', { width, height: width < 760 ? 844 : 900, deviceScaleFactor: 1, mobile: width < 760 });
			await tab.send('Page.navigate', { url: `${board.url}/?controller=s-poster` });
			await tab.boardStarted();
			await tab.until(`document.querySelectorAll('.page > .test-band, .page > [data-preview-band]').length === ${bands}`, `${bands} banners`);
			if (pd) {
				await tab.until(`!!document.querySelector('.inbox .pd .later')`, 'the pd window');
				await tab.eval(`document.querySelector('.inbox .pd .later').click()`);
				await tab.until(`!document.querySelector('.inbox .pd')`, 'folded');
				if (width < 760) await tab.until(shown('.pd-banner'), 'the pd strip');
			}
			await openVoice(tab);
			const look = async (phase: string, call = true) => {
				await shot(tab, `banner-${name}-${width}-${phase}`);
				for (const found of await tab.eval<string[]>(AT_TOP(call))) problems.push(`${name} ${width} ${phase}: ${found}`);
			};
			await tab.eval(`window.neverConnects = true`);
			await start(tab);
			await tab.until(`!!${PANEL}.querySelector('.loading') && !!window.peer?.localDescription`, 'loading');
			await look('loading');
			await tab.eval(`window.neverConnects = false; callState('connected')`);
			await tab.until(status('在聽你說'), 'listening');
			await look('listening');
			step(board, ...Array.from({ length: 8 }, (_, n) => ({ said: n % 2 ? 'assistant' : 'user', text: `${name}${width} 第 ${n + 1} 句。${'很長的一段話，'.repeat(12)}` })));
			await tab.until(`${PANEL}.innerText.includes('${name}${width} 第 8 句')`, 'a long conversation');
			await tab.until(AT_END, 'the newest line');
			await look('long');
			await tab.eval(`${button('end')}.click()`);
			await tab.until(`!document.querySelector('.page.voice-open')`, 'ended');
			await tab.eval(`window.scrollTo(0, 300)`);
			if (width < 760) await tab.until(`scrollY > 100`, 'the page scrolled');
			await look('ended', false);
			expect(tab.errors).toEqual([]);
			await browser.close();
			browsers.pop();
		}
	}
	rmSync(peer, { recursive: true, force: true });
	expect(problems).toEqual([]);
}, 180_000);

test('a close from the list’s card menu strikes the name kept above a call, and a refusal restores it', async () => {
	setVoice(fixture, {});
	const herdr = join(fixture.dir, 'herdr.json');
	writeFileSync(herdr, JSON.stringify({
		agents: [{ agent: 'claude', agent_session: { kind: 'id', value: 's-poster' }, agent_status: 'idle', cwd: '/home/someone/projects/poster', pane_id: 'wA:p-s-poster', tab_id: 'wA:t-s-poster', workspace_id: 'wA' }],
		workspaces: [{ workspace_id: 'wA', number: 1, label: 'Alpha' }],
		tabs: [{ tab_id: 'wA:t-s-poster', workspace_id: 'wA', label: '海報' }]
	}));
	try {
		await fixture.refresh(cookie);
		const tab = await open();
		await openVoice(tab);
		await talk(tab);
		// The close stays unanswered until `refuseClose()`.
		await tab.eval(`(() => { const send = window.fetch; window.fetch = (input, init) => String(input).endsWith('/api/agents/close') ? new Promise((resolve) => (window.refuseClose = () => resolve(new Response(JSON.stringify({ ok: false, reason: 'pane went away' }), { status: 409, headers: { 'content-type': 'application/json' } })))) : send(input, init); })()`);
		const struck = `[...document.querySelectorAll('.detail .voice-head :is(h2, .handle)')].map((node) => getComputedStyle(node).textDecorationLine.includes('line-through'))`;
		expect(await tab.eval(struck)).toEqual([false, false]);
		await tab.eval(`document.querySelector('[data-middle="agents"]').click()`);
		const card = `document.querySelector('.inbox [data-card$=":p-s-poster"]')`;
		await tab.until(`!!${card}`, 'the card');
		await tab.eval(`${card}.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 300, clientY: 200 }))`);
		await tab.until(`!!document.querySelector('.menu [data-action="close"]')`, 'the card menu');
		await tab.eval(`document.querySelector('.menu [data-action="close"]').click()`);
		await tab.until('!!window.refuseClose', 'the close under way');
		expect(await tab.eval(struck)).toEqual([true, true]);
		await shot(tab, 'closing-voice-head-1440');
		await tab.eval('window.refuseClose()');
		await tab.until(`(${struck}).every((each) => !each)`, 'the name restored');
		expect(tab.errors).toEqual([]);
	} finally {
		rmSync(herdr, { force: true });
		await fixture.refresh(cookie);
	}
}, 60_000);
