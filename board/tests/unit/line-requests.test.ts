// The LINE agent pass's request record (line-requests.ts) past its 30 days: what a request asked and
// was answered is dropped, but its ID stays used, so a late retry cannot run it again.
import { afterAll, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { findRequest, LINE_REQUESTS_FILE, requestHash, takeRequest } from '../../src/lib/server/line-requests.ts';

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
