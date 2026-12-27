// A board whose voice assistant is the fake Codex, and what the tests of a call share: a page's
// requests, the conversation as an open page is told it, and what the fake was sent.
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { VoiceStarted, VoiceView } from '../src/lib/board/voice-call.ts';
import { jsonLines, question, startFixture, until, type Fixture } from './harness.ts';

export const OFFER = 'v=0\r\nfake-offer';

export const setVoice = (fixture: Fixture, plan: object) => writeFileSync(join(fixture.dir, 'voice.json'), JSON.stringify(plan));
export const step = (fixture: Fixture, ...steps: object[]) => appendFileSync(join(fixture.dir, 'voice-steps.jsonl'), steps.map((entry) => JSON.stringify(entry) + '\n').join(''));
export const voiceLog = (fixture: Fixture): any[] => jsonLines(join(fixture.dir, 'voice-log.jsonl'));
/** The processes the fake ran as, oldest first. */
export const voicePids = (fixture: Fixture): number[] => voiceLog(fixture).flatMap((entry) => (entry.pid ? [entry.pid] : []));
export const alive = (pid: number) => {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};
export const allGone = (fixture: Fixture, ms = 5_000) => until(() => voicePids(fixture).every((pid) => !alive(pid)), ms, 'the Codex processes to end');
export const sent = (fixture: Fixture, method: string): any[] => voiceLog(fixture).filter((entry) => entry.method === method).map((entry) => entry.params);

export const post = (fixture: Fixture, cookie: string, path: string, body: object, method = 'POST') =>
	fixture.fetch(path, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), cookie });

/** What an open page hears of the voice, by the board's event stream. */
export async function listen(fixture: Fixture, cookie: string) {
	const abort = new AbortController();
	const response = await fixture.fetch('/api/events', { cookie, signal: abort.signal });
	const heard = { views: [] as VoiceView[], unpaired: false, ended: false, latest: () => heard.views.at(-1), close: () => abort.abort() };
	void (async () => {
		let buffer = '';
		for await (const chunk of response.body!.pipeThrough(new TextDecoderStream())) {
			buffer += chunk;
			for (let end; (end = buffer.indexOf('\n\n')) >= 0; buffer = buffer.slice(end + 2)) {
				const block = buffer.slice(0, end);
				if (block.startsWith('event: voice\n')) heard.views.push(JSON.parse(block.slice(block.indexOf('data: ') + 6)));
				if (block.startsWith('event: unpaired')) heard.unpaired = true;
			}
		}
		heard.ended = true;
	})().catch(() => (heard.ended = true));
	return heard;
}

/** A call and the key of the page that began it. */
export type Mine = VoiceStarted & { key: string };

/** Begin a call as a page does, and connect it. */
export async function begin(fixture: Fixture, cookie: string, resume: string | null = null): Promise<Mine> {
	const key = crypto.randomUUID();
	const response = await post(fixture, cookie, '/api/voice-call', { offer: OFFER, key, resume });
	if (!response.ok) throw new Error(`voice call: ${response.status} ${await response.text()}`);
	const started = { ...((await response.json()) as VoiceStarted), key };
	await page(fixture, cookie, started, { connected: true });
	return started;
}
export const page = (fixture: Fixture, cookie: string, { callId, key }: Mine, news: object = {}) => post(fixture, cookie, '/api/voice-call/page', { callId, key, ...news });
export const hangUp = (fixture: Fixture, cookie: string, { key }: Mine) => post(fixture, cookie, '/api/voice-call', { key }, 'DELETE');

/** The conversation, each line with its kind. */
export const texts = (view: { lines: { kind: string; text: string }[] } | undefined) => view?.lines.map((line) => `${line.kind}:${line.text}`) ?? [];

/** A board with two controllers and three questions waiting, its device logged in and listening; `fixtures` takes it for the test's cleanup. */
export async function voiceBoard(fixtures: Fixture[], env: Record<string, string> = {}, plan: object = {}) {
	const fixture = await startFixture({ env });
	fixtures.push(fixture);
	setVoice(fixture, plan);
	const poster = fixture.bound('poster', 'lagu-lat-bure', {
		session_id: 's-poster',
		questions: [
			question({ id: 'Q-1', title: '要不要合併到測試版？', kind: 'single', options: [{ letter: 'A', label: '合併', impact: '', recommended: true }, { letter: 'B', label: '先不要', impact: '', recommended: false }] }),
			question({ id: 'Q-2', title: '海報用哪一張？' }),
			question({ id: 'Q-3', title: '已經回答的題', status: 'submitted', answer: 'A' })
		]
	});
	const shop = fixture.bound('shop', 'kilo', { session_id: 's-shop', questions: [question({ id: 'Q-1', title: '匯出檔用哪種格式？' })] });
	fixture.list([poster, shop]);
	mkdirSync(join(fixture.dir, 'transcripts'), { recursive: true });
	writeFileSync(join(fixture.dir, 'transcripts', 's-shop.jsonl'), JSON.stringify({ kind: 'assistant', time: '2026-12-27T01:00:00.000Z', text: '匯出功能的測試跑完了，共 42 項通過。' }) + '\n');
	fixture.report('s-shop', { tag: 'DONE', summary: '匯出功能已完成', message: '完成', hcom_name: 'kilo', workspace: shop.workspace });
	const cookie = await fixture.login();
	await fixture.refresh(cookie);
	const heard = await listen(fixture, cookie);
	await until(() => heard.latest(), 5_000, 'the voice event on connecting');
	return { fixture, cookie, heard };
}
