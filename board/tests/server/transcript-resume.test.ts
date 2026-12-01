// A live conversation switches to the rewritten branch, including across date directories.
import { expect, test } from 'bun:test';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { withEarlier, withLatest, type TranscriptView } from '../../src/lib/board/transcript.ts';
import type { Board } from '../../src/lib/server/board.ts';
import { loadConfig } from '../../src/lib/server/config.ts';
import { readTranscript } from '../../src/lib/server/helper.ts';
import { followTranscript } from '../../src/lib/server/transcript.ts';

const sessionId = '01a13a73-0000-7000-8000-00000000c0de';
const lines = (records: unknown[]) => records.map((record) => JSON.stringify(record) + '\n').join('');
function segment(path: string, texts: string[], base?: string, keep?: number): void {
	const prefix = base ? readFileSync(base, 'utf8').split('\n').slice(0, keep).map((line) => JSON.parse(line)) : [];
	const start = prefix.length ? prefix.at(-1).ordinal + 1 : 0;
	const history_base = base ? {
		thread_id: basename(base).includes('_') ? basename(base).split('_')[1].replace('.jsonl', '') : sessionId,
		end_ordinal_exclusive: start,
		end_byte_offset: Buffer.byteLength(lines(prefix))
	} : undefined;
	writeFileSync(path, lines([
		{ type: 'session_meta', ordinal: start, payload: { id: sessionId, history_mode: 'paginated', history_base } },
		...texts.map((text, index) => message(text, start + index + 1))
	]));
}
const message = (text: string, ordinal: number) => ({
	type: 'event_msg', ordinal, timestamp: '2026-10-14T10:00:00.000Z',
	payload: { type: 'item_completed', item: { type: 'AgentMessage', content: [{ type: 'text', text }] } }
});

test('an already-open conversation replaces rewound history within five seconds, including nested rewind', async () => {
	const dir = mkdtempSync(join(tmpdir(), 'lat-transcript-resume-'));
	const oldFolder = join(dir, 'sessions/2026/10/14');
	const newFolder = join(dir, 'sessions/2026/10/15');
	mkdirSync(oldFolder, { recursive: true });
	const original = join(oldFolder, `rollout-2026-10-14T09-00-00-${sessionId}.jsonl`);
	const resumed = join(newFolder, `rollout-2026-10-15T10-00-00-${sessionId}_01a13a74-0000-7000-8000-00000000c0de.jsonl`);
	const nested = join(newFolder, `rollout-2026-10-15T11-00-00-${sessionId}_01a13a75-0000-7000-8000-00000000c0de.jsonl`);
	segment(original, ['retained user', 'retained reply', ...Array.from({ length: 58 }, (_, i) => `withdrawn ${i}`)]);
	const config = loadConfig({
		LAT_BOARD_HELPER_COMMAND: JSON.stringify([
			'env', `CODEX_HOME=${dir}`, 'uv', 'run', '--no-project', 'python',
			resolve(import.meta.dir, '../../../skills/local/lat/herdr-panel/lat_panel.py')
		])
	});
	const board = { config: { ...config, fallbackMs: 60_000, debounceMs: 10 } } as Board;
	let view: TranscriptView | null = null;
	const stop = followTranscript(board, { client: 'codex', sessionId }, (update) => {
		if (update.ok) view = withLatest(view, update.page);
	});
	const texts = () => view?.items.filter((item) => item.kind !== 'tool').map((item) => item.text) ?? [];
	async function waitFor(text: string): Promise<void> {
		const deadline = Date.now() + 5_000;
		while (!texts().includes(text) && Date.now() < deadline) await Bun.sleep(10);
		expect(texts()).toContain(text);
	}
	try {
		await waitFor('withdrawn 57');
		// Let the initial watch-install re-read finish before the new directory exists.
		await Bun.sleep(300);
		mkdirSync(newFolder);
		const rewritten = ['edited input', ...Array.from({ length: 60 }, (_, i) => `new branch ${i}`), 'new answer'];
		segment(resumed, rewritten, original, 3);
		await waitFor('new answer');
		expect(texts()).toEqual(rewritten.slice(-50));
		const earlier = await readTranscript(board.config, 'codex', sessionId, view!.before);
		expect(earlier.ok).toBe(true);
		if (earlier.ok) view = withEarlier(view!, earlier.page, view!.before!);
		expect(texts()).toEqual(['retained user', 'retained reply', ...rewritten]);
		segment(nested, ['second edited input', 'second new answer'], resumed, 2);
		await waitFor('second new answer');
		expect(texts()).toEqual(['retained user', 'retained reply', 'edited input', 'second edited input', 'second new answer']);
		appendFileSync(nested, lines([message('next reply', 7)]));
		await waitFor('next reply');
		expect(texts()).not.toContain('new answer');
	} finally {
		stop();
		rmSync(dir, { recursive: true, force: true });
	}
});
