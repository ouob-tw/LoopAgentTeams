// 「我說過的話」 while a finished read is still writing its cache file (ouob-tw/LoopAgentTeams-work#837):
// a read arriving then must not get that read's older answer.
import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { loadConfig } from '../../src/lib/server/config.ts';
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
		LAT_BOARD_HELPER_COMMAND: JSON.stringify(['env', `CODEX_HOME=${dir}`, 'uv', 'run', '--no-project', 'python', resolve(import.meta.dir, '../../../skills/local/lat/herdr-panel/lat_panel.py')])
	});
	// The file the read writes first, beside the cache file, is a named pipe here: the write waits
	// at it until the test reads the pipe.
	const cacheDir = join(dir, 'state/my-messages');
	const file = join(cacheDir, `${createHash('sha256').update(`${config.helperCommand.join('\0')}\0codex\0${sessionId}`).digest('hex')}.json`);
	mkdirSync(cacheDir, { recursive: true });
	expect(Bun.spawnSync(['mkfifo', `${file}.${process.pid}.tmp`]).exitCode).toBe(0);
	let release: ReturnType<typeof Bun.spawn> | undefined;
	try {
		// The first asker is answered before the file is written (#642).
		const first = await readMyMessages(config, 'codex', sessionId);
		expect(first.ok && first.complete).toBe(true);
		expect(lines(first)).toEqual(['said 8', 'said 6', 'said 4', 'said 2', 'said 0']);

		appendFileSync(conversation, record('said while saving', 11, 'UserMessage'));
		const during = await readMyMessages(config, 'codex', sessionId);
		expect(during.ok && during.complete).toBe(true);
		expect(lines(during)[0]).toBe('said while saving');

		release = Bun.spawn(['cat', `${file}.${process.pid}.tmp`], { stdout: 'ignore' });
		await release.exited;
		// Both writes land in the order of the reads: the file ends with the newer answer.
		const deadline = Date.now() + 10_000;
		// The first write moves the pipe to the file's name, and reading a pipe would wait: only a plain file is read.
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
		// A read left waiting at the pipe is let go, so the test process can end; with no write waiting
		// there the reader gives up after a few seconds.
		try {
			if (!release) await Bun.spawn(['timeout', '5', 'cat', `${file}.${process.pid}.tmp`], { stdout: 'ignore' }).exited;
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}
});
