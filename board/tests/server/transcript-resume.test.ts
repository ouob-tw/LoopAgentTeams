// The open conversation uses the real helper and follows a newly created Codex resume segment.
import { expect, test } from 'bun:test';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { TranscriptUpdate } from '../../src/lib/board/transcript.ts';
import type { Board } from '../../src/lib/server/board.ts';
import { loadConfig } from '../../src/lib/server/config.ts';
import { followTranscript } from '../../src/lib/server/transcript.ts';

const sessionId = '01a13a73-0000-7000-8000-00000000c0de';
const message = (type: string, text: string) => ({
	type: 'event_msg',
	timestamp: '2026-10-14T10:00:00.000Z',
	payload: { type: 'item_completed', item: { type, content: [{ type: 'text', text }] } }
});
const lines = (records: unknown[]) => records.map((record) => JSON.stringify(record) + '\n').join('');

test('an already-open conversation discovers a resumed rollout and keeps earlier messages', async () => {
	const dir = mkdtempSync(join(tmpdir(), 'lat-transcript-resume-'));
	const folder = join(dir, 'sessions/2026/10/14');
	mkdirSync(folder, { recursive: true });
	const original = join(folder, `rollout-2026-10-14T09-00-00-${sessionId}.jsonl`);
	const resumed = join(folder, `rollout-2026-10-14T10-00-00-${sessionId}_01a13a74-0000-7000-8000-00000000c0de.jsonl`);
	const meta = { type: 'session_meta', payload: { id: sessionId } };
	writeFileSync(original, lines([meta, message('UserMessage', 'original user'), message('AgentMessage', 'original reply')]));
	const config = loadConfig({
		LAT_BOARD_HELPER_COMMAND: JSON.stringify([
			'env', `CODEX_HOME=${dir}`, 'uv', 'run', '--no-project', 'python',
			resolve(import.meta.dir, '../../../skills/local/lat/herdr-panel/lat_panel.py')
		])
	});
	const board = { config: { ...config, fallbackMs: 100, debounceMs: 10 } } as Board;
	const updates: TranscriptUpdate[] = [];
	const stop = followTranscript(board, { client: 'codex', sessionId }, (update) => updates.push(update));
	const texts = () => {
		const latest = updates.at(-1);
		return latest?.ok ? latest.page.items.filter((item) => item.kind !== 'tool').map((item) => item.text) : [];
	};
	async function waitFor(text: string): Promise<void> {
		const deadline = Date.now() + 5_000;
		while (!texts().includes(text) && Date.now() < deadline) await Bun.sleep(10);
		expect(texts()).toContain(text);
	}
	try {
		await waitFor('original reply');
		writeFileSync(resumed, lines([meta, message('UserMessage', 'resumed user'), message('AgentMessage', 'resumed reply')]));
		await waitFor('resumed reply');
		expect(texts()).toEqual(['original user', 'original reply', 'resumed user', 'resumed reply']);
		appendFileSync(resumed, lines([message('AgentMessage', 'next reply')]));
		await waitFor('next reply');
		expect(texts()).toEqual(['original user', 'original reply', 'resumed user', 'resumed reply', 'next reply']);
	} finally {
		stop();
		rmSync(dir, { recursive: true, force: true });
	}
});
