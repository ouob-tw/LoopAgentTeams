// Voice input through the board server: a stand-in speech recognition service and a fake Codex
// app server. The token goes to the service and never comes back to the page.
import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FAKE_CPA_SECRETS, spentAccount, startFakeCpa, type FakeCpa } from '../fake-cpa.ts';
import { BUILD_DIR, NODE, startFixture, type Fixture } from '../harness.ts';

const TOKEN = 'secret-asr-token-should-stay-on-server';
const ROOT = join(import.meta.dir, '../..');
/** What the built board serves to browsers as files. */
const CLIENT = join(ROOT, BUILD_DIR, 'client');
/** Where the fake Codex app server reads its plan and logs its turns. */
const codexDir = mkdtempSync(join(tmpdir(), 'lat-board-codex-'));

interface Heard {
	method: string;
	path: string;
	authorization: string | null;
	modelId: unknown;
	dialectId: unknown;
	fileName: string;
	bytes: number;
}
let heard: Heard[] = [];
/** What the stand-in service answers next. */
let answer: () => Response = () => Response.json({ text: '' });
const asr = Bun.serve({
	port: 0,
	async fetch(request) {
		const form = await request.formData();
		const audio = form.get('audio') as File;
		heard.push({
			method: request.method,
			path: new URL(request.url).pathname,
			authorization: request.headers.get('authorization'),
			modelId: form.get('model_id'),
			dialectId: form.get('dialect_id'),
			fileName: audio.name,
			bytes: audio.size
		});
		return answer();
	}
});
const transcript = (text: string) => () => Response.json({ object: 'transcription', text, model_id: 'whisper-large-v3-turbo', dialect_id: 'zh' });

let fixture: Fixture;
let cookie: string;
let cpa: FakeCpa;

beforeAll(async () => {
	cpa = await startFakeCpa();
	fixture = await startFixture({
		cpa,
		env: {
			LAT_BOARD_ASR_URL: `http://127.0.0.1:${asr.port}/`,
			LAT_BOARD_ASR_TOKEN: TOKEN,
			LAT_BOARD_TIDY_TIMEOUT_SECONDS: '2',
			LAT_BOARD_TIDY_COMMAND: JSON.stringify([NODE, join(ROOT, 'tests/fake-codex.mjs'), codexDir])
		}
	});
	cookie = await fixture.login();
});

afterAll(async () => {
	await fixture.cleanup();
	await cpa.close();
	asr.stop(true);
	rmSync(codexDir, { recursive: true, force: true });
});

beforeEach(() => {
	heard = [];
	for (const name of ['codex.json', 'codex-calls.jsonl']) rmSync(join(codexDir, name), { force: true });
});

const codexPlan = (plan: object) => writeFileSync(join(codexDir, 'codex.json'), JSON.stringify(plan));
const codexCalls = (): { text: string; model: string; effort: string }[] => {
	const file = join(codexDir, 'codex-calls.jsonl');
	return existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').map((line) => JSON.parse(line)) : [];
};

async function speak(audio = new Blob([new Uint8Array(400)], { type: 'audio/webm;codecs=opus' }), useCookie = cookie) {
	const response = await fixture.fetch('/api/voice', { method: 'POST', headers: { 'content-type': audio.type }, body: audio, cookie: useCookie });
	const text = await response.text();
	// Whatever the outcome, the page never sees the token.
	expect(text).not.toContain(TOKEN);
	expect(JSON.stringify([...response.headers])).not.toContain(TOKEN);
	return { status: response.status, body: JSON.parse(text) };
}

test('short speech goes straight back in Traditional characters, without Codex; the words stay', async () => {
	answer = transcript('打开设置页面');
	expect(await speak()).toEqual({ status: 200, body: { text: '打開設置頁面', notice: null } });
	expect(heard).toEqual([
		{ method: 'POST', path: '/v1/asr/sync', authorization: `Bearer ${TOKEN}`, modelId: 'whisper-large-v3-turbo', dialectId: 'zh', fileName: 'speech.webm', bytes: 400 }
	]);
	expect(codexCalls()).toEqual([]);
});

