// What the board shows of an unattended controller's DECIDE: (#936): the new LAT names question IDs,
// read back as titles from the question records (a worktree's from the main checkout's shared .lat);
// an old controller's question text is shown as written.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, expect, test } from 'bun:test';
import { CONTROLLER_ENDING, decideQuestion } from '../../src/lib/server/automation-agent.ts';

const root = mkdtempSync(join(tmpdir(), 'lat-board-decide-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const record = (dir: string, id: string, body: string) => {
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, `${id}.md`), body);
};

test('the controller ending asks for question IDs, as the LAT Stop hook requires', () => {
	expect(CONTROLLER_ENDING).toContain('DECIDE: <題號> r<N>');
	expect(CONTROLLER_ENDING).not.toContain('DECIDE: <問題>');
});

test('a controller in a worktree: IDs resolve from the main checkout\'s shared .lat/decisions', () => {
	const main = join(root, 'repo');
	mkdirSync(main);
	const git = (...args: string[]) => execFileSync('git', ['-C', main, ...args], { stdio: 'ignore' });
	git('init', '-q');
	git('-c', 'user.name=t', '-c', 'user.email=t@example.test', 'commit', '-q', '--allow-empty', '-m', 'init');
	git('worktree', 'add', '-q', join(main, '.worktrees/w1'));
	record(join(main, '.lat/decisions'), 'D3', '# D3 要不要部署\n\n- status: pending\n- version: r1\n- question: 要不要部署到正式站\n\n## Card\n\n- question: not this\n');
	record(join(main, '.lat/decisions'), 'D4', '# D4 只有標題\n\n- status: pending\n');
	expect(decideQuestion('D3 r1, D4 r2', join(main, '.worktrees/w1'))).toBe('要不要部署到正式站（D3 r1）；只有標題（D4 r2）');
	expect(decideQuestion('D3 r1', main)).toBe('要不要部署到正式站（D3 r1）');
});

test('a folder outside git, and the old v2 records', () => {
	const plain = join(root, 'plain');
	record(join(plain, '.lat/v2/decisions'), 'D9', '# D9 x\n\n- question: 舊版位置的題目\n');
	expect(decideQuestion('D9 r1、D10 r1', plain)).toBe('舊版位置的題目（D9 r1）；D10 r1');
});

test.each([
	['an old controller\'s question text', '11 月的維護費要開幾張發票？請回覆 1 張或 2 張。'],
	['IDs with the title already written', 'X-1 r1 · 標題'],
	['the placeholder for an empty question', '（Agent 沒寫問題內容，請打開 Agent 看對話）']
])('%s is shown as written', (_label, text) => {
	expect(decideQuestion(text, join(root, 'nowhere'))).toBe(text);
});
