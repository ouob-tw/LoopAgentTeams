import { expect, test } from 'bun:test';
import { acknowledgedAfter, claudeCachedModelConfirmation, claudePicker, claudePickerOpen, modelUnchanged, nativeComposerEmpty, liveNativeSettings, nativePaneEvidence } from '../../src/lib/server/native-model-screen.ts';
import { resolveModelChoice } from '../../src/lib/server/model-resume.ts';

import { inputBoxEmpty, readClaudeScreen } from '../../src/lib/board/permissions.ts';

const footers = [
	['  Opus 5.6 L · ~/workspace · Ctx 16W · 7d 30…', '  ⏵⏵ bypass permissions on · 1 shell · ↓ to manage'],
	['  Opus 5.6 L · ~/workspace · Ctx 16W · 7d 30% · Cx', '  ⏵⏵ bypass permissions on (shift+tab to cycle)', '                      ✔ Update installed · /restart to apply'],
	['  Opus 5.6 L · ~/workspace · Ctx 16W · 7d 30% · Cx', '  ⏵⏵ bypass permissions on (shift+tab to cycle)', '                      new task? /clear to save 115.9k tokens']
];
for (const [index, width] of [46, 62, 119].entries()) {
	const rule = '─'.repeat(width);
	const frame = [rule, '❯', rule, ...footers[index]].join('\n');
	test('Claude with custom status at ' + width + ' columns accepts only the empty composer', () => {
		expect(nativeComposerEmpty('claude', frame)).toBe(true);
		expect(nativeComposerEmpty('claude', frame.replace('❯', '❯ unfinished draft'))).toBe(false);
		const overlay = frame + '\nDo you want to proceed?\n❯ 1. Yes\n  2. No';
		expect(nativeComposerEmpty('claude', overlay)).toBe(false);
		expect(inputBoxEmpty('claude', overlay)).toBe(false);
		expect(readClaudeScreen(frame).mode).toBe('bypassPermissions');
		expect(nativeComposerEmpty('claude', frame + '\nEffort\n──▲────────\nlow medium high xhigh max')).toBe(false);
	});
}
const codexPair = { model: 'gpt-6.1-terra', effort: 'low' };
const codexBox = '› \x1b[2mAsk Codex to do anything\x1b[0m\n\n  GPT 6.1 Terra L · ~/workspace · Ctx 2.1W ·…\n  ← for agents · ? for shortcuts';
const codexAck = '• Model changed to gpt-6.1-terra low for this\nsession only';
test('Claude session acknowledgement wins while the status line still shows the old model', () => {
	const rule = '─'.repeat(46);
	const frame = ['❯ /model', '  ⎿  Set model to Haiku 5.5 for this session', '     only',
		rule, '❯', rule, '  Sonnet 5.6 L · /project', '  ⏵⏵ auto mode on'].join('\n');
	expect(resolveModelChoice(null, null, undefined, nativePaneEvidence('claude', frame)))
		.toEqual({ model: 'claude-haiku-5-5', effort: 'low' });
});
test('Codex confirms an exact wrapped acknowledgement and ignores one followed by rejection', () => {
	const applied = codexAck + '\n\n' + codexBox;
	expect(acknowledgedAfter('codex', codexBox, applied, codexPair, 'model')).toBe(true);
	expect(acknowledgedAfter('codex', applied, applied, codexPair, 'model')).toBe(false);
	expect(acknowledgedAfter('codex', codexBox, codexAck + '\n■ Rejected\n' + codexBox, codexPair, 'model')).toBe(false);
	expect(liveNativeSettings('codex', applied)).toEqual(codexPair);
});
test('Codex footer normalizes an explicit zero minor version', () => {
	expect(liveNativeSettings('codex', codexBox.replace('6.1 Terra', '6.0 Astra')))
		.toEqual({ model: 'gpt-6-astra', effort: 'low' });
});

test('Codex does not confirm a quoted result from indented output', () => {
	const quote = '› What does this mean?\n  ' + codexAck.replace('\n', '\n  ');
	expect(acknowledgedAfter('codex', codexBox, quote + '\n' + codexBox, codexPair, 'model')).toBe(false);
});

