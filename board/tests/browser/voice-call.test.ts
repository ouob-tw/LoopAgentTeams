// The 語音 tab (#1120) in a real browser, with a fake Codex and a fake connection to it: where the
// tab is, a call going on while the page changes, mute, end, a recording during a call, every state
// at a phone's and a computer's width, and another device taking the call over. With LAT_BOARD_SHOTS
// each state is photographed in both widths and themes.
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test';
import { startFixture, until, type Fixture } from '../harness.ts';
import { launchChrome, shot, type Browser, type Tab } from '../browser.ts';
import { allGone, begin, listen, sent, setVoice, step } from '../voice-call-fixture.ts';

let fixture: Fixture;
let cookie: string;
const browsers: Browser[] = [];

/** A microphone and a WebRTC connection that connect to nothing. `callState(state)` changes the
 *  connection's, `voiceEvent(event)` is the voice's own message, `noMic` refuses the microphone and
 *  `slowMic` waits for `answerMic()`; `connectAfter` and `neverConnects` slow or stop the connecting. */
const FAKE_CALL = `(() => {
	window.tracks = [];
	Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { addEventListener() {}, enumerateDevices: async () => [], getUserMedia: async (wanted) => {
		window.micWanted = wanted;
		if (window.slowMic) await new Promise((resolve) => (window.answerMic = resolve));
		if (window.noMic) throw new DOMException('no', 'NotAllowedError');
		const track = { kind: 'audio', enabled: true, live: true, stop() { this.live = false; } };
		tracks.push(track);
		return { getTracks: () => [track], getAudioTracks: () => [track] };
	} } });
	window.RTCPeerConnection = class {
		connectionState = 'new';
		iceGatheringState = 'complete';
		constructor() { window.peer = this; window.callState = (state) => { this.connectionState = state; this.onconnectionstatechange?.(); }; }
		addTrack() {}
		hearVoice() { this.ontrack({ streams: [{}] }); }
		createDataChannel() { const channel = {}; window.voiceEvent = (event) => channel.onmessage({ data: JSON.stringify(event) }); return channel; }
		async createOffer() { return { type: 'offer', sdp: 'v=0\\r\\nfake-offer' }; }
		async setLocalDescription(description) { this.localDescription = description; }
		async setRemoteDescription(description) { this.answer = description.sdp; if (!window.neverConnects) setTimeout(() => callState('connected'), window.connectAfter ?? 20); }
		close() { this.connectionState = 'closed'; }
	};
	// Levels as set in \`micLevel\` and \`voiceLevel\`: the microphone is listened to first.
	let analysers = 0;
	window.AudioContext = class {
		sampleRate = 48000;
		resume = async () => {};
		close = async () => {};
		createMediaStreamSource() { return { connect() {} }; }
		createAnalyser() {
			const which = analysers++ % 2 ? 'voiceLevel' : 'micLevel';
			const contextRate = this.sampleRate;
			return { fftSize: 0, getFloatTimeDomainData(samples) {
				for (let i = 0; i < samples.length; i++) {
					const phase = 2 * Math.PI * 180 * i / contextRate;
					samples[i] = which === 'micLevel' && window.clicking
						? (i >= samples.length - contextRate * 0.003 ? 0.8 * Math.sin(i * i) : 0)
						: (window[which] ?? 0) * (Math.sin(phase) + 0.5 * Math.sin(2 * phase) + 0.35 * Math.sin(3 * phase));
				}
			} };
		}
	};
	window.Audio = class { muted = false; play = async () => {}; pause() {} constructor() { window.speaker = this; } };
	window.MediaRecorder = class { mimeType = 'audio/webm'; start() {} stop() { this.ondataavailable?.({ data: new Blob(['x']) }); this.onstop?.(); } };
	const fetch = window.fetch;
	window.fetch = async (input, init) => {
		if (window.slowStart && String(input).endsWith('/api/voice-call')) await new Promise((resolve) => (window.answerStart = resolve));
		return String(input).endsWith('/api/voice') ? Promise.resolve(new Response(JSON.stringify({ text: '紫色' }), { headers: { 'content-type': 'application/json' } })) : fetch(input, init);
	};
})()`;