test('twenty characters go straight back; twenty-one are tidied', async () => {
	answer = transcript('一二三四五六七八九十我的电脑内存不够用了');
	expect(await speak()).toEqual({ status: 200, body: { text: '一二三四五六七八九十我的電腦內存不夠用了', notice: null } });
	expect(codexCalls()).toEqual([]);
	answer = transcript('一二三四五六七八九十我的电脑内存不够用了吧');
	codexPlan({ reply: '一二三四五六七八九十我的電腦內存不夠用了吧。' });
	expect(await speak()).toEqual({ status: 200, body: { text: '一二三四五六七八九十我的電腦內存不夠用了吧。', notice: null } });
	expect(codexCalls().map((call) => call.text)).toEqual(['<transcript>\n一二三四五六七八九十我的電腦內存不夠用了吧\n</transcript>']);
});

test('the page and every file the browser loads leave the token out', async () => {
	const html = await (await fixture.fetch('/', { cookie })).text();
	expect(html).not.toContain(TOKEN);
	const files: string[] = [];
	const walk = (dir: string) => {
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			if (entry.isDirectory()) walk(join(dir, entry.name));
			// Compressed copies of the files checked here, served in their place.
			else if (!/\.(br|gz)$/.test(entry.name)) files.push(join(dir, entry.name).slice(CLIENT.length));
		}
	};
	walk(CLIENT);
	expect(files.some((file) => file.endsWith('.js'))).toBe(true);
	for (const file of files) {
		const response = await fixture.fetch(file, { cookie });
		expect(response.status).toBe(200);
		expect(await response.text()).not.toContain(TOKEN);
	}
});

test('long speech is tidied by Codex and comes back in Traditional characters', async () => {
	answer = transcript('嗯,那个,我想要请你帮我看一下,这个这个登录页面的问题');
	codexPlan({ reply: '我想请你帮我看一下这个登录页面的问题。' });
	expect(await speak()).toEqual({ status: 200, body: { text: '我想請你幫我看一下這個登錄頁面的問題。', notice: null } });
	const calls = codexCalls();
	expect(calls).toHaveLength(1);
	// Codex gets the converted transcript, marked off as text to tidy, on the fixed model at low effort.
	expect(calls[0].text).toBe('<transcript>\n嗯,那個,我想要請你幫我看一下,這個這個登錄頁面的問題\n</transcript>');
	expect(calls[0].model).toBe('gpt-6-luna');
	expect(calls[0].effort).toBe('low');
});

test('a reply sent only as a completed item is read too', async () => {
	answer = transcript('这是一段超过二十个字的语音辨识结果,请交给大模型整理一下');
	codexPlan({ reply: '这是语音辨识结果。', itemOnly: true });
	expect(await speak()).toEqual({ status: 200, body: { text: '這是語音辨識結果。', notice: null } });
});

test('when Codex fails, quits or runs out of time, Haiku retries the same turn', async () => {
	answer = transcript('这是一段超过二十个字的语音辨识结果,请交给大模型整理一下');
	for (const [plan, reason] of [
		[{ exit: true }, 'Codex 提前結束'],
		[{ fail: 'stream error: unexpected status 503 Service Unavailable: Our servers are currently overloaded' }, 'currently overloaded'],
		[{ fail: 'unexpected status 503 Service Unavailable: auth_unavailable: no auth available' }, 'auth_unavailable'],
		[{ hang: true }, 'Codex 逾時（2 秒）'],
		[{ garbled: true }, 'Codex 回應看不懂']
	] as const) {
		codexPlan(plan);
		writeFileSync(join(fixture.dir, 'claude.json'), JSON.stringify({ reply: '这是语音辨识结果。' }));
		const started = Date.now();
		const { status, body } = await speak();
		expect({ status, body }).toEqual({ status: 200, body: { text: '這是語音辨識結果。', notice: null } });
		// Only a hang waits out the time limit.
		if (!('hang' in plan)) expect(Date.now() - started).toBeLessThan(1_500);
		expect(fixture.serverOutput()).toContain(reason);
	}
	// A non-quota failure does not hold the next turn on Haiku; both failures are reported together.
	codexPlan({ exit: true });
	writeFileSync(join(fixture.dir, 'claude.json'), JSON.stringify({ error: 'API Error: 529 overloaded' }));
	const failed = await speak();
	expect(failed.body).toEqual({
		text: '這是一段超過二十個字的語音辨識結果,請交給大模型整理一下',
		notice: 'Codex 與 Haiku 都整理失敗，已放入原始辨識文字（Codex 提前結束；Haiku 沒有完成：API Error: 529 overloaded）'
	});
	// The speech stays out of the journal.
	expect(fixture.serverOutput()).not.toContain('语音辨识结果');
	expect(fixture.serverOutput()).not.toContain('語音辨識結果');
});

