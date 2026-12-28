import { effortShort, modelShort } from '../board/models.ts';
import { claudeComposerEmpty, inputBoxEmpty } from '../board/permissions.ts';
import { screenLines } from '../board/screen.ts';

export type NativeClient = 'claude' | 'codex';
export type NativePair = { model: string; effort: string };
export type PickerKind = 'model' | 'effort';
export type Picker = { items: string[]; selected: number; shape: string; windowed?: true };
const EFFORT = ['low', 'medium', 'high', 'xhigh', 'max'];
const CODEX_ACK = /^• Model changed to \S+ \S+ for this session only$/;
const CLAUDE_MODEL_ACK = /^⎿ Set model to (?:Opus|Sonnet|Haiku|Fable) \d+(?:\.\d+)* for this session only$/;

export function nativeComposerEmpty(client: NativeClient, screen: string): boolean {
	return client === 'claude' ? claudeComposerEmpty(screen) : inputBoxEmpty(client, screen);
}

const plainRows = (screen: string) => screenLines(screen).map((row) => row.map((part) => part.text).join(''));

export function supportsNativeModel(client: NativeClient, version: string): boolean {
	const [major, minor, patch] = version.split('.').map(Number);
	return client === 'claude'
		? major > 2 || (major === 2 && (minor > 1 || (minor === 1 && patch >= 257)))
		: major > 0 || minor >= 180;
}

const PICKER_FOOTER = {
	model: /^(?:↑\/↓ to navigate · )?s to use this session only · enter to save · esc to cancel$/,
	effort: /^(?:←\/→ to adjust · )?s to use this session only · enter to save · esc to cancel$/
};

/** On a short terminal Claude shows a window of the model list and counts hidden rows. */
function claudeModelWindow(menu: string[]): Picker | null {
	const first = menu.findIndex((row) => /^\s*(?:❯\s*)?\d+\.\s+/.test(row));
	const up = menu.findIndex((row) => /^\s*↑ \d+ more\s*$/.test(row));
	const down = menu.findIndex((row) => /^\s*↓ \d+ more\s*$/.test(row));
	if (first < 0 || (up < 0 && down < 0) || (up >= 0 && up >= first) || (down >= 0 && down <= first)) return null;
	const count = (index: number) => index < 0 ? 0 : Number(menu[index].match(/\d+/)?.[0]);
	const before = count(up);
	const after = count(down);
	const options = menu.slice(first, down < 0 ? undefined : down).flatMap((row) => {
		const match = /^\s*(❯\s*)?(\d+)\.\s+(Default(?: \(recommended\))?|(?:Opus|Sonnet|Haiku|Fable) \d+(?:\.\d+)*)(?=\s|$)/.exec(row);
		return match ? [{ selected: Boolean(match[1]), ordinal: Number(match[2]), label: match[3] }] : [];
	});
	const total = before + options.length + after;
	if (!options.length || total > 12 || options.some((option, index) => option.ordinal !== before + index + 1) ||
		options.filter((option) => option.selected).length !== 1) return null;
	const items = Array<string>(total).fill('');
	for (const option of options) items[option.ordinal - 1] = option.label;
	return { items, selected: options.find((option) => option.selected)!.ordinal - 1, shape: String(total), windowed: true };
}

function claudeMoreModels(rows: string[], heading: number): Picker | null {
	if (heading < 0 || !/^enter to expand · esc to cancel$/.test(rows.at(-1)?.trim() ?? '')) return null;
	const panel = rows.slice(heading + 1, -1).map((row) => row.trim()).filter(Boolean);
	const selected = panel.indexOf('❯ ▸   More models');
	if (selected < 1 || panel.some((row, index) => row.startsWith('❯') && index !== selected)) return null;
	const count = /^↑ (\d+) more$/.exec(panel[selected - 1]);
	const above = Number(count?.[1]);
	if (!Number.isInteger(above) || above < 1 || above >= 12) return null;
	const items = Array<string>(above + 1).fill('');
	return { items, selected: above, shape: String(items.length), windowed: true };
}

