// A live conversation switches to the rewritten branch, including across date directories.
import { expect, test } from 'bun:test';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { withEarlier, withLatest, type TranscriptView } from '../../src/lib/board/transcript.ts';
import type { Board } from '../../src/lib/server/board.ts';
import { loadConfig } from '../../src/lib/server/config.ts';
import { readTranscript } from '../../src/lib/server/helper.ts';
import { followTranscript } from '../../src/lib/server/transcript.ts';
import { readMyMessages } from '../../src/lib/server/my-messages.ts';
import type { MyMessagesUpdate } from '../../src/lib/board/my-messages.ts';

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
		...texts.map((text, index) => message(text, start + index + 1, index % 2 ? 'AgentMessage' : 'UserMessage'))
	]));
}
const message = (text: string, ordinal: number, type = 'AgentMessage') => ({
	type: 'event_msg', ordinal, timestamp: '2026-10-14T10:00:00.000Z',
	payload: { type: 'item_completed', item: { type, content: [{ type: 'text', text }] } }
});

for (const restarted of [false, true]) test(`my messages discard an unchanged-looking latest page's retired prefix (${restarted ? 'persisted cache' : 'memory cache'})`, async () => {
	const dir = mkdtempSync(join(tmpdir(), 'lat-my-messages-rewind-'));
	const folder = join(dir, 'sessions/2026/10/14');
	mkdirSync(folder, { recursive: true });
	const original = join(folder, `rollout-2026-10-14T09-00-00-${sessionId}.jsonl`);
	const rewritten = join(folder, `rollout-2026-10-14T10-00-00-${sessionId}_01a13a74-0000-7000-8000-00000000c0de.jsonl`);
	const texts = Array.from({ length: 80 }, (_, i) => `original ${i}`);
	segment(original, texts);
	// Each helper run adds a line here, so a read that started one of its own can be told apart
	// from one that joined the earlier read.
	const helperRuns = join(dir, 'helper-runs');
	writeFileSync(helperRuns, '');
	const config = loadConfig({
		LAT_BOARD_STATE_DIR: join(dir, 'state'),
		LAT_BOARD_HELPER_COMMAND: JSON.stringify(['sh', '-c', 'echo >> "$0"; exec "$@"', helperRuns, 'env', `CODEX_HOME=${dir}`, 'uv', 'run', '--no-project', 'python', resolve(import.meta.dir, '../../../skills/local/lat/herdr-panel/lat_panel.py')])
	});
	const runs = () => readFileSync(helperRuns, 'utf8').length;
	// Each page is a new `uv run python` process, a few hundred milliseconds when the host is busy.
	async function complete(): Promise<MyMessagesUpdate> {
		const deadline = Date.now() + 20_000;
		while (Date.now() < deadline) {
			const update = await readMyMessages(config, 'codex', sessionId);
			if (!update.ok || update.complete) return update;
			await Bun.sleep(10);
		}
		throw new Error('my messages did not complete');
	}
	try {
		const old = await complete();
		expect(old.ok && old.messages.at(-1)?.line).toBe('original 0');
		const cacheDir = join(dir, 'state/my-messages');
		const deadline = Date.now() + 20_000;
		while (Date.now() < deadline && (!existsSync(cacheDir) || !readdirSync(cacheDir).some((name) => name.endsWith('.json')))) await Bun.sleep(10);
		// The file can show before the read that wrote it has ended, and until it ends a read joins it
		// and gets its old answer. Ended once a read of the unchanged record runs the helper itself.
		for (let before = runs(); runs() === before; await Bun.sleep(10)) {
			if (Date.now() > deadline) throw new Error('the first read never ended');
			await complete();
		}
		const revised = texts.map((text, i) => i < 30 ? `edited ${i}` : text);
		segment(rewritten, revised);
		let update: MyMessagesUpdate;
		if (restarted) {
			const module = resolve(import.meta.dir, '../../src/lib/server/my-messages.ts');
			const child = Bun.spawnSync([process.execPath, '-e', `import { readMyMessages } from ${JSON.stringify(module)}; let r; do { r = await readMyMessages(${JSON.stringify(config)}, 'codex', '${sessionId}'); if (r.ok && !r.complete) await Bun.sleep(10); } while (r.ok && !r.complete); console.log(JSON.stringify(r));`]);
			expect(child.exitCode).toBe(0);
			update = JSON.parse(child.stdout.toString());
		} else update = await complete();
		expect(update.ok && update.messages.at(-1)?.line).toBe('edited 0');
		expect(update.ok && update.messages.map((message) => message.line)).toEqual(revised.filter((_, i) => i % 2 === 0).reverse());
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test('a blocked old pagination job identifies its snapshot, then restarts coherently on rewind', async () => {
	const dir = mkdtempSync(join(tmpdir(), 'lat-my-messages-inflight-'));
	const folder = join(dir, 'sessions/2026/10/14');
	mkdirSync(folder, { recursive: true });
	const original = join(folder, `rollout-2026-10-14T09-00-00-${sessionId}.jsonl`);
	const rewritten = join(folder, `rollout-2026-10-14T10-00-00-${sessionId}_01a13a74-0000-7000-8000-00000000c0de.jsonl`);
	segment(original, Array.from({ length: 80 }, (_, i) => `withdrawn ${i}`));
	const helper = resolve(import.meta.dir, '../../../skills/local/lat/herdr-panel/lat_panel.py');
	const wrapper = join(dir, 'held-helper.py');
	writeFileSync(wrapper, `import pathlib, subprocess, sys, time\nroot = pathlib.Path(${JSON.stringify(dir)})\nif any(arg.startswith('--before=') for arg in sys.argv) and not (root / 'claimed').exists():\n (root / 'claimed').touch()\n deadline = time.monotonic() + 10\n while not (root / 'release').exists() and time.monotonic() < deadline: time.sleep(0.01)\nsys.exit(subprocess.call([sys.executable, ${JSON.stringify(helper)}, *sys.argv[1:]]))\n`);
	const config = loadConfig({ LAT_BOARD_STATE_DIR: join(dir, 'state'), LAT_BOARD_HELPER_COMMAND: JSON.stringify(['env', `CODEX_HOME=${dir}`, 'uv', 'run', '--no-project', 'python', wrapper]) });
	try {
		const first = await readMyMessages(config, 'codex', sessionId);
		expect(first.ok && first.revision).toBe(sessionId);
		// Each page is a new `uv run python` process, a few hundred milliseconds when the host is busy.
		const deadline = Date.now() + 20_000;
		while (Date.now() < deadline && !existsSync(join(dir, 'claimed'))) await Bun.sleep(10);
		expect(existsSync(join(dir, 'claimed'))).toBe(true);
		segment(rewritten, Array.from({ length: 80 }, (_, i) => `edited ${i}`));
		const joined = await readMyMessages(config, 'codex', sessionId);
		// Clients compare this identity to the new main transcript and never adopt it.
		expect(joined.ok && joined.revision).toBe(sessionId);
		expect(joined.ok && joined.complete).toBe(false);
		writeFileSync(join(dir, 'release'), '');
		// Its own time from the release: a late claim leaves the rewritten pages no less.
		const released = Date.now() + 20_000;
		for (;;) {
			const latest = await readMyMessages(config, 'codex', sessionId);
			if (latest.ok && latest.complete) {
				expect(latest.revision).toBe('01a13a74-0000-7000-8000-00000000c0de');
				expect(latest.messages.every((item) => item.line.startsWith('edited '))).toBe(true);
				break;
			}
			if (Date.now() > released) throw new Error('rewritten pagination never completed');
			await Bun.sleep(10);
		}
	} finally {
		writeFileSync(join(dir, 'release'), '');
		rmSync(dir, { recursive: true, force: true });
	}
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
		LAT_BOARD_STATE_DIR: join(dir, 'state'),
		LAT_BOARD_HELPER_COMMAND: JSON.stringify([
			'env', `CODEX_HOME=${dir}`, 'uv', 'run', '--no-project', 'python',
			resolve(import.meta.dir, '../../../skills/local/lat/herdr-panel/lat_panel.py')
		])
	});
	const board = { config: { ...config, fallbackMs: 60_000, debounceMs: 10 }, peerLog: { file: null, lines: () => [] } } as unknown as Board;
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