test('Codex confirms a newly appended result when a scroll drops an older result', () => {
	const low = codexAck.replace('\n', ' ');
	const high = low.replace(' low ', ' high ');
	const medium = low.replace(' low ', ' medium ');
	const before = [low, medium, high, codexBox].join('\n');
	const after = [medium, high, low, codexBox].join('\n');
	expect(acknowledgedAfter('codex', before, after, codexPair, 'model')).toBe(true);
	expect(acknowledgedAfter('codex', after, after, codexPair, 'model')).toBe(false);
});
test('Codex accepts a truncated status only with its shortcuts footer', () => {
	const truncated = codexBox.replace(' · ~/workspace · Ctx 2.1W ·…', ' ·…');
	expect(nativeComposerEmpty('codex', truncated)).toBe(true);
	expect(nativeComposerEmpty('codex', truncated.replace('← for agents · ? for shortcuts', 'Do you want to proceed?'))).toBe(false);
	expect(nativeComposerEmpty('codex', truncated.replace('\x1b[2mAsk Codex to do anything\x1b[0m', 'Ask Codex to do anything'))).toBe(false);
});

test('Codex recognizes the cropped shortcut row with its warning counter', () => {
	const cropped = codexBox.replace(' · ~/workspace · Ctx 2.1W ·…', ' ·…')
		.replace('← for agents · ? for shortcuts', '← for agents      ⚠ 2 warnings · f2 to view');
	expect(nativeComposerEmpty('codex', cropped)).toBe(true);
});

test('Claude reads the selected ordinal when narrow layout shows one model at a time', () => {
	const frame = [
		'  Select model', '  Your pick is the default for new sessions.', '  For other models, use --model.',
		'    ↑ 3 more', '  ❯ 4.  Sonnet 5.6 ✔           Most',
		'                               efficient for', '                               simpler', '                               tasks',
		'    ↓ 2 more', '', '  ◐ Medium effort (default) ←/→ to adjust',
		'  Use /fast to turn on fast mode (Opus 5.5).',
		'  s to use this session only · enter to save', '  · esc to cancel'
	].join('\n');
	const picker = claudePicker(frame, 'model');
	expect(picker).toMatchObject({ selected: 3, windowed: true });
	expect(picker?.items).toHaveLength(6);
	expect(picker?.items[3]).toBe('Sonnet 5.6');
});

test('Claude recognizes the narrow cached-model dialog only for the selected target', () => {
	const frame = [
		'❯ /model', '─'.repeat(46), '  Switch model?', '  Your next response will be slower and use',
		'  more tokens', '', '  This conversation is cached for the', '  current model. Switching to Haiku 5.5',
		'  means the full history gets re-read.', '', '  ❯ 1. Yes, switch to Haiku 5.5',
		'    2. No, go back', '', '  enter to confirm · esc to cancel'
	].join('\n');
	expect(claudeCachedModelConfirmation(frame, 'claude-haiku-5-5')).toBe(true);
	expect(claudeCachedModelConfirmation(frame.replace('❯ 1.', '  1.').replace('2. No', '❯ 2. No'), 'claude-haiku-5-5')).toBe(false);
	expect(claudeCachedModelConfirmation(frame, 'claude-sonnet-5-6')).toBe(false);
});

test('Claude effort ownership ignores the cost hint that changes with an arrow', () => {
	const slider = '─▲────────────────────────────────────────';
	const base = ['  Effort', '  Faster                             Smarter', '  ' + slider,
		'  low     medium     high     xhigh      max', '                Ultracode  off',
		'                tab to toggle', '  ←/→ to adjust · s to use this session only',
		'  · enter to save · esc to cancel'];
	const low = [...base.slice(0, 4), '   ~0.7x the estimated cost of medium (the', '   default)', ...base.slice(4)].join('\n');
	const medium = [...base.slice(0, 4), '       The default effort for this model', ...base.slice(4)]
		.join('\n').replace(slider, '──────────▲───────────────────────────────');
	expect(claudePicker(low, 'effort')?.selected).toBe(0);
	expect(claudePicker(medium, 'effort')?.selected).toBe(1);
	expect(claudePicker(low, 'effort')?.items).toEqual(claudePicker(medium, 'effort')?.items);
});

test('Claude counts More models as navigation only in a narrow model picker', () => {
	const frame = [
		'  Select model', '  Your pick is the default for new sessions.', '  For other models, use --model.',
		'    ↑ 5 more', '  ❯ ▸   More models', '  Use /fast to turn on fast mode (Opus 5.5).',
		'  enter to expand · esc to cancel'
	].join('\n');
	const picker = claudePicker(frame, 'model');
	expect(picker).toMatchObject({ selected: 5, windowed: true });
	expect(picker?.items).toEqual(['', '', '', '', '', '']);
});

