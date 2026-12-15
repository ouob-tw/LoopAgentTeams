// The expected views were captured from 27315f5b with the same 17-kind log and clock.
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { appendWake } from '../../src/lib/server/wake-record.ts';
import { appendResult, closeResume, openResume } from '../../src/lib/server/resume-record.ts';
import { appendSwitch, appendStep, switchView } from '../../src/lib/server/switch-record.ts';
import { appendLaunch, settleLaunches } from '../../src/lib/server/launch-record.ts';
import { appendTo, openLog, readLines, type Line } from '../../src/lib/server/sent-log.ts';
import { openResumes, openSwitches, readAgentActions, readLaunches, readSent, readSwitches, wakesOf } from '../../src/lib/server/sent-views.ts';

const now = Date.parse('2026-12-10T04:01:00Z');
const wait = 60_000;
const id = 'session-a';
const fixture = join(import.meta.dir, '../fixtures/sent-log.jsonl');
let dir: string;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), 'lat-records-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

test('all 17 historical line kinds still produce the same ordered views', () => {
	copyFileSync(fixture, join(dir, 'sent-log.jsonl'));
	const lines = readLines(dir, now);
	expect(new Set(lines.map((line) => line.kind)).size).toBe(17);
	const views = {
		sent: readSent(lines, id, now, wait),
		launches: readLaunches(lines, now, wait),
		switches: readSwitches(lines, id, now, wait),
		wakes: wakesOf(lines, now, wait),
		resumes: openResumes(lines, now, wait),
		open: openSwitches(lines, now, wait),
		actions: readAgentActions(lines, id)
	};
	expect(views).toEqual(JSON.parse(readFileSync(join(import.meta.dir, '../fixtures/sent-views.json'), 'utf8')));
});

test('a live read follows a switch across its wake and resume, alongside a new launch', () => {
	const lines: Line[] = readFileSync(fixture, 'utf8').trim().split('\n').map((raw) => JSON.parse(raw));
	const log = openLog(dir, now);
	const append = appendTo(dir);
	try {
		appendSwitch(append, lines.filter((line) => line.kind === 'switch').find((line) => line.id === 's2')!);
		appendStep(append, 's2', { state: 'stopped' }, now);
		expect(switchView(log.lines, 's2', now, wait)?.state).toBe('stopped');
		appendWake(append, lines.filter((line) => line.kind === 'wake').find((line) => line.id === 'w2')!);
		expect(wakesOf(log.lines, now, wait)[0]).toMatchObject({ id: 'w2', open: true, outcome: 'pending' });
		appendResult(append, lines.find((line) => line.kind === 'resume-result')!);
		expect(openResume(log.lines, id, now, wait)?.outcome).toBe('started');
		expect(switchView(log.lines, 's2', now, wait)?.state).toBe('resuming');
		closeResume(append, 'w2', 'succeeded', now);
		expect(openResume(log.lines, id, now, wait)).toBeNull();
		expect(switchView(log.lines, 's2', now, wait)?.state).toBe('done');
		appendLaunch(append, lines.find((line) => line.kind === 'launch')!);
		expect(readLaunches(log.lines, now, wait)[0]?.state).toBe('starting');
		expect(settleLaunches(log, [{
			hcom_name: 'luna', session_id: id, client: 'codex', workspace: '/work/project',
			questions_path: '/work/project/questions.md', questions: [], notification_pending: false, error: null,
			herdr_workspace: 'ws-1', herdr_tab: 'tab-1', herdr_pane: 'pane-1'
		}], [], now)).toBeNull();
		expect(readLaunches(log.lines, now, wait)[0]).toMatchObject({ state: 'active', controllerId: id });
		expect(readLines(dir, now)).toEqual(log.lines);
	} finally {
		log.close();
	}
});
