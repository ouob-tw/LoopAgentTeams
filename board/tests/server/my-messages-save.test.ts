// 「我說過的話」 while a finished read is still writing its cache file (ouob-tw/LoopAgentTeams-work#837):
// a read arriving then must not get that read's older answer.
import { expect, spyOn, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { loadConfig } from '../../src/lib/server/config.ts';
import * as stateFile from '../../src/lib/server/state-file.ts';
import { readMyMessages } from '../../src/lib/server/my-messages.ts';
import type { MyMessagesUpdate } from '../../src/lib/board/my-messages.ts';

const sessionId = '01a13a73-0000-7000-8000-00000000d837';
const record = (text: string, ordinal: number, type: string) => JSON.stringify({
	type: 'event_msg', ordinal, timestamp: '2026-10-14T10:00:00.000Z',
	payload: { type: 'item_completed', item: { type, content: [{ type: 'text', text }] } }
}) + '\n';
const lines = (update: MyMessagesUpdate) => (update.ok ? update.messages.map((message) => message.line) : [update.reason]);

test('a read arriving while the finished read writes its file gets what was said meanwhile', async () => {
	const dir = mkdtempSync(join(tmpdir(), 'lat-my-messages-save-'));
	const folder = join(dir, 'sessions/2026/10/14');
	mkdirSync(folder, { recursive: true });
	const conversation = join(folder, `rollout-2026-10-14T09-00-00-${sessionId}.jsonl`);
	writeFileSync(conversation, JSON.stringify({ type: 'session_meta', ordinal: 0, payload: { id: sessionId, history_mode: 'paginated' } }) + '\n' +
		Array.from({ length: 10 }, (_, i) => record(`said ${i}`, i + 1, i % 2 ? 'AgentMessage' : 'UserMessage')).join(''));
	const config = loadConfig({
		LAT_BOARD_STATE_DIR: join(dir, 'state'),
		LAT_BOARD_HELPER_COMMAND: JSON.stringify(['env', `CODEX_HOME=${dir}`, 'uv', 'run', '--no-project', 'python', resolve(import.meta.dir, '../../../skills/local/lat-legacy/herdr-panel/lat_panel.py')])
	});
	const cacheDir = join(dir, 'state/my-messages');
	const file = join(cacheDir, `${createHash('sha256').update(`${config.helperCommand.join('\0')}\0codex\0${sessionId}`).digest('hex')}.json`);
	// Hold the first save at the state-file interface, independent of its temporary name.
	const save = stateFile.writeJsonAsync;
	const started = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const writer = spyOn(stateFile, 'writeJsonAsync').mockImplementationOnce(async (path, value) => {
		started.resolve();
		await release.promise;
		await save(path, value);
	});
	try {
		// The first asker is answered before the file is written (#642).
		const first = await readMyMessages(config, 'codex', sessionId);
		expect(first.ok && first.complete).toBe(true);
		expect(lines(first)).toEqual(['said 8', 'said 6', 'said 4', 'said 2', 'said 0']);

		await started.promise;
		appendFileSync(conversation, record('said while saving', 11, 'UserMessage'));
		const during = await readMyMessages(config, 'codex', sessionId);
		expect(during.ok && during.complete).toBe(true);
		expect(lines(during)[0]).toBe('said while saving');

		release.resolve();
		// Both writes land in the order of the reads: the file ends with the newer answer.
		const deadline = Date.now() + 10_000;
		const kept = () => { try { return statSync(file).isFile() ? JSON.parse(readFileSync(file, 'utf8')) : undefined; } catch { return undefined; } };
		while (kept()?.messages?.length !== 6 && Date.now() < deadline) await Bun.sleep(20);
		expect(kept()?.messages.at(-1)?.line).toBe('said while saving');

		// Nothing new since: answered the same, and the file is not written again.
		const written = statSync(file).mtimeMs;
		const again = await readMyMessages(config, 'codex', sessionId);
		expect(lines(again)).toEqual(lines(during));
		await Bun.sleep(300);
		expect(statSync(file).mtimeMs).toBe(written);
	} finally {
		release.resolve();
		writer.mockRestore();
		rmSync(dir, { recursive: true, force: true });
	}
});