export function claudePicker(screen: string, kind: PickerKind): Picker | null {
	const rows = screen.trimEnd().split('\n');
	const heading = rows.findLastIndex((row) => row.trim() === (kind === 'model' ? 'Select model' : 'Effort'));
	if (heading < 0) return null;
	const footer = PICKER_FOOTER[kind];
	const footerRows = [1, 2, 3].find((count) => footer.test(rows.slice(-count).map((row) => row.trim()).join(' ')));
	if (!footerRows) return kind === 'model' ? claudeMoreModels(rows, heading) : null;
	const menu = rows.slice(heading + 1, -footerRows);
	if (menu.some((row) => row.trimStart().startsWith('❯') && (kind === 'effort' || !/^\s*❯\s*\d+\.\s+/.test(row)))) return null;
	const costHint = /^(?:The default effort for this model|~[\d.]+x the estimated cost of medium(?: \(the(?: default\))?)?)$/;
	const shapeRows = kind === 'effort' ? menu.filter((line, index) =>
		!costHint.test(line.trim()) && !(line.trim() === 'default)' && costHint.test(menu[index - 1]?.trim() ?? ''))) : menu;
	const shape = shapeRows.map((row) => row.trim().replace(/^❯\s*/, '')
		.replace(/[─▲]{8,}/, '─').replace(/^[○◐●◉]\s+\w+ effort(?: \([^)]*\))? ←\/→ to adjust$/, '◐ effort')).filter(Boolean).join('\n');
	if (kind === 'effort') {
		const marker = menu.find((row) => /─+▲|▲─+/.test(row));
		const labels = menu.find((row) => /\blow\s+medium\s+high\s+xhigh\s+max\b/.test(row));
		if (!marker || !labels) return null;
		const at = marker.indexOf('▲');
		const offsets = EFFORT.map((level) => labels.indexOf(level));
		const selected = offsets.reduce((best, offset, index) => Math.abs(at - offset) < Math.abs(at - offsets[best]) ? index : best, 0);
		return Math.abs(at - offsets[selected]) <= 4 ? { items: EFFORT, selected, shape } : null;
	}
	if (menu.some((row) => /^\s*[↑↓] \d+ more\s*$/.test(row))) return claudeModelWindow(menu);
	const options = menu.flatMap((row) => {
		const option = /^\s*(❯\s*)?(\d+)\.\s+(\S.*?)\s{2,}(.+)$/.exec(row);
		if (!option) return [];
		const label = option[4].match(/^(?:Opus|Sonnet|Haiku|Fable) \d+(?:\.\d+)*/)?.[0] ?? option[3].replace(/\s*✔$/, '');
		return [{ label, ordinal: Number(option[2]), selected: Boolean(option[1]) }];
	});
	if (!options.length || options.some((option, index) => option.ordinal !== index + 1) || options.filter((option) => option.selected).length !== 1)
		return null;
	return { items: options.map((option) => option.label), selected: options.findIndex((option) => option.selected), shape };
}

export function pickerGoal(picker: Picker, kind: PickerKind, chosen: string): number {
	return picker.items.indexOf(kind === 'model' ? modelShort(chosen) : chosen);
}

function history(client: NativeClient, screen: string): string[] {
	const rows = plainRows(screen);
	const composer = rows.findLastIndex((row) => row.startsWith(client === 'claude' ? '❯' : '›'));
	const events: string[] = [];
	for (const line of rows.slice(0, composer)) {
		const row = line.trim().replace(/\s+/g, ' ');
		if (!row || /^─{8,}$/.test(row) || /^\s{5,}[○◐●◉]\s+\w+\s+·\s+\/effort\s*$/.test(line)) continue;
		if (/^\s{3,}\S/.test(line) && /^(?:⎿ Set effort level to |• Model changed to )/.test(events.at(-1) ?? '') && !/^[❯›•■⎿]/.test(row)) {
			events[events.length - 1] += ' ' + row;
		} else events.push(row);
	}
	// Narrow panes can wrap the result without indenting its continuation.
	// Only join an exact native result, and never skip a later event.
	const exact = client === 'codex' ? CODEX_ACK : CLAUDE_MODEL_ACK;
	for (let i = events.length - 2; i >= 0; i--) {
		if (!/^([•] Model changed to |⎿ Set model to )/.test(events[i]) || exact.test(events[i])) continue;
		for (let count = 2; count <= 4 && i + count <= events.length; count++) {
			const joined = events.slice(i, i + count).join(' ');
			if (!exact.test(joined)) continue;
			events.splice(i, count, joined);
			break;
		}
	}
	return events;
}

function latestResult(client: NativeClient, rows: string[]): string | undefined {
	const result = client === 'codex' ? /^(?:• Model changed to |■)/ : /^⎿/;
	const index = rows.findLastIndex((row) => result.test(row));
	if (index < 0) return undefined;
	return rows[index];
}

