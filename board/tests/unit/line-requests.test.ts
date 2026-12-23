// The LINE agent pass's request record (line-requests.ts) past its 30 days: what a request asked and
// was answered is dropped, but its ID stays used, so a late retry cannot run it again.
import { afterAll, expect, test } from 'bun:test';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { endRequest, expireLineRequests, findRequest, LINE_REQUESTS_FILE, requestHash, takeRequest } from '../../src/lib/server/line-requests.ts';

const dirs: string[] = [];
afterAll(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));
const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse('2026-12-22T00:00:00Z');
const at = (daysAgo: number) => new Date(NOW - daysAgo * DAY).toISOString();

test('after 30 days a request keeps only that its ID was used: found as expired, never taken again, also after the next start', () => {
	const dir = mkdtempSync(join(tmpdir(), 'lat-line-requests-'));
	dirs.push(dir);
	const file = join(dir, LINE_REQUESTS_FILE);
	const body = { controllerId: 'c', text: '很久以前說的秘密', requestId: 'old-done' };
	const start = (id: string, daysAgo: number) => ({ kind: 'start', id, action: 'POST /api/messages', time: at(daysAgo), hash: requestHash('POST /api/messages', { ...body, requestId: id }), ownerConsent: id === 'old-done', request: id === 'recent' ? { requestId: id } : { ...body, requestId: id } });
	writeFileSync(
		file,
		[
			start('old-done', 31),
			{ kind: 'end', id: 'old-done', time: at(31), status: 200, body: { ok: true, entry: { text: '很久以前說的秘密' } } },
			start('old-cut', 40),
			start('recent', 2),
			{ kind: 'end', id: 'recent', time: at(2), status: 200, body: { ok: true } }
		]
			.map((line) => JSON.stringify(line) + '\n')
			.join('')
	);

	const asked = (id: string) => ({ id, action: 'POST /api/messages', hash: requestHash('POST /api/messages', { ...body, requestId: id }), ownerConsent: false, request: { ...body, requestId: id } });
	for (const id of ['old-done', 'old-cut']) {
		const taken = takeRequest(dir, NOW, asked(id));
		expect([id, taken.fresh, !taken.fresh && taken.request.state]).toEqual([id, false, 'expired']);
	}
	expect(findRequest(dir, NOW, 'old-done')).toMatchObject({ state: 'expired', action: 'POST /api/messages', time: at(31), endedAt: at(31), status: 200, ownerConsent: true, request: null, body: null });
	expect(findRequest(dir, NOW, 'old-cut')).toMatchObject({ state: 'expired', status: null, endedAt: null });
	expect(findRequest(dir, NOW, 'recent')).toMatchObject({ state: 'done', status: 200, body: { ok: true } });
	// What was said is gone from the file; the recent request is as it was.
	const kept = readFileSync(file, 'utf8');
	expect(kept).not.toContain('秘密');
	expect(kept.trim().split('\n').map((line) => JSON.parse(line)).map((line) => [line.kind, line.id])).toEqual([
		['used', 'old-done'],
		['used', 'old-cut'],
		['start', 'recent'],
		['end', 'recent']
	]);

	// Another start of the board (another state directory holding the same file) reads the same.
	const again = mkdtempSync(join(tmpdir(), 'lat-line-requests-'));
	dirs.push(again);
	writeFileSync(join(again, LINE_REQUESTS_FILE), kept);
	const late = NOW + 400 * DAY;
	expect(takeRequest(again, late, asked('old-done'))).toMatchObject({ fresh: false, request: { state: 'expired', status: 200 } });
	expect(findRequest(again, late, 'recent')).toMatchObject({ state: 'expired', status: 200, body: null });
	expect(takeRequest(again, late, asked('never-used'))).toEqual({ fresh: true });
});