test('Claude only uses a single slider and ordered level labels, regardless of surrounding hints', () => {
	const base = ['  Effort', '  ─▲────────────────────────────────────────',
		'  low     medium     high     xhigh      max',
		'  ←/→ to adjust · s to use this session only', '  · enter to save · esc to cancel'];
	const first = base.join('\n');
	const repainted = [...base.slice(0, 3), '    Your provider has a different cost estimate',
		'  Space changes a new option', ...base.slice(3)].join('\n');
	expect(claudePicker(repainted, 'effort')).toEqual(claudePicker(first, 'effort'));
	expect(claudePicker(first + '\n\n  ', 'effort')).toEqual(claudePicker(first, 'effort'));
	expect(claudePicker(repainted.replace('─▲─', '─▲▲'), 'effort')).toBeNull();
	expect(claudePicker(repainted.replace('Space changes a new option', '❯ 1. Approve'), 'effort')).toBeNull();
});

test('Claude model menu identity ignores descriptions and uses its numbered option names', () => {
	const menu = ['  Select model', '  Pager hint',
		'    1. Haiku   Haiku 5.5 · Old hint', '  ❯ 2. Sonnet   Sonnet 5.6 · Rounded estimate',
		'  s to use this session only · enter to save · esc to cancel'].join('\n');
	expect(claudePicker(menu.replace('Old hint', 'New hint').replace('Rounded estimate', 'Some other explanation'), 'model'))
		.toEqual(claudePicker(menu, 'model'));
	expect(claudePicker(menu.replace('1. Haiku', '3. Haiku'), 'model')).toBeNull();
	const extended = menu.replace('Sonnet   Sonnet 5.6', 'Sonnet 5.6 Extended   Sonnet 5.6');
	expect(claudePicker(extended, 'model')?.items).toEqual(['Haiku 5.5', 'Sonnet 5.6 Extended']);
	const unknown = menu.replace('Sonnet   Sonnet 5.6', 'Nova   Sonnet 5.6');
	expect(claudePicker(unknown, 'model')?.items).toEqual(['Haiku 5.5', 'Nova']);
});

for (const width of [46, 47, 62, 119]) {
	test('Claude separates drafts, arbitrary status and native history at ' + width + ' columns', () => {
		const rule = '─'.repeat(width);
		const short = '─'.repeat(14);
		const mode = '  ⏵⏵ auto mode on (shift+tab to cycle)';
		const foot = ['  1. Build passing', '  2. API ready', '  ❯ main', '❯', mode];
		const before = [rule, '❯', rule, ...foot].join('\n');
		const draft = [rule, '❯ Please explain this terminal:', '  ' + short, '  ❯', '  ' + short, '  Why?', rule, mode].join('\n');
		const framedStatus = [rule, '❯ Save this draft', rule, short, '❯', short, mode].join('\n');
		const ack = ['❯ /model', '  ⎿ Set model to Sonnet 5.6 for this', '  session only'].join('\n');
		const pair = { model: 'claude-sonnet-5-6', effort: 'medium' };
		expect(nativeComposerEmpty('claude', draft)).toBe(false);
		expect(nativeComposerEmpty('claude', framedStatus)).toBe(false);
		expect(nativeComposerEmpty('claude', before)).toBe(true);
		expect(readClaudeScreen(before).mode).toBe('auto');
		expect(acknowledgedAfter('claude', before, ack + '\n' + before, pair, 'model')).toBe(true);
		const quote = ['❯ What does this mean?', '  ⎿ Set model to Sonnet 5.6 for this', '  session only',
			'     ◐ medium · /effort', rule, '❯', rule, '  Haiku 5.5 M · /project', mode].join('\n');
		expect(liveNativeSettings('claude', quote)).toEqual({ model: 'claude-haiku-5-5', effort: 'medium' });
	});
}

