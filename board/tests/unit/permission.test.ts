// What a resume adds to the arguments hcom stored: to keep a Claude or Codex session's permission mode, or, for the board's restart, to bring a Claude session back in bypass permissions.
import { expect, test } from 'bun:test';
import { agyInputFrame, agyInputText, inputBoxEmpty } from '../../src/lib/board/permissions.ts';
import { bypassArgs, codexKeepArgs, permissionArgs } from '../../src/lib/server/permission.ts';

test('the mode is added when the stored arguments leave it to the default or give another', () => {
	expect(permissionArgs([], 'bypassPermissions')).toEqual(['--permission-mode', 'bypassPermissions']);
	expect(permissionArgs(['--model', 'claude-opus-5-5', '--effort', 'medium'], 'bypassPermissions')).toEqual(['--permission-mode', 'bypassPermissions']);
	expect(permissionArgs([], 'auto')).toEqual(['--permission-mode', 'auto']);
	// The last `--permission-mode` is the one Claude takes.
	expect(permissionArgs(['--permission-mode', 'auto', '--permission-mode', 'plan'], 'auto')).toEqual(['--permission-mode', 'auto']);
	expect(permissionArgs(['--permission-mode=bypassPermissions'], 'default')).toEqual(['--permission-mode', 'default']);
});

test('nothing is added when the stored arguments give the mode already', () => {
	expect(permissionArgs(['--dangerously-skip-permissions'], 'bypassPermissions')).toEqual([]);
	expect(permissionArgs(['--permission-mode', 'plan'], 'plan')).toEqual([]);
	expect(permissionArgs(['--permission-mode=auto'], 'auto')).toEqual([]);
});

test('nothing is added for a mode not known, or not recorded', () => {
	expect(permissionArgs([], null)).toEqual([]);
	expect(permissionArgs([], 'everything')).toEqual([]);
	expect(permissionArgs([], '--dangerously-skip-permissions')).toEqual([]);
});

const DISABLE_BYPASS = '{"permissions":{"disableBypassPermissionsMode":"disable"}}';

test('stored with the bypass flag, another mode also turns bypass permissions off, which lets the mode win', () => {
	const forced = ['--dangerously-skip-permissions', '--model', 'claude-opus-5-5'];
	expect(permissionArgs(forced, 'auto')).toEqual(['--settings', DISABLE_BYPASS, '--permission-mode', 'auto']);
	expect(permissionArgs(forced, 'plan')).toEqual(['--settings', DISABLE_BYPASS, '--permission-mode', 'plan']);
	// Resumed so before: hcom stored those too; only a changed mode is added again.
	const before = [...forced, '--settings', DISABLE_BYPASS, '--permission-mode', 'auto'];
	expect(permissionArgs(before, 'auto')).toEqual([]);
	expect(permissionArgs(before, 'default')).toEqual(['--permission-mode', 'default']);
	// Other settings of its own are not the one that turns bypass permissions off.
	expect(permissionArgs([...forced, '--settings', '{}', '--permission-mode', 'auto'], 'auto')).toEqual(['--settings', DISABLE_BYPASS, '--permission-mode', 'auto']);
});