beforeAll(async () => {
	fixture = await startFixture();
	const poster = fixture.bound('poster', 'lagu-lat-bure', { session_id: 's-poster' });
	fixture.list([poster]);
	writeFileSync(
		join(fixture.dir, 'herdr.json'),
		JSON.stringify({
			agents: [{ agent: 'claude', agent_session: { kind: 'id', value: 's-kilo' }, agent_status: 'idle', cwd: '/home/someone/projects/shop', pane_id: 'wA:p1', tab_id: 'wA:t1', workspace_id: 'wA' }],
			panes: [{ pane_id: 'wA:p1', workspace_id: 'wA', cwd: '/home/someone/projects/shop', tab_id: 'wA:t1' }],
			workspaces: [{ workspace_id: 'wA', number: 1, label: 'Alpha' }],
			tabs: [{ tab_id: 'wA:t1', workspace_id: 'wA', label: 'kilo' }]
		})
	);
	cookie = await fixture.login();
	await fixture.refresh(cookie);
});
afterEach(async () => {
	for (const browser of browsers.splice(0)) await browser.close();
});
afterAll(async () => {
	await fixture?.cleanup();
});

/** The page's 20 s limit passes in `ms`. */
const shortLimit = (ms: number) => `(() => { const later = window.setTimeout; window.setTimeout = (run, wait, ...rest) => later(run, wait === 20000 ? ${ms} : wait, ...rest); })()`;

type Theme = 'light' | 'dark';
async function open(place: string, width = 1280, theme: Theme = 'light', login = cookie): Promise<Tab> {
	const browser = await launchChrome({ scripts: [`localStorage.setItem('lat-board-voice', '1'); localStorage.setItem('lat-board-theme', '${theme}')`, FAKE_CALL] });
	browsers.push(browser);
	const { tab } = browser;
	const [name, value] = login.split('=');
	await tab.send('Network.setCookie', { name, value, url: fixture.url });
	await tab.send('Emulation.setDeviceMetricsOverride', { width, height: width < 760 ? 844 : 900, deviceScaleFactor: 1, mobile: width < 760 });
	await tab.send('Page.navigate', { url: `${fixture.url}/?${place}` });
	await tab.boardStarted();
	if (place) await tab.until(`!!${tabButton('語音')}`, 'the tabs');
	return tab;
}
const tabButton = (label: string) => `[...document.querySelectorAll('.detail [role=tab]')].find((tab) => tab.firstChild.textContent.trim() === '${label}')`;
const PANEL = `document.querySelector('.detail [role=tabpanel]:not([hidden]) .voice')`;
const button = (action: string) => `${PANEL}?.querySelector('[data-action="${action}"]')`;
const status = (text: string) => `${PANEL}?.querySelector('.status')?.innerText === '${text}'`;
const LINES = `[...${PANEL}.querySelectorAll('.lines > p')].map((line) => line.className.split(' ')[0] + ':' + line.innerText.replace(/^(你|助理)：/, '').trim())`;
const openVoice = async (tab: Tab) => {
	await tab.eval(`${tabButton('語音')}.click()`);
	await tab.until(`!!${PANEL}`, 'the panel');
};
const talk = async (tab: Tab) => {
	await tab.until(`!!${button('start')}`, 'the start button');
	await tab.eval(`${button('start')}.click()`);
	await tab.until(status('在聽你說'), 'the call');
};
/** Nothing cut off or under its neighbour, controls big enough for a finger, no dialog. */
const sound = async (tab: Tab, width: number) => {
	const found = await tab.eval<string[]>(`(() => {
		const bad = [];
		if (document.documentElement.scrollWidth > innerWidth) bad.push('the page scrolls sideways');
		if (document.querySelector('dialog[open], [role=dialog], [role=alertdialog]')) bad.push('a dialog');
		for (const element of ${PANEL}.querySelectorAll('p, button, .status')) {
			const box = element.getBoundingClientRect();
			if (box.width === 0) continue;
			if (box.left < 0 || box.right > innerWidth + 0.5 || element.scrollWidth > element.clientWidth + 1) bad.push('cut off: ' + element.innerText);
			if (element.tagName === 'BUTTON' && (box.height < 44 || box.width < 44)) bad.push('small: ' + element.innerText);
			if (parseFloat(getComputedStyle(element).fontSize) < 16 && element.tagName !== 'BUTTON') bad.push('small text: ' + element.innerText);
		}
		for (const element of ${PANEL}.querySelectorAll('button')) {
			const box = element.getBoundingClientRect();
			const top = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
			if (!element.contains(top)) bad.push('covered: ' + element.innerText);
		}
		return bad;
	})()`);
	expect([width, found]).toEqual([width, []]);
};