// A narrow pane that redraws leaves a second copy of earlier result rows in the scrollback (2.1.358 at 46 columns).
test('a closed model picker changed nothing although a redraw repeated an earlier model change', () => {
	const rule = '─'.repeat(46);
	const set = ['❯ /model', '  ⎿  Set model to Opus 5.5 for this session', '     only', ''];
	const composer = [rule, '❯', rule, '  Opus 5.5 M · ~/target'];
	const before = [...set, ...composer].join('\n');
	const after = [...set, ...set, '❯ /model', '  ⎿  Kept model as Opus 5.5', '', ...composer].join('\n');
	expect(modelUnchanged(before, after)).toBe(true);
	expect(modelUnchanged(before, [...set, ...set, ...composer].join('\n'))).toBe(false);
});

test('Claude recognizes the collapsed More models row with the recorded navigation footer and its wrapped form', async () => {
	const frame = await Bun.file(new URL('../fixtures/claude-model-picker-more-57.txt', import.meta.url)).text();
	for (const screen of [frame, frame.replace('expand · esc', 'expand ·\n  esc')]) {
		expect(claudePicker(screen, 'model')).toMatchObject({ selected: 5, windowed: true });
	}
	const expanded = frame.replace('▸', '▾').replace('enter to expand', 'enter to collapse');
	expect(claudePicker(expanded, 'model')).toBeNull();
	expect(claudePickerOpen(expanded)).toBe(true);
	const wide = expanded.replace('    ↑ 5 more', '    5. Haiku 5.5');
	expect(claudePickerOpen(wide)).toBe(true);
	expect(claudePickerOpen(wide.replace('5. Haiku 5.5', '❯ unrelated draft'))).toBe(false);
});

test('Claude refuses sends in expanded model menus without extending navigation', async () => {
	const numbered = await Bun.file(new URL('../fixtures/claude-model-picker-expanded-47.txt', import.meta.url)).text();
	const collapsed = await Bun.file(new URL('../fixtures/claude-model-picker-more-57.txt', import.meta.url)).text();
	const group = collapsed.replace('▸', '▾').replace('enter to expand', 'enter to\n  collapse');
	for (const screen of [numbered, group]) {
		expect(claudePickerOpen(screen)).toBe(true);
		expect(claudePicker(screen, 'model')).toBeNull();
	}
	const rule = '─'.repeat(47);
	const composer = [rule, '❯', rule, '  Opus 5.6 M · ~/target'].join('\n');
	for (const ending of [composer, composer.replace('❯', '❯ a draft'), 'Do you want to proceed?\n❯ 1. Yes\n  2. No']) {
		expect(claudePickerOpen(numbered + '\n' + ending)).toBe(false);
	}
});

test('Claude recognizes the cached dialog after the retained top of its model picker', async () => {
	const frame = await Bun.file(new URL('../fixtures/claude-switch-cached-recent-53.txt', import.meta.url)).text();
	const rejected = frame.replace('❯ 1.', '  1.').replace('2. No', '❯ 2. No');
	expect(claudeCachedModelConfirmation(frame, 'claude-sonnet-5-6')).toBe(true);
	const retained = frame.replace('Select model', 'Select model\n  Your pick is the default for new sessions. For\n  other models, use --model.\n    ↑ 1 more');
	expect(claudeCachedModelConfirmation(retained, 'claude-sonnet-5-6')).toBe(true);
	expect(claudeCachedModelConfirmation(rejected, 'claude-sonnet-5-6')).toBe(false);
	expect(claudeCachedModelConfirmation(frame, 'claude-haiku-5-5')).toBe(false);
	expect(claudePickerOpen(frame)).toBe(true);
	expect(claudePickerOpen(rejected)).toBe(true);
	expect(claudePickerOpen(frame.replace('❯ /model', '❯ quote this menu'))).toBe(false);
	expect(claudePickerOpen(frame.replace('  Select model', '  Select model\n  ❯ do not type here'))).toBe(false);
	expect(claudePickerOpen(frame + '\nDo you want to proceed?\n❯ 1. Yes\n  2. No')).toBe(false);
});

test('Claude confirms the fresh cached-model result across retained picker rows', async () => {
	const frame = await Bun.file(new URL('../fixtures/claude-switch-cached-ack-53.txt', import.meta.url)).text();
	const before = frame.slice(frame.indexOf('──', frame.indexOf('Set model'))).replace('Sonnet 5.6 M', 'Opus 5.6 M');
	const pair = { model: 'claude-sonnet-5-6', effort: 'medium' };
	expect(acknowledgedAfter('claude', before, frame, pair, 'model')).toBe(true);
	expect(acknowledgedAfter('claude', frame, frame, pair, 'model')).toBe(false);
	expect(acknowledgedAfter('claude', before, frame.replace('Select model', 'Select model\n  unrelated output'), pair, 'model')).toBe(false);
});