test("a Codex session's mode is given again on a resume, with hcom's folder for a sandboxed one", () => {
	expect(codexKeepArgs({ approval: 'on-request', sandbox: 'workspace-write', reviewer: 'user' }, ['--yolo'], '/h/.hcom')).toEqual([
		'-c', 'default_permissions=":workspace"', '-c', 'approval_policy="on-request"', '-c', 'approvals_reviewer="user"', '--add-dir', '/h/.hcom'
	]);
	expect(codexKeepArgs({ approval: 'never', sandbox: 'danger-full-access', reviewer: 'user' }, [], '/h/.hcom')).toEqual([
		'-c', 'default_permissions=":danger-full-access"', '-c', 'approval_policy="never"', '-c', 'approvals_reviewer="user"'
	]);
	// Forced by the stored --yolo already: nothing added.
	expect(codexKeepArgs({ approval: 'never', sandbox: 'danger-full-access', reviewer: 'user' }, ['--model', 'x', '--yolo'], '/h/.hcom')).toEqual([]);
	// hcom repeats what an earlier resume added: the folder is not given twice.
	expect(codexKeepArgs({ approval: 'on-request', sandbox: 'workspace-write', reviewer: 'auto_review' }, ['--add-dir', '/h/.hcom'], '/h/.hcom')).toEqual([
		'-c', 'default_permissions=":workspace"', '-c', 'approval_policy="on-request"', '-c', 'approvals_reviewer="auto_review"'
	]);
	// A mode the board does not switch to, or a record that cannot tell, is left to the stored arguments.
	expect(codexKeepArgs({ approval: 'on-request', sandbox: 'read-only', reviewer: 'user' }, [], '/h/.hcom')).toEqual([]);
	expect(codexKeepArgs({ approval: 'on-request', sandbox: 'workspace-write' }, [], '/h/.hcom')).toEqual([]);
	expect(codexKeepArgs(null, [], '/h/.hcom')).toEqual([]);
});

test('a Claude restart comes back in bypass permissions whatever the stored arguments narrow it to', () => {
	expect(bypassArgs([])).toEqual(['--dangerously-skip-permissions']);
	expect(bypassArgs(['--permission-mode', 'manual'])).toEqual(['--dangerously-skip-permissions']);
	expect(bypassArgs(['--dangerously-skip-permissions'])).toEqual([]);
	// The last settings win: given again without the key that turns bypass permissions off, the rest kept.
	expect(bypassArgs(['--settings', DISABLE_BYPASS, '--dangerously-skip-permissions'])).toEqual(['--settings', '{"permissions":{}}']);
	expect(bypassArgs(['--settings={"model":"opus","permissions":{"disableBypassPermissionsMode":"disable","deny":["Bash(rm:*)"]}}'])).toEqual([
		'--settings',
		'{"model":"opus","permissions":{"deny":["Bash(rm:*)"]}}',
		'--dangerously-skip-permissions'
	]);
	expect(bypassArgs(['--settings', DISABLE_BYPASS, '--settings', '{}'])).toEqual(['--dangerously-skip-permissions']);
});

test('a Claude restart that cannot come back in bypass permissions is refused', () => {
	expect(bypassArgs(['--restricted'])).toMatchObject({ refuse: expect.stringContaining('--restricted') });
	expect(bypassArgs(['--settings', 'locked.json'])).toMatchObject({ refuse: expect.stringContaining('locked.json') });
	expect(bypassArgs(['--settings', '[1]'])).toMatchObject({ refuse: expect.stringContaining('[1]') });
});

const clippedAgyFooters = [
	'Gemini Neon M · ~/LoopAgentTeams · Ctx 15W · 5',
	'Gemini Neon M · ~/LoopAgentTeams · Ctx 29.4W ·',
	'Gemini Neon H · ~/LoopAgentTeams · Ctx 43.3W ·',
	'Gemini Neon M · ~/LoopAgentTeams · Ct',
	'Gemini Neon M · ~/LoopAgentTeams',
	'Gemini Neon M · ~/LoopAgentTe',
	'Gemini Neon H · ~/LoopAgentTeams(自動) · Ctx 44W · 5',
	'Gemini Neon H · ~/LoopAgentTeams(跳過確認)',
	'Gemini Neon H · ~/LoopAgentTeams(自',
	'Gemini Neon H · ~/LoopAgentTeams(跳過確'
];

// Recorded from w4K:p3 in ouob-tw/LoopAgentTeams-work#1178.
const agyBackgroundScreen = `─────────────────────────────────────────────────────────────
>
─────────────────────────────────────────────────────────────
> ● [15:07:18] cd /home/swy/course && pd run --ite... running
─────────────────────────────────────────────────────────────
Gemini Neon H · ~/course(bypass) · Ctx 36.8W · 5h 89% · 7d 94`;

test('agy sees an empty composer above the background command in the recorded screen', () => {
	expect(agyInputText(agyBackgroundScreen)).toBe('');
	expect(inputBoxEmpty('agy', agyBackgroundScreen)).toBe(true);
});