test('a board that keeps running expires a request on day 31 too: status kept, text gone from memory and disk, the ID still used', () => {
	const dir = mkdtempSync(join(tmpdir(), 'lat-line-requests-'));
	dirs.push(dir);
	const file = join(dir, LINE_REQUESTS_FILE);
	const body = { controllerId: 'c', text: '只留三十天的話', requestId: 'kept-30' };
	const asked = { id: 'kept-30', action: 'POST /api/messages', hash: requestHash('POST /api/messages', body), ownerConsent: true, request: body };
	const T0 = Date.parse('2026-01-01T00:00:00Z');
	expect(takeRequest(dir, T0, asked)).toEqual({ fresh: true });
	endRequest(dir, T0 + 1000, 'kept-30', 200, { ok: true, entry: { text: '只留三十天的話' } });
	// One the board never ended, and one taken later, which is not old yet on day 31.
	expect(takeRequest(dir, T0, { ...asked, id: 'kept-open', request: { requestId: 'kept-open' } })).toEqual({ fresh: true });
	expect(takeRequest(dir, T0 + 20 * DAY, { ...asked, id: 'kept-later', request: { requestId: 'kept-later' } })).toEqual({ fresh: true });
	endRequest(dir, T0 + 20 * DAY, 'kept-later', 200, { ok: true });

	// Day 30: as it was.
	expect(findRequest(dir, T0 + 30 * DAY, 'kept-30')).toMatchObject({ state: 'done', status: 200, body: { ok: true } });
	expect(readFileSync(file, 'utf8')).toContain('只留三十天的話');

	// Day 31, the same process: expired, and exactly these fields are kept.
	const day31 = T0 + 31 * DAY + 2000;
	const expired = { id: 'kept-30', action: 'POST /api/messages', time: new Date(T0).toISOString(), endedAt: new Date(T0 + 1000).toISOString(), hash: asked.hash, ownerConsent: true, status: 200 };
	expect(findRequest(dir, day31, 'kept-30')).toEqual({ ...expired, state: 'expired', request: null, body: null });
	expect(takeRequest(dir, day31, asked)).toMatchObject({ fresh: false, request: { state: 'expired', body: null } });
	const kept = readFileSync(file, 'utf8');
	expect(kept).not.toContain('只留三十天的話');
	const lines = kept.trim().split('\n').map((line) => JSON.parse(line));
	expect(lines[0]).toEqual({ kind: 'used', ...expired });
	expect(lines.map((line) => [line.kind, line.id])).toEqual([
		['used', 'kept-30'],
		// Still running as far as this board knows: left until it ends or the board starts again.
		['start', 'kept-open'],
		['start', 'kept-later'],
		['end', 'kept-later']
	]);
	expect(findRequest(dir, day31, 'kept-later')).toMatchObject({ state: 'done', body: { ok: true } });

	// Read again by another start of the board: the same, and the one never ended is expired too.
	const again = mkdtempSync(join(tmpdir(), 'lat-line-requests-'));
	dirs.push(again);
	writeFileSync(join(again, LINE_REQUESTS_FILE), kept);
	expect(findRequest(again, day31, 'kept-30')).toEqual({ ...expired, state: 'expired', request: null, body: null });
	expect(takeRequest(again, day31, asked)).toMatchObject({ fresh: false, request: { state: 'expired' } });
	expect(findRequest(again, day31, 'kept-open')).toMatchObject({ state: 'expired', status: null, body: null, request: null });
	expect(readFileSync(join(again, LINE_REQUESTS_FILE), 'utf8')).not.toContain('只留三十天的話');
});

/** A request taken and ended at `T0` in a new state directory. */
function ended(id: string, text: string, T0: number) {
	const dir = mkdtempSync(join(tmpdir(), 'lat-line-requests-'));
	dirs.push(dir);
	const body = { controllerId: 'c', text, requestId: id };
	const asked = { id, action: 'POST /api/messages', hash: requestHash('POST /api/messages', body), ownerConsent: false, request: body };
	expect(takeRequest(dir, T0, asked)).toEqual({ fresh: true });
	endRequest(dir, T0 + 1000, id, 200, { ok: true, entry: { text } });
	return { dir, file: join(dir, LINE_REQUESTS_FILE), asked };
}

test('the board\u2019s own check expires a request with no request or lookup of the pass arriving (ouob-tw/LoopAgentTeams-work#1020)', () => {
	const T0 = Date.parse('2026-02-01T00:00:00Z');
	const { dir, file } = ended('quiet-1', '沒有人再來問的話', T0);
	expireLineRequests(dir, T0 + 30 * DAY);
	expect(readFileSync(file, 'utf8')).toContain('沒有人再來問的話');
	expireLineRequests(dir, T0 + 31 * DAY);
	const kept = readFileSync(file, 'utf8');
	expect(kept).not.toContain('沒有人再來問的話');
	expect(kept.trim().split('\n').map((line) => JSON.parse(line))).toMatchObject([{ kind: 'used', id: 'quiet-1', status: 200 }]);
});

// A read-only directory does not stop root.
(process.getuid?.() === 0 ? test.skip : test)('an expiry that could not be written is written at the next check, with nothing new expiring (ouob-tw/LoopAgentTeams-work#1020)', () => {
	const T0 = Date.parse('2026-03-01T00:00:00Z');
	const { dir, file, asked } = ended('retry-1', '第一次沒寫成的話', T0);
	const day31 = T0 + 31 * DAY;
	chmodSync(dir, 0o500);
	try {
		expireLineRequests(dir, day31);
		// Answered as expired already, though the file still has the text.
		expect(findRequest(dir, day31, 'retry-1')).toMatchObject({ state: 'expired', body: null, request: null });
		expect(takeRequest(dir, day31, asked)).toMatchObject({ fresh: false, request: { state: 'expired' } });
		expect(readFileSync(file, 'utf8')).toContain('第一次沒寫成的話');
	} finally {
		chmodSync(dir, 0o700);
	}
	// The next check, a minute later: nothing else is past its 30 days, and the write is tried again.
	expireLineRequests(dir, day31 + 60_000);
	const kept = readFileSync(file, 'utf8');
	expect(kept).not.toContain('第一次沒寫成的話');
	expect(kept.trim().split('\n').map((line) => JSON.parse(line))).toMatchObject([{ kind: 'used', id: 'retry-1' }]);
});
