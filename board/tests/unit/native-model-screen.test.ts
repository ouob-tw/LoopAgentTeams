import { expect, test } from 'bun:test';
import { acknowledgedAfter, claudeCachedModelConfirmation, claudePicker, claudePickerOpening, nativeComposerEmpty, liveNativeSettings } from '../../src/lib/server/native-model-screen.ts';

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

test('Claude waits for a narrow model picker to finish drawing after its echoed command', () => {
	const start = ['❯ /model', '─'.repeat(46), '  Select model', '  Your pick is the default for new sessions.',
		'  For other models, use --model.', '    ↑ 3 more', '  ❯ 4.  Sonnet 5.6 ✔           Most'].join('\n');
	expect(claudePickerOpening(start, 'model')).toBe(true);
	expect(claudePickerOpening(start + '\n❯ typed draft', 'model')).toBe(false);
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

test('Claude waits when only its submitted autocomplete row has painted', () => {
	const rule = '─'.repeat(46);
	const frame = [rule, '❯', rule, "  ❯ /effort           Set the model's effort"].join('\n');
	expect(claudePickerOpening(frame, 'effort')).toBe(true);
	expect(claudePickerOpening(frame.replace('❯\n', '\n'), 'effort')).toBe(true);
	expect(claudePickerOpening(frame.replace('❯\n', '❯ typed draft\n'), 'effort')).toBe(false);
	expect(claudePickerOpening(frame.replace('/effort', '/model'), 'effort')).toBe(false);
});

test('Claude waits on its bottom autocomplete choice during a redraw without requiring old frame contents', () => {
	const rule = '─'.repeat(46);
	const opening = ['❯ /model', '  ⎿ Set model to Haiku 5.5 for this session', '  only', rule,
		'  Terminal status repaint', rule, "  ❯ /effort           Set the model's effort"].join('\n');
	expect(claudePickerOpening(opening, 'effort')).toBe(true);
	expect(claudePickerOpening(opening + '\n                    continued detail', 'effort')).toBe(true);
	expect(claudePickerOpening(opening.replace('Terminal status repaint', '❯ a draft'), 'effort')).toBe(false);
	expect(claudePickerOpening(opening + '\n❯ 2. No, go back', 'effort')).toBe(false);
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