const [agyBorder, , , agyBackgroundRow, , agyBackgroundFooter] = agyBackgroundScreen.split('\n');

test.each(['keep this draft', 'keep this draft\n  and this line', agyBackgroundRow.slice(2)])(
	'agy reads the real draft above the background command: %s', (draft) => {
		const screen = agyBackgroundScreen.replace('\n>\n', `\n> ${draft}\n`);
		expect(agyInputText(screen)).toBe(draft);
		expect(inputBoxEmpty('agy', screen)).toBe(false);
	}
);

test('agy treats status-shaped text in a lone composer as a draft', () => {
	const screen = [agyBorder, agyBackgroundRow, agyBorder, agyBackgroundFooter].join('\n');
	expect(agyInputText(screen)).toBe(agyBackgroundRow.slice(2));
	expect(inputBoxEmpty('agy', screen)).toBe(false);
});

test.each(['> ', '  '])('agy skips a background frame with multiple commands and a %j row prefix', (prefix) => {
	const screen = agyBackgroundScreen.replace(agyBackgroundRow, `${agyBackgroundRow}\n${prefix}● [15:08:19] bun run dev running`);
	expect(agyInputFrame(screen)).toEqual({ text: '', first: 1, end: 2 });
	expect(inputBoxEmpty('agy', screen)).toBe(true);
});

test('agy does not skip a frame containing status-shaped text and an ordinary draft line', () => {
	const draft = `${agyBackgroundRow}\n  keep this line`;
	const screen = agyBackgroundScreen.replace(agyBackgroundRow, draft);
	expect(agyInputText(screen)).toBe(draft.slice(2));
	expect(inputBoxEmpty('agy', screen)).toBe(false);
});

test.each([
	['composer top border', agyBackgroundScreen.split('\n').slice(1).join('\n')],
	['composer bottom border', [agyBorder, '>', agyBackgroundRow, agyBorder, agyBackgroundFooter].join('\n')],
	['background bottom border', [agyBorder, '>', agyBorder, agyBackgroundRow, agyBackgroundFooter].join('\n')],
	['footer', agyBackgroundScreen.split('\n').slice(0, -1).join('\n')]
])('agy cannot certify an empty composer without the %s', (_missing, screen) => {
	expect(inputBoxEmpty('agy', screen)).toBe(false);
});

for (const footer of clippedAgyFooters) {
	test(`agy reads a narrow input frame ending in ${footer}`, () => {
		const rule = '─'.repeat(footer.length);
		expect(agyInputFrame([rule, '>', rule, footer].join('\n'))).toEqual({ text: '', first: 1, end: 2 });
		expect(agyInputFrame([rule, '> keep this', '  wrapped draft', rule, footer].join('\n')))
			.toEqual({ text: 'keep this\n  wrapped draft', first: 1, end: 3 });
	});
}

test('agy reads an uncut footer with the permission mode attached to the path', () => {
	const rule = '─'.repeat(80);
	const footer = 'Gemini Neon H · ~/LoopAgentTeams(自動) · Ctx 44W · 5h 95%';
	expect(agyInputFrame([rule, '>', rule, footer].join('\n'))).toEqual({ text: '', first: 1, end: 2 });
});

test('agy needs both matching borders, a prompt and a status row at the bottom', () => {
	const footer = clippedAgyFooters[0];
	const rule = '─'.repeat(46);
	for (const rows of [
		['partial repaint', '>'],
		['>', rule, footer],
		[rule, '>', footer],
		[rule.slice(1), '>', rule, footer],
		[rule, 'ordinary output', rule, footer],
		[rule, '>', rule],
		[rule, '>', rule, 'Build report · /tmp · Cached artifacts'],
		[rule, '>', rule, 'Gemini Neon M · ~/LoopAgentTeams · Notes'],
		[rule, '>', rule, footer, 'still drawing']
	]) expect(agyInputFrame(rows.join('\n'))).toBeNull();
});