test('the 語音 tab comes right after 對話紀錄 on both kinds of page, by the keyboard too, and the strip fits', async () => {
	const tab = await open('controller=s-poster');
	for (const [place, first] of [['controller=s-poster', ['對話紀錄', '語音', '終端']], ['agent=s-kilo', ['對話紀錄', '語音', '終端']]] as const) {
		for (const width of [1280, 390]) {
			await tab.send('Emulation.setDeviceMetricsOverride', { width, height: 844, deviceScaleFactor: 1, mobile: width < 760 });
			await tab.send('Page.navigate', { url: `${fixture.url}/?${place}` });
			await tab.boardStarted();
			await tab.until(`!!${tabButton('語音')}`, 'the tabs');
			const labels = await tab.eval<string[]>(`[...document.querySelectorAll('.detail [role=tab]')].map((tab) => tab.firstChild.textContent.trim())`);
			expect(labels.filter((label) => label !== '回顧').slice(0, 3)).toEqual([...first]);
			await tab.eval(`${tabButton('對話紀錄')}.click()`);
			await tab.eval(`document.querySelector('.detail [role="tablist"]').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))`);
			await tab.until(`${PANEL} && document.activeElement === ${tabButton('語音')}`, 'the panel by the arrow key');
			expect(await tab.eval(`document.documentElement.scrollWidth <= innerWidth`)).toBe(true);
			await shot(tab, `tabs-${place.split('=')[0]}-${width}`);
		}
	}
	expect(tab.errors).toEqual([]);
}, 60_000);

test('a call goes on over tabs, controllers and agents; mute and a recording stop the microphone; end lets go of it', async () => {
	setVoice(fixture, {});
	const tab = await open('controller=s-poster');
	await openVoice(tab);
	await talk(tab);
	expect(await tab.eval(`peer.answer`)).toBe('v=0\r\nfake-answer');
	expect(await tab.eval(`micWanted.audio.echoCancellation`)).toBe(true);
	// The IDs that tie a hand-off to its sentence go to the board: the late transcript is not handed on.
	await tab.eval(`voiceEvent({ type: 'delegation.created', item: { id: 'item_1', user_bidi_turn_id: 'turn_a' } })`);
	step(fixture, { handoff: 'item_1', words: ['查'] }, { said: 'user', text: '有几题在等我' });
	await tab.eval(`voiceEvent({ type: 'turn.done', turn: { id: 'turn_a', role: 'user' } })`);
	step(fixture, { said: 'assistant', text: '没有题目在等你。' });
	await tab.until(`JSON.stringify(${LINES}) === '["user:有幾題在等我","assistant:沒有題目在等你。"]'`, 'the conversation');

	const wave = `!!${tabButton('語音')}.querySelector('.wave.moving')`;
	await tab.eval(`${tabButton('對話紀錄')}.click()`);
	expect(await tab.eval(wave)).toBe(true);
	// Another page by the board's own links, not loaded anew.
	await tab.eval(`(document.querySelector('[data-middle="agents"]')).click()`);
	await tab.until(`[...document.querySelectorAll('.inbox a, .inbox button, .inbox article')].some((entry) => entry.innerText.includes('kilo'))`, 'the agent list');
	await tab.eval(`[...document.querySelectorAll('.inbox a, .inbox button, .inbox article')].filter((entry) => entry.innerText.includes('kilo')).at(-1).click()`);
	await tab.until(`new URLSearchParams(location.search).get('agent') === 's-kilo' && !!${tabButton('語音')}`, "the agent's page");
	expect(await tab.eval(wave)).toBe(true);
	await openVoice(tab);
	expect(await tab.eval<string[]>(LINES)).toHaveLength(2);
	expect(await tab.eval(`tracks.length === 1 && tracks[0].live && tracks[0].enabled && peer.connectionState`)).toBe('connected');
	await Bun.sleep(1_500);
	expect(sent(fixture, 'turn/start')).toEqual([]);

	await tab.eval(`${button('mute')}.click()`);
	expect(await tab.eval(`tracks[0].enabled`)).toBe(false);
	await tab.until(status('已靜音'), 'muted');
	expect(await tab.eval(wave)).toBe(false);
	await tab.eval(`${button('mute')}.click()`);
	expect(await tab.eval(`tracks[0].enabled`)).toBe(true);
	await tab.until(status('在聽你說'), 'heard again');

	const mic = `document.querySelector('.cmd .voice-slot button.mic')`;
	await tab.until(`${mic} && !${mic}.disabled`, "the command line's mic");
	await tab.eval(`${mic}.click()`);
	await tab.until(`${mic}.dataset.voice === 'recording'`, 'the recording');
	expect(await tab.eval(`tracks[0].enabled`)).toBe(false);
	await tab.eval(`${mic}.click()`);
	await tab.until(`tracks[0].enabled && !tracks[1].live`, 'the call hearing again');
	expect(await tab.eval(status('在聽你說'))).toBe(true);

	await tab.eval(`${button('end')}.click()`);
	expect(await tab.eval(`!tracks[0].live && peer.connectionState`)).toBe('closed');
	await tab.until(`${button('start')}?.innerText === '開始說話' && !${tabButton('語音')}.querySelector('.wave')`, 'the end');
	expect(await tab.eval<string[]>(LINES)).toHaveLength(2);
	await allGone(fixture);
	expect(tab.errors).toEqual([]);
}, 60_000);

