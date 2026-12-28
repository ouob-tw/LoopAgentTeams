import { effortShort, modelShort } from '../board/models.ts';
import { claudeComposerEmpty, claudeInputFrame, inputBoxEmpty } from '../board/permissions.ts';
import { screenLines } from '../board/screen.ts';

export type NativeClient = 'claude' | 'codex';
export type NativePair = { model: string; effort: string };
export type PickerKind = 'model' | 'effort';
export type Picker = { items: string[]; selected: number; windowed?: true };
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

const MODEL_HEADING = 'Select model';
const EFFORT_HEADING = 'Effort';
const pickerHeading = (kind: PickerKind) => kind === 'model' ? MODEL_HEADING : EFFORT_HEADING;
function rowsOf(screen: string): string[] {
	const rows = plainRows(screen).map((row) => row.trimEnd());
	return rows.slice(0, rows.findLastIndex((row) => row !== '') + 1);
}
const claudeRule = /^\s*─{8,}\s*$/;
const pickerRule = /^\s*▔{8,}\s*$/;
const ordinal = /^\s*(❯\s*)?(\d+)\.\s+(\S.*)$/;
const versionedLabel = /^(?:Opus|Sonnet|Haiku|Fable) \d+(?:\.\d+)*/;
const effortRail = /^\s*[─▲]{8,}(?:\s.*)?$/;
const effortLabels = /^\s*low\s+medium\s+high\s+xhigh\s+max(?:\s.*)?$/;
const foreignControl = /^\s*(?:[›>]\s|Switch model\?|Do you want to proceed\?|Requesting permission for:)/i;

function panelHasForeignControl(rows: string[], kind: PickerKind): boolean {
	return rows.some((row) => {
		const trimmed = row.trim();
		return foreignControl.test(row) || (trimmed !== pickerHeading(kind) && [MODEL_HEADING, EFFORT_HEADING].includes(trimmed)) ||
			(trimmed.startsWith('❯') && (kind !== 'model' || !ordinal.test(row)));
	});
}

function modelOption(row: string) {
	const match = ordinal.exec(row);
	if (!match) return [];
	const [name, detail] = match[3].split(/\s{2,}/, 2);
	const title = name.replace(/\s*✔$/, '');
	const label = versionedLabel.exec(title)?.[0] ?? versionedLabel.exec(detail ?? '')?.[0] ?? title;
	return [{ selected: Boolean(match[1]), ordinal: Number(match[2]), label }];
}

/** Claude can show a whole menu or a window of it with counts above and below. */
function claudeModelOptions(menu: string[]): Picker | null {
	const above = menu.filter((row) => /^\s*↑ \d+ more\s*$/.test(row));
	const below = menu.filter((row) => /^\s*↓ \d+ more\s*$/.test(row));
	const options = menu.flatMap(modelOption);
	if (above.length > 1 || below.length > 1 || !options.length || options.filter((option) => option.selected).length !== 1) return null;
	const before = Number(above[0]?.match(/\d+/)?.[0] ?? 0);
	const after = Number(below[0]?.match(/\d+/)?.[0] ?? 0);
	const first = menu.findIndex((row) => ordinal.test(row));
	const last = menu.findLastIndex((row) => ordinal.test(row));
	if ((above.length && menu.indexOf(above[0]) >= first) || (below.length && menu.indexOf(below[0]) <= last)) return null;
	const total = before + options.length + after;
	if (total > 12 || options.some((option, index) => option.ordinal !== before + index + 1)) return null;
	const items = Array<string>(total).fill('');
	for (const option of options) items[option.ordinal - 1] = option.label;
	return { items, selected: options.find((option) => option.selected)!.ordinal - 1, ...(above.length || below.length ? { windowed: true } : {}) };
}