const modelAck = (model: string) => `⎿ Set model to ${modelShort(model)} for this session only`;
const effortAck = (effort: string) => `⎿ Set effort level to ${effort} (this session only)`;
const codexAck = (pair: NativePair) => `• Model changed to ${pair.model} ${pair.effort} for this session only`;
const isEffortAck = (row: string | undefined, effort: string) => row === effortAck(effort) || row?.startsWith(effortAck(effort) + ': ') === true;

/** The running client's explicit result agrees with its live settings indicator. */
export function nativePairShown(client: NativeClient, screen: string, pair: NativePair): boolean {
	const rows = plainRows(screen);
	const events = history(client, screen);
	const latest = latestResult(client, events);
	if (client === 'codex') {
		if (latest !== codexAck(pair)) return false;
		const composer = rows.findLastIndex((row) => row.startsWith('›'));
		const model = modelShort(pair.model).toLowerCase();
		const efforts = [pair.effort, effortShort(pair.effort).toLowerCase()];
		const labels = [model, model.replaceAll('-', ' '), pair.model.toLowerCase()];
		return composer >= 0 && rows.slice(composer + 1).some((row) => {
			const shown = row.trim().split(' · ')[0];
			return labels.some((label) => efforts.some((effort) =>
				[label + ' ' + effort, label + ' ' + effort + ' fast'].includes(shown.toLowerCase())));
		});
	}
	const composer = rows.findLastIndex((row) => row.trim() === '❯');
	const shown = /^\s*[○◐●◉]\s+(\w+)\s+·\s+\/effort\s*$/.exec(rows[composer - 2] ?? '')?.[1];
	if (shown !== pair.effort) return false;
	const model = events.findLast((row) => row.startsWith('⎿ Set model to '));
	return model === modelAck(pair.model) && (latest === model || isEffortAck(latest, pair.effort));
}

/** The active picker frame starts at its own heading. The conversation above can repaint freely. */
export function claudePickerFrame(screen: string, kind: PickerKind): string {
	const rows = screen.trimEnd().split('\n');
	const title = kind === 'model' ? 'Select model' : 'Effort';
	return rows.slice(rows.findLastIndex((row) => row.trim() === title)).join('\n');
}

const claudeRule = /^\s*─{8,}\s*$/;
const pickerRule = /^\s*▔{8,}\s*$/;
const pickerHeading = (kind: PickerKind) => kind === 'model' ? 'Select model' : 'Effort';

/** Before keys are allowed, a repaint can contain our submitted command or an incomplete picker. */
export function claudePickerOpening(screen: string, kind: PickerKind): boolean {
	const rows = screen.trimEnd().split('\n');
	const composer = rows.findLastIndex((row, index) => row.startsWith('❯') && claudeRule.test(rows[index - 1] ?? ''));
	if (composer >= 1 && rows[composer].slice(1).trim() === '/' + kind) {
		// Autocomplete above the composer is harmless. Below it, keep the normal empty-footer proof.
		const blank = [...rows];
		blank[composer] = '❯';
		if (!claudeRule.test(blank[composer + 1] ?? '')) blank.splice(composer + 1, 0, blank[composer - 1]);
		if (nativeComposerEmpty('claude', blank.join('\n'))) return true;
	}
	const autocomplete = kind === 'model' ? /^❯ \/model {2,}Switch model\b/ : /^❯ \/effort {2,}Set the model's effort$/;
	const picked = rows.findLastIndex((row) => autocomplete.test(row.trim()));
	const divider = rows.findLastIndex((row, index) => index < picked && claudeRule.test(row));
	const top = rows.findLastIndex((row, index) => index < divider && claudeRule.test(row));
	if (top >= 0 && rows.slice(top + 1, picked).every((line) =>
		!line.trim() || claudeRule.test(line) || ['❯', '❯ /' + kind].includes(line.trim())) &&
		rows.slice(picked + 1).every((row) => !row.trim())) return true;
	const heading = rows.findLastIndex((row) => row.trim() === pickerHeading(kind));
	const ownCommand = '❯ /' + kind;
	if (heading < 0) {
		const last = rows.map((row) => row.trim()).filter(Boolean).slice(-2);
		return last.at(-1) === ownCommand || (last[0] === ownCommand && claudeRule.test(last[1] ?? ''));
	}
	const above = rows.slice(0, heading).map((row) => row.trim()).filter(Boolean);
	const before = above.at(-1);
	if (before && !pickerRule.test(before) &&
		!(claudeRule.test(before) && above.at(-2) === ownCommand)) return false;
	const content = rows.slice(heading + 1).filter((row) => row.trim());
	const footer = (kind === 'model' ? '↑/↓ to navigate · ' : '←/→ to adjust · ') +
		's to use this session only · enter to save · esc to cancel';
	const footerStart = content.findIndex((line) => {
		const row = line.trim();
		return row.startsWith(kind === 'model' ? '↑/↓' : '←/→') || row.startsWith('s to use');
	});
	const choices = footerStart < 0 ? content : content.slice(0, footerStart);
	if (footerStart >= 0) {
		const drawn = content.slice(footerStart).map((row) => row.trim()).join(' ');
		if (!footer.startsWith(drawn) && !footer.split(' · ').slice(1).join(' · ').startsWith(drawn)) return false;
	}
	return choices.every((line) => {
		const row = line.trim();
		if (kind === 'effort') return /^(?:Faster\s+Smarter|[─▲]{4,}(?:\s+Ultracode\s+(?:on|off))?|low\s+medium\s+high\s+xhigh\s+max(?:\s+tab to toggle)?)$/.test(row);
		return /^(?:(?:❯\s*)?\d+\.\s+\S|[↑↓] \d+ more$|Your pick is the default for new sessions\.|For other models, use --model\.|[○◐●◉] \w+ effort|Use \/fast )/.test(row) ||
			/^ {12,}[^\s❯›>•■]/.test(line);
	});
}