test('the page tells with each sentence which controller or agent was open when the voice began, and neither for the list', async () => {
	setVoice(fixture, {});
	const tab = await open('');
	await tab.eval(`[...document.querySelectorAll('[data-middle="agents"]')][0].click()`);
	const entries = `[...document.querySelectorAll('.inbox a, .inbox button, .inbox article')].filter((entry) => entry.innerText.includes('kilo'))`;
	const pick = async () => {
		await tab.until(`${entries}.length > 0`, 'the agent list');
		await tab.eval(`${entries}.at(-1).click()`);
		await tab.until(`location.search.includes('s-kilo') && !!${tabButton('語音')}`, 'the page of kilo');
	};
	await tab.eval(`window.told = []; { const fetch = window.fetch; window.fetch = (input, init) => { if (String(input).endsWith('/api/voice-call/page')) told.push(...JSON.parse(init.body).links.filter((link) => 'page' in link)); return fetch(input, init); }; }`);
	/** A voice for 0.6 s, and the voice's word of it 1.3 s after it began; `then` runs 0.25 s after it. */
	const speak = async (turn: string, then = '') => {
		await tab.eval(`(async () => { const wait = (ms) => new Promise((done) => setTimeout(done, ms)); window.micLevel = 0.2; await wait(600); window.micLevel = 0; await wait(250); ${then}; await wait(450); voiceEvent({ type: 'turn.created', turn: { id: '${turn}', role: 'user', start_ms: 0 } }); })()`);
		await tab.until(`told.some((link) => link.turn === '${turn}')`, 'word of the sentence');
		return tab.eval<unknown>(`told.find((link) => link.turn === '${turn}').page`);
	};
	await pick();
	await openVoice(tab);
	await talk(tab);
	// Not spoken at once after the switch: that may be asked about.
	await tab.eval(`peer.hearVoice(); new Promise((done) => setTimeout(done, 500))`);
	expect(await speak('one')).toEqual({ id: 's-kilo' });
	// Left before word of it came: still about the page it was begun on.
	expect(await speak('two', 'history.back()')).toEqual({ id: 's-kilo' });
	await tab.until(`!location.search.includes('s-kilo')`, 'the list');
	await tab.eval(`new Promise((done) => setTimeout(done, 2_500))`);
	expect(await speak('three')).toEqual({ id: null });
	await pick();
	expect(await tab.eval(`peer.connectionState`)).toBe('connected');
	await openVoice(tab);
	await tab.eval(`${button('end')}.click()`);
}, 40_000);

test('muted while connecting: the other pages are told as soon as it is connected', async () => {
	setVoice(fixture, {});
	const tab = await open('controller=s-poster');
	await openVoice(tab);
	await tab.eval(`window.slowStart = true`);
	await tab.until(`!!${button('start')}`, 'the start button');
	await tab.eval(`${button('start')}.click()`);
	// Before the board has answered, the page has no call to tell of.
	await tab.until(`!!${button('mute')} && !!window.answerStart`, 'connecting');
	await tab.eval(`${button('mute')}.click(); window.slowStart = false; answerStart()`);
	const heard = await listen(fixture, cookie);
	await until(() => heard.latest()?.phase === 'listening' && heard.latest()?.muted, 4_000, 'muted, as another page hears it');
	heard.close();
	await tab.eval(`${button('end')}.click()`);
}, 40_000);

