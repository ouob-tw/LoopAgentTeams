// The fake panel helper refuses what the real `board answer` refuses (CODING_STANDARDS.md): a flag
// given a value, a class that is none of the three, and a LINE agent answer without its class.
import { afterAll, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NODE, question } from '../harness.ts';

const dir = mkdtempSync(join(tmpdir(), 'lat-fake-helper-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const asked = question({ id: 'Q-1', consent_class: 'consent' });
const controller = { session_id: 's', hcom_name: 'luna', workspace: dir, questions_path: join(dir, 'q.md'), questions: [asked] };

function answer(...more: string[]) {
	writeFileSync(join(dir, 'helper.json'), JSON.stringify({ output: { controllers: [controller] } }));
	const run = Bun.spawnSync([NODE, join(import.meta.dir, '../fake-helper.mjs'), dir, 'board', 'answer', `--questions=${controller.questions_path}`, '--id=Q-1', '--revision=1', `--expected-section-sha256=${asked.section_sha256}`, '--text=好', ...more]);
	return { code: run.exitCode, out: JSON.parse(run.stdout.toString() || 'null') };
}

test('the fake helper takes the consent flag bare and refuses it with a value, as argparse does', () => {
	const line = ['--via=line', '--request-id=r-1', '--expected-class=consent'];
	expect(answer(...line, '--owner-consent')).toMatchObject({ code: 0, out: { status: 'submitted' } });
	for (const flag of ['--owner-consent=true', '--owner-consent=', '--owner-consent=false']) {
		expect([flag, answer(...line, flag)]).toMatchObject([flag, { code: 2, out: { status: 'error' } }]);
	}
	// The flag takes nothing after it either: what follows is another argument.
	expect(answer('--via=line', '--request-id=r-2', '--owner-consent', '--expected-class=consent')).toMatchObject({ code: 0, out: { status: 'submitted' } });
	expect(answer(...line)).toMatchObject({ code: 1, out: { status: 'consent_required', consent_class: 'consent' } });
	expect(answer('--via=line', '--request-id=r-3', '--expected-class=maybe').code).toBe(2);
	expect(answer('--via=line', '--request-id=r-4').out.status).toBe('error');
	expect(answer('--via=telegram', '--request-id=r-5').code).toBe(2);
});