/** After applying, only wait on a fragment of the picker that actually received that key. */
export function claudePickerErasing(screen: string, kind: PickerKind, previous: string): boolean {
	const rows = screen.trimEnd().split('\n');
	const heading = rows.findLastIndex((row) => row.trim() === pickerHeading(kind));
	const boundary = heading < 0 ? rows.findLastIndex((row) => pickerRule.test(row)) + 1 : heading;
	if (heading < 0 && boundary === 0) return false;
	const fragment = rows.slice(boundary).map((row) => row.trim()).filter(Boolean);
	const owned = previous.split('\n').map((row) => row.trim()).filter(Boolean);
	return fragment.length > 0 && fragment.length <= owned.length && owned.some((_, at) =>
		fragment.every((row, index) => row === owned[at + index] ||
			(index === fragment.length - 1 && owned[at + index]?.startsWith(row))));
}

/** Claude can require a second confirmation when the current model has cached the conversation. */
export function claudeCachedModelConfirmation(screen: string, model: string): boolean {
	const rows = screen.trimEnd().split('\n').map((row) => row.trim()).filter(Boolean);
	const heading = rows.lastIndexOf('Switch model?');
	const label = modelShort(model);
	const detail = rows.findIndex((row, index) => index > heading && row.startsWith('This conversation is cached '));
	const selected = rows.findIndex((row, index) => index > detail && row.startsWith('❯ 1. '));
	const anchored = pickerRule.test(rows[heading - 1] ?? '') ||
		(claudeRule.test(rows[heading - 1] ?? '') && rows[heading - 2] === '❯ /model');
	return heading >= 1 && anchored &&
		detail > heading && selected > detail &&
		rows.slice(heading + 1, detail).join(' ') === 'Your next response will be slower and use more tokens' &&
		rows.slice(detail, selected).join(' ') ===
			`This conversation is cached for the current model. Switching to ${label} means the full history gets re-read.` &&
		rows.slice(selected, -2).join(' ') === `❯ 1. Yes, switch to ${label}` &&
		rows.at(-2) === '2. No, go back' &&
		rows.at(-1) === 'enter to confirm · esc to cancel';
}

/** Native acknowledgements belong directly above the composer, independently of the status header. */
export function acknowledgedAfter(client: NativeClient, before: string, after: string, pair: NativePair, kind: PickerKind): boolean {
	const earlier = history(client, before);
	const later = history(client, after);
	const last = later.at(-1);
	const previous = latestResult(client, earlier);
	if (client === 'codex') return last === codexAck(pair) && previous !== codexAck(pair);
	if (later.at(-2) !== `❯ /${kind}`) return false;
	return kind === 'model' ? last === modelAck(pair.model) && previous !== modelAck(pair.model)
		: isEffortAck(last, pair.effort) && !isEffortAck(previous, pair.effort);
}