test('Claude can move back from More models beside a visible numbered model', async () => {
	const frame = await Bun.file(new URL('../fixtures/claude-model-picker-more-two-53.txt', import.meta.url)).text();
	const picker = claudePicker(frame, 'model');
	expect(picker).toEqual({ items: ['', '', '', '', 'Haiku 5.5', ''], selected: 5, windowed: true });
	expect(claudePicker(frame.replace('↑ 4 more', '↑ 3 more'), 'model')).toBeNull();
	expect(claudePicker(frame.replace('enter to expand', 'enter to collapse'), 'model')).toBeNull();
});

test('Claude navigates the compact one-row menu with both hidden counts below it', async () => {
	const frame = await Bun.file(new URL('../fixtures/claude-model-picker-compact-47.txt', import.meta.url)).text();
	expect(claudePicker(frame, 'model')).toMatchObject({ items: ['', 'Opus 5.6', '', '', '', ''], selected: 1, windowed: true });
	expect(claudePicker(frame.replace('↑ 1 more', '↑ 2 more'), 'model')).toBeNull();
});

test('Claude recognizes the current composer after a wide redraw retained an older rule and native result', async () => {
	const frame = await Bun.file(new URL('../fixtures/claude-model-result-wide-120.txt', import.meta.url)).text();
	expect(nativeComposerEmpty('claude', frame)).toBe(true);
	expect(liveNativeSettings('claude', frame)?.model).toBe('claude-sonnet-5-6');
	expect(nativeComposerEmpty('claude', frame.replace('❯ /effort', '❯ still typing'))).toBe(false);
});

test('Claude recognizes the compact effort chooser when the rail does not fit', async () => {
	const frame = await Bun.file(new URL('../fixtures/claude-effort-picker-compact-40.txt', import.meta.url)).text();
	expect(claudePicker(frame, 'effort')?.selected).toBe(2);
	expect(claudePickerOpen(frame)).toBe(true);
	expect(claudePicker(frame.replace('‹ high ›', '‹ random ›'), 'effort')).toBeNull();
});

test('Claude uses a fresh model ordinal only when a stale count preserves the established list', async () => {
	const frame = await Bun.file(new URL('../fixtures/claude-model-picker-stale-count-53.txt', import.meta.url)).text();
	expect(claudePicker(frame, 'model')).toBeNull();
	expect(claudePicker(frame, 'model', { items: ['', 'Opus 5.6', '', '', '', ''], selected: 1, windowed: true }))
		.toEqual({ items: ['', '', 'Fable 5.2', '', '', ''], selected: 2, windowed: true });
	expect(claudePicker(frame, 'model', { items: ['', 'Opus 5.6', '', '', ''], selected: 1, windowed: true })).toBeNull();
});

test('Claude counts a visible unselected More models row in the model window', async () => {
	const frame = await Bun.file(new URL('../fixtures/claude-model-picker-group-visible-62.txt', import.meta.url)).text();
	expect(claudePicker(frame, 'model')).toEqual({ items: ['', '', '', 'Sonnet 5.6', 'Haiku 5.5', ''], selected: 4, windowed: true });
});

test('Claude confirms a new effort receipt when older redraw rows precede the last model receipt', () => {
	const composer = ['─'.repeat(53), '❯', '─'.repeat(53), '  Sonnet 5.6 H · /project', '  ⏵⏵ bypass permissions on'].join('\n');
	const model = '❯ /model\n  ⎿ Set model to Sonnet 5.6 for this session only';
	const effort = '❯ /effort\n  ⎿ Set effort level to high (this session only): Comprehensive testing';
	const before = [effort, '❯ Reply once', '● Done', model, composer].join('\n');
	const after = ['older redraw', 'part of a turn', 'which wrapped', 'more lines', 'one more', '● Done', model, effort, composer].join('\n');
	const pair = { model: 'claude-sonnet-5-6', effort: 'high' };
	expect(acknowledgedAfter('claude', before, after, pair, 'effort')).toBe(true);
	expect(acknowledgedAfter('claude', after, after, pair, 'effort')).toBe(false);
});