test('a question for the microphone nobody answers ends after the time to connect, and what it gives late is let go of', async () => {
	setVoice(fixture, {});
	const tab = await open('controller=s-poster');
	await openVoice(tab);
	await tab.until(`!!${button('start')}`, 'the start button');
	await tab.eval(`${shortLimit(1000)}; window.slowMic = true`);
	await tab.eval(`${button('start')}.click()`);
	await tab.until(`${PANEL}.querySelector('[role=alert]')?.innerText.includes('沒有等到麥克風權限') && !!${button('start')}`, 'the reason and another try');
	await tab.eval(`window.slowMic = false; ${button('start')}.click()`);
	await tab.until(status('在聽你說'), 'the next try');
	await tab.eval(`answerMic()`);
	await tab.until(`tracks.length === 2`, 'the late microphone');
	expect(await tab.eval(`tracks.map((track) => track.live)`)).toEqual([true, false]);
	expect(await tab.eval(status('在聽你說'))).toBe(true);
	await tab.eval(`${button('end')}.click()`);
	expect(tab.errors).toEqual([]);
}, 40_000);

test('a microphone allowed just before the limit leaves the whole limit to connect in', async () => {
	setVoice(fixture, {});
	const tab = await open('controller=s-poster');
	await openVoice(tab);
	await tab.until(`!!${button('start')}`, 'the start button');
	// Allowed with 0.5 s of the 2 s left; the connection takes 1 s.
	await tab.eval(`${shortLimit(2000)}; window.slowMic = true; window.connectAfter = 1000`);
	await tab.eval(`${button('start')}.click(); setTimeout(() => answerMic(), 1500)`);
	await tab.until(`${status('在聽你說')} || !!${PANEL}.querySelector('[role=alert]')`, 'the call or a reason');
	expect(await tab.eval(`${PANEL}.querySelector('[role=alert]')?.innerText ?? null`)).toBeNull();
	await tab.eval(`${button('end')}.click()`);
	expect(await tab.eval(`tracks.map((track) => track.live)`)).toEqual([false]);
	expect(tab.errors).toEqual([]);
}, 40_000);

test('allowed but never connected ends within its own limit, says so, and lets go of the microphone', async () => {
	setVoice(fixture, {});
	const tab = await open('controller=s-poster');
	await openVoice(tab);
	await tab.until(`!!${button('start')}`, 'the start button');
	await tab.eval(`${shortLimit(1000)}; window.slowMic = true; window.neverConnects = true`);
	await tab.eval(`${button('start')}.click(); setTimeout(() => answerMic(), 500)`);
	await tab.until(`${PANEL}.querySelector('[role=alert]')?.innerText.includes('語音一直沒有接通') && !!${button('start')}`, 'the reason and another try');
	expect(await tab.eval(`tracks.map((track) => track.live)`)).toEqual([false]);
	expect(tab.errors).toEqual([]);
	await allGone(fixture);
}, 40_000);

test('opened by plain http on a network address: the press says why, and the tab does not hang', async () => {
	const tab = await open('controller=s-poster');
	await openVoice(tab);
	// What such a page lacks.
	await tab.eval(`Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: undefined }); Object.defineProperty(crypto, 'randomUUID', { configurable: true, value: undefined })`);
	await tab.until(`!!${button('start')}`, 'the start button');
	await tab.eval(`${button('start')}.click()`);
	await tab.until(`${PANEL}.querySelector('[role=alert]')?.innerText.includes('HTTPS') && !!${button('start')}`, 'the reason');
	expect(tab.errors).toEqual([]);
}, 40_000);

test('speaking over the voice silences it on the page at once, and its next reply is heard', async () => {
	setVoice(fixture, {});
	const tab = await open('controller=s-poster');
	await openVoice(tab);
	await talk(tab);
	await tab.eval(`window.voiceLevel = 0.1; peer.hearVoice()`);
	await tab.eval(`window.clicking = true`);
	await Bun.sleep(450);
	expect(await tab.eval(`speaker.muted`)).toBe(false);
	await tab.eval(`window.clicking = false; window.micLevel = 0.1`);
	await tab.until(`speaker.muted`, 'silence', 1_000);
	await tab.eval(`voiceEvent({ type: 'input_transcript.added' })`);
	expect(await tab.eval(`speaker.muted`)).toBe(true);
	// The voice stops; the microphone still hears as much as before.
	await tab.eval(`window.voiceLevel = 0`);
	await tab.until(`!speaker.muted`, 'the sound back', 1_500);
	await tab.eval(`window.voiceLevel = 0.1`);
	await Bun.sleep(700);
	expect(await tab.eval(`speaker.muted`)).toBe(false);
	await tab.eval(`${button('end')}.click()`);
	expect(tab.errors).toEqual([]);
}, 40_000);