function claudeMoreModels(rows: string[], heading: number): Picker | null {
	if (!/^enter to expand · esc to cancel$/.test(rows.at(-1)?.trim() ?? '')) return null;
	const panel = rows.slice(heading + 1, -1).map((row) => row.trim()).filter(Boolean);
	const selected = panel.findIndex((row) => /^❯ ▸\s+More models$/.test(row));
	if (selected < 1 || panel.some((row, index) => index !== selected && (row.startsWith('❯') || foreignControl.test(row)))) return null;
	const count = /^↑ (\d+) more$/.exec(panel[selected - 1]);
	const above = Number(count?.[1]);
	if (!Number.isInteger(above) || above < 1 || above >= 12) return null;
	return { items: Array<string>(above + 1).fill(''), selected: above, windowed: true };
}

export function claudePicker(screen: string, kind: PickerKind): Picker | null {
	const rows = rowsOf(screen);
	const heading = rows.findLastIndex((row) => row.trim() === pickerHeading(kind));
	if (heading < 0) return null;
	const footerRows = [1, 2, 3].find((count) => PICKER_FOOTER[kind].test(rows.slice(-count).map((row) => row.trim()).join(' ')));
	if (!footerRows) return kind === 'model' ? claudeMoreModels(rows, heading) : null;
	const menu = rows.slice(heading + 1, -footerRows);
	if (panelHasForeignControl(menu, kind)) return null;
	if (kind === 'model') return claudeModelOptions(menu);
	const rails = menu.filter((row) => effortRail.test(row) && row.includes('▲'));
	const labels = menu.filter((row) => effortLabels.test(row));
	if (rails.length !== 1 || labels.length !== 1 || rails[0].match(/▲/g)?.length !== 1 ||
		menu.indexOf(rails[0]) >= menu.indexOf(labels[0])) return null;
	const marker = rails[0].indexOf('▲');
	const offsets = EFFORT.map((level) => Math.abs(marker - labels[0].indexOf(level)));
	const distance = Math.min(...offsets);
	if (distance > 4 || offsets.filter((offset) => offset === distance).length !== 1) return null;
	return { items: EFFORT, selected: offsets.indexOf(distance) };
}

export function pickerGoal(picker: Picker, kind: PickerKind, chosen: string): number {
	return picker.items.indexOf(kind === 'model' ? modelShort(chosen) : chosen);
}