test('Claude recognizes the one-arrow low endpoint of the compact effort chooser', async () => {
	const screen = await Bun.file(new URL('../fixtures/claude-effort-picker-compact-low-44.txt', import.meta.url)).text();
	expect(claudePicker(screen, 'effort')?.selected).toBe(0);
	expect(claudePickerOpen(screen)).toBe(true);
	expect(claudePicker(screen.replace('low ›', '‹ low'), 'effort')).toBeNull();
	expect(claudePicker(screen.replace('low ›', 'medium ›'), 'effort')).toBeNull();
});

test('Claude reserves the session-only Enter footer for the selected max endpoint', async () => {
	const screen = await Bun.file(new URL('../fixtures/claude-effort-picker-max-47.txt', import.meta.url)).text();
	expect(claudePicker(screen, 'effort')).toMatchObject({ selected: 4, effortAction: 'enter' });
	expect(claudePickerOpen(screen)).toBe(true);
	expect(claudePicker(screen.replace('enter to use this session', 'enter to save for this session'), 'effort')).toBeNull();
});

test('Claude uses the current count below More models despite a retained count above it', async () => {
	const screen = await Bun.file(new URL('../fixtures/claude-model-picker-group-compact-redraw-53.txt', import.meta.url)).text();
	expect(claudePicker(screen, 'model')).toEqual({ items: ['', '', '', '', '', ''], selected: 5, windowed: true });
});

test('Claude needs an established list to locate a collapsed group with no visible count', async () => {
	const screen = await Bun.file(new URL('../fixtures/claude-model-picker-group-no-count-44.txt', import.meta.url)).text();
	const previous = { items: ['', '', '', '', 'Haiku 5.5', ''], selected: 4, windowed: true as const };
	expect(claudePicker(screen, 'model')).toBeNull();
	expect(claudePicker(screen, 'model', previous)).toEqual({ items: ['', '', '', '', '', ''], selected: 5, windowed: true });
	expect(claudePickerOpen(screen)).toBe(true);
});

test('Claude recognizes an empty composer after consecutive native setting receipts', async () => {
	const frame = await Bun.file(new URL('../fixtures/claude-model-result-wrapped-44.txt', import.meta.url)).text();
	expect(nativeComposerEmpty('claude', frame)).toBe(true);
	expect(liveNativeSettings('claude', frame)?.model).toBe('claude-haiku-5-5');
	expect(nativeComposerEmpty('claude', frame.replace('❯ /effort', '❯ unfinished draft'))).toBe(false);
});

test('Claude keeps the known collapsed list size when only an old count remains above the group', async () => {
	const screen = await Bun.file(new URL('../fixtures/claude-model-picker-group-retained-count-58.txt', import.meta.url)).text();
	const previous = { items: ['Default (recommended)', '', '', '', '', ''], selected: 0, windowed: true as const };
	expect(claudePicker(screen, 'model', previous)).toEqual({ items: ['', '', '', '', '', ''], selected: 5, windowed: true });
});

test.each([
	['compact-low-44', 'low'],
	['compact-medium-44', 'medium'],
	['rail-max-53', 'max']
])('Claude recognizes Ultracode for send refusal in %s', async (name, effort) => {
	const frame = await Bun.file(new URL(`../fixtures/claude-effort-picker-ultracode-${name}.txt`, import.meta.url)).text();
	const picker = claudePicker(frame, 'effort');
	expect(picker?.items[picker.selected]).toBe(effort);
	expect(picker?.ultracodeOn).toBe(true);
	expect(picker?.effortAction).toBeUndefined();
	expect(claudePickerOpen(frame)).toBe(true);
});

test.each<[string, string, 's' | 'enter' | undefined]>([
	['off', 'low', 's'],
	['off', 'xhigh', 's'],
	['off', 'max', 'enter'],
	['on', 'low', undefined],
	['on', 'xhigh', undefined],
	['on', 'max', undefined],
])('Claude recognizes the wide %s toggle when %s is selected', async (toggle, effort, action) => {
	const frame = await Bun.file(new URL(`../fixtures/claude-effort-picker-wide-${toggle}-${effort}-80.txt`, import.meta.url)).text();
	const picker = claudePicker(frame, 'effort');
	expect(picker?.items[picker.selected]).toBe(effort);
	expect(Boolean(picker?.ultracodeOn)).toBe(toggle === 'on');
	expect(picker?.effortAction).toBe(action);
	expect(claudePickerOpen(frame)).toBe(true);
});