test('a service that refuses or fails is reported without the token', async () => {
	answer = () => Response.json({ detail: `Invalid token ${TOKEN}` }, { status: 401 });
	expect(await speak()).toEqual({ status: 502, body: { error: '語音辨識服務不接受看板的憑證' } });
	answer = () => Response.json({ error: 'local_unavailable', message: '本地主機暫時不可用' }, { status: 503 });
	expect(await speak()).toEqual({ status: 502, body: { error: '語音辨識失敗（503）：本地主機暫時不可用' } });
	// Should the service ever repeat the token, it is taken out.
	answer = () => Response.json({ error: 'worker_error', message: `bad header Bearer ${TOKEN}` }, { status: 503 });
	expect(await speak()).toEqual({ status: 502, body: { error: '語音辨識失敗（503）：bad header Bearer …' } });
	answer = transcript('   ');
	expect(await speak()).toEqual({ status: 422, body: { error: '沒有聽出任何字' } });
	expect((await speak(new Blob([], { type: 'audio/webm' }))).status).toBe(400);
});

test('a device that is not logged in gets nothing from it', async () => {
	answer = transcript('打开');
	expect(await speak(undefined, '')).toEqual({ status: 401, body: { error: 'unpaired' } });
	expect(heard).toEqual([]);
});

test('without a configured service, voice input says so', async () => {
	const bare = await startFixture();
	try {
		const login = await bare.login();
		const response = await bare.fetch('/api/voice', { method: 'POST', headers: { 'content-type': 'audio/webm' }, body: new Blob([new Uint8Array(10)]), cookie: login });
		expect(response.status).toBe(503);
		expect(await response.json()).toEqual({ error: '看板沒有設定語音辨識服務' });
	} finally {
		await bare.cleanup();
	}
});

// The last two in the file: each leaves the board on Haiku for 30 minutes.
test('luna out of quota: Haiku tidies the speech, and no Codex failure notice comes back', async () => {
	answer = transcript('嗯,那个,我想要请你帮我看一下,这个这个登录页面的问题');
	codexPlan({ usageLimit: true });
	writeFileSync(join(fixture.dir, 'claude.json'), JSON.stringify({ reply: '我想请你帮我看一下这个登录页面的问题。' }));
	expect(await speak()).toEqual({ status: 200, body: { text: '我想請你幫我看一下這個登錄頁面的問題。', notice: null } });
	expect(codexCalls()).toHaveLength(1);
	// Haiku failing too: the converted text with a notice naming Haiku; Codex is not started again.
	writeFileSync(join(fixture.dir, 'claude.json'), JSON.stringify({ error: 'API Error: 529 overloaded' }));
	const { body } = await speak();
	expect(body).toEqual({ text: '嗯,那個,我想要請你幫我看一下,這個這個登錄頁面的問題', notice: 'Haiku 整理失敗，已放入原始辨識文字（Haiku 沒有完成：API Error: 529 overloaded）' });
	expect(codexCalls()).toHaveLength(1);
	expect(fixture.serverOutput()).toContain('[voice] Haiku tidy failed: Haiku 沒有完成：API Error: 529 overloaded (exit 1)');
	expect(fixture.serverOutput()).not.toContain('登錄頁面');
});

test('Codex stuck after CPA\'s 429 with every account out of quota: Haiku tidies before the timeout, with nothing of CPA sent or logged', async () => {
	// Past the hold of the test before.
	const now = Date.now() + 31 * 60_000;
	fixture.setClock(now);
	cpa.accounts = [spentAccount('a1', now + 60 * 60_000), spentAccount('b2', now + 41 * 60 * 60_000)];
	answer = transcript('嗯,那个,我想要请你帮我看一下,这个这个登录页面的问题');
	codexPlan({ reconnect: [429], hang: true });
	writeFileSync(join(fixture.dir, 'claude.json'), JSON.stringify({ reply: '我想请你帮我看一下这个登录页面的问题。' }));
	expect(await speak()).toEqual({ status: 200, body: { text: '我想請你幫我看一下這個登錄頁面的問題。', notice: null } });
	expect(codexCalls()).toHaveLength(1);
	expect(fixture.serverOutput()).toContain(`[luna-fallback] Codex usage limit at ${new Date(now).toISOString()}`);
	for (const secret of [...FAKE_CPA_SECRETS, '@example.com', '登錄頁面']) expect(fixture.serverOutput()).not.toContain(secret);
});