function history(client: NativeClient, screen: string): string[] {
	const rows = plainRows(screen);
	const composer = client === 'claude' ? claudeInputFrame(screen)?.top ?? -1 :
		rows.findLastIndex((row) => row.startsWith('›'));
	if (composer < 0) return [];
	const events: string[] = [];
	for (const line of rows.slice(0, composer)) {
		const row = line.trim().replace(/\s+/g, ' ');
		if (!row || /^─{8,}$/.test(row) || /^\s{5,}[○◐●◉]\s+\w+\s+·\s+\/effort\s*$/.test(line)) continue;
		if (client === 'codex' && /^\s+• Model changed to /.test(line)) {
			events.push(line.trimEnd());
			continue;
		}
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

/** The client footer can supply the unrequested half of a new pair on a fresh board. */
export function liveNativeSettings(client: NativeClient, screen: string): NativePair | null {
	const frame = client === 'claude' ? claudeInputFrame(screen) : null;
	const rows = frame?.lines ?? plainRows(screen);
	const composer = client === 'claude' ? frame?.bottom ?? -1 : rows.findLastIndex((row) => row.startsWith('›'));
	if (composer < 0) return null;
	for (const line of rows.slice(composer + 1)) {
		const head = line.trim().split(' · ')[0].replace(/ ·…$/, '').replace(/ fast$/i, '');
		const parts = head.match(/^(.+) (low|medium|high|xhigh|max|L|M|H|XH|MX)$/i);
		if (!parts || !line.trim().includes(' ·')) continue;
		const effort = EFFORT.find((level) => [level, effortShort(level).toLowerCase()].includes(parts[2].toLowerCase()));
		const claude = /^(Opus|Sonnet|Haiku|Fable) (\d+(?:\.\d+)*)$/i.exec(parts[1]);
		const codex = /^gpt[- ](\d+(?:\.\d+)*)(?:[- ]([a-z][a-z0-9-]*(?: [a-z][a-z0-9-]*)*))?$/i.exec(parts[1]);
		const model = client === 'claude' && claude ? 'claude-' + claude[1].toLowerCase() + '-' + claude[2].replaceAll('.', '-') :
			client === 'codex' && codex ? 'gpt-' + codex[1].replace(/^(\d+)\.0$/, '$1') +
				(codex[2] ? '-' + codex[2].toLowerCase().replaceAll(' ', '-') : '') : null;
		if (model && effort) return { model, effort };
	}
	return null;
}

/** Before keys are allowed, a repaint can contain our submitted command or an incomplete picker. */
export function claudePickerOpening(screen: string, kind: PickerKind): boolean {
	const rows = rowsOf(screen);
	const composer = rows.findLastIndex((row, index) => row.startsWith('❯') && claudeRule.test(rows[index - 1] ?? ''));
	if (composer >= 1 && rows[composer].slice(1).trim() === '/' + kind) {
		// Autocomplete above the composer is harmless. Below it, keep the normal empty-footer proof.
		const blank = [...rows];
		blank[composer] = '❯';
		if (!claudeRule.test(blank[composer + 1] ?? '')) blank.splice(composer + 1, 0, blank[composer - 1]);
		if (nativeComposerEmpty('claude', blank.join('\n'))) return true;
	}
	const ownCommand = '❯ /' + kind;
	const autocomplete = new RegExp('^❯ /' + kind + ' {2,}\\S');
	const picked = rows.findLastIndex((row) => autocomplete.test(row.trim()));
	const divider = rows.findLastIndex((row, index) => index < picked && claudeRule.test(row));
	const top = rows.findLastIndex((row, index) => index < divider && claudeRule.test(row));
	if (top >= 0 && rows.slice(top + 1, picked).every((line) =>
		(!/^\s*[❯›>]\s+\S/.test(line) || line.trim() === ownCommand) && !foreignControl.test(line)) &&
		rows.slice(picked + 1).every((row) => !row.trim() ||
			(/^ {2,}\S/.test(row) && !/^\s*[❯›>]/.test(row) && !foreignControl.test(row)))) return true;
	const heading = rows.findLastIndex((row) => row.trim() === pickerHeading(kind));
	if (heading < 0) {
		const last = rows.map((row) => row.trim()).filter(Boolean).slice(-2);
		return last.at(-1) === ownCommand || (last[0] === ownCommand && claudeRule.test(last[1] ?? ''));
	}
	const above = rows.slice(0, heading).map((row) => row.trim()).filter(Boolean);
	const before = above.at(-1);
	if (before && !pickerRule.test(before) &&
		!(claudeRule.test(before) && above.at(-2) === ownCommand)) return false;
	return !panelHasForeignControl(rows.slice(heading + 1), kind);
}

/** A disappearing picker can be reread, but does not prove a choice or authorize a key. */
export function claudePickerErasing(screen: string, kind: PickerKind): boolean {
	const rows = rowsOf(screen);
	const heading = rows.findLastIndex((row) => row.trim() === pickerHeading(kind));
	const boundary = heading < 0 ? rows.findLastIndex((row) => pickerRule.test(row)) : heading;
	if (boundary < 0) return false;
	const panel = rows.slice(boundary + 1);
	return !panelHasForeignControl(panel, kind) &&
		(kind === 'effort' ? panel.some((row) => effortRail.test(row) && row.includes('▲')) :
			panel.some((row) => ordinal.test(row)));
}

/** Claude can require a second confirmation when the current model has cached the conversation. */
export function claudeCachedModelConfirmation(screen: string, model: string): boolean {
	const rows = rowsOf(screen).map((row) => row.trim()).filter(Boolean);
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