test('leaving the page ends the call', async () => {
	setVoice(fixture, {});
	const tab = await open('controller=s-poster');
	await openVoice(tab);
	await talk(tab);
	await tab.send('Page.navigate', { url: 'about:blank' });
	await allGone(fixture, 4_000);
}, 40_000);

for (const [width, theme] of [[390, 'light'], [390, 'dark'], [1280, 'light'], [1280, 'dark']] as const) {
	test(`every state, ${width} ${theme}: readable, nothing cut off, no dialog`, async () => {
		const look = async (tab: Tab, name: string) => {
			await sound(tab, width);
			await shot(tab, `${name}-${width}-${theme}`);
		};
		setVoice(fixture, { turns: { 有幾題: { hang: true }, 小明: { tools: [{ name: 'read_progress', args: { target: '小明' } }], reply: '讀取失敗，看板上找不到小明這個主控。' } } });
		const phone = await fixture.login(`phone-${width}-${theme}`);
		const tab = await open('controller=s-poster', width, theme, phone);
		await openVoice(tab);

		await tab.eval(`window.noMic = true`);
		await tab.until(`!!${button('start')}`, 'the start button');
		await tab.eval(`${button('start')}.click()`);
		await tab.until(`${PANEL}.querySelector('[role=alert]')?.innerText.includes('沒有麥克風權限')`, 'no microphone');
		await look(tab, 'no-mic');
		await tab.eval(`window.noMic = false; window.neverConnects = true`);
		await tab.eval(`${button('start')}.click()`);
		await tab.until(status('連線中'), 'connecting');
		await look(tab, 'connecting');
		await tab.eval(`window.neverConnects = false; callState('connected')`);
		await tab.until(status('在聽你說'), 'listening');
		await look(tab, 'listening');
		step(fixture, { said: 'user', text: '小明現在做到哪裡了？' });
		await tab.until(`${PANEL}.innerText.includes('讀取失敗：') && ${LINES}.some((line) => line.startsWith('assistant:'))`, 'the failed read', 12_000);
		await tab.until(status('在聽你說'), 'listening after it');
		await look(tab, 'read-failed');
		step(fixture, { handoff: 'item_1', words: ['有幾題'] }, { said: 'user', text: '看板現在有幾題在等我？順便說一下是哪幾個主控在等。' });
		await tab.until(status('在查看板'), 'checking');
		await look(tab, 'checking');
		step(fixture, { part: 'assistant', text: '現在有三題在等你，兩題是 bure 的，一題是 kilo 的。' });
		await tab.until(status('助理在說'), 'speaking');
		await look(tab, 'speaking');
		await tab.eval(`${button('mute')}.click()`);
		await tab.until(status('已靜音'), 'muted');
		await look(tab, 'muted');
		await tab.eval(`callState('failed')`);
		await tab.until(`${button('start')}?.innerText === '重新連線' && ${PANEL}.querySelector('[role=alert]').innerText.includes('已斷線')`, 'the break');
		await look(tab, 'disconnected');
		await tab.eval(`${button('start')}.click()`);
		await tab.until(status('在聽你說'), 'connected again');
		expect((await tab.eval<string[]>(LINES)).some((line) => line.includes('小明現在做到哪裡了'))).toBe(true);

		// Another device begins: this page lets go, says so, and does not take it back.
		await begin(fixture, cookie);
		await tab.until(`${status('另一台裝置通話中')} && !!${button('start')} && !${button('end')}`, "the other device's call");
		expect(await tab.eval(`tracks.every((track) => !track.live)`)).toBe(true);
		await look(tab, 'taken-over');

		await talkOver(tab);
		await tab.eval(`${button('end')}.click()`);
		await tab.until(`${button('start')}?.innerText === '開始說話'`, 'the end');
		await look(tab, 'not-started');
		expect(tab.errors).toEqual([]);
	}, 60_000);
}
/** Take the call over from this page. */
const talkOver = async (tab: Tab) => {
	await tab.eval(`${button('start')}.click()`);
	await tab.until(`${status('在聽你說')} && !!${button('end')}`, 'the call taken over');
};
