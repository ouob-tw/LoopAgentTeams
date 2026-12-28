import { modelShort } from '../board/models.ts';
import { inputBoxEmpty } from '../board/permissions.ts';
import { screenLines } from '../board/screen.ts';

export type NativeClient = 'claude' | 'codex';
export type NativePair = { model: string; effort: string };
export type PickerKind = 'model' | 'effort';
export type Picker = { items: string[]; selected: number; shape: string };
const EFFORT = ['low', 'medium', 'high', 'xhigh', 'max'];

export function nativeComposerEmpty(client: NativeClient, screen: string): boolean {
	if (!inputBoxEmpty(client, screen)) return false;
	if (client === 'codex') return true;
	const rows = screen.trimEnd().split('\n');
	const bottom = rows.findLastIndex((row, index) => /^\s*─{8,}\s*$/.test(row) && rows[index - 1]?.trim() === '❯');
	const footer = rows.slice(bottom + 1).map((row) => row.trim()).filter(Boolean).join('\n')
		.replace(/^⚠ Not loaded: a custom \/[\w-]+\. Rename it, then restart\.(?:\s+Claude\s+Code\s+has\s+a\s+built-in\s+command\s+of\s+that\s+name)?(?:\n|$)/gm, '');
	return bottom >= 0 && footer.split('\n').every((row) => !row ||
		/^(?:[⏵⏸]+\s+(?:auto mode|manual mode|bypass permissions|plan mode|accept edits) on\b.*|\? for shortcuts)$/.test(row));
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

export function claudePicker(screen: string, kind: PickerKind): Picker | null {
	const rows = screen.trimEnd().split('\n');
	const footer = PICKER_FOOTER[kind];
	const footerRows = footer.test(rows.at(-1)?.trim() ?? '') ? 1 : 2;
	if (!footer.test(rows.slice(-footerRows).map((row) => row.trim()).join(' '))) return null;
	const heading = rows.findLastIndex((row) => row.trim() === (kind === 'model' ? 'Select model' : 'Effort'));
	if (heading < 0) return null;
	const menu = rows.slice(heading + 1, -footerRows);
	const shape = menu.map((row) => row.trim().replace(/^❯\s*/, '')
		.replace(/[─▲]{8,}/, '─').replace(/^[○◐●◉]\s+\w+ effort(?: \([^)]*\))? ←\/→ to adjust$/, '◐ effort')).join('\n');
	if (kind === 'effort') {
		const marker = menu.find((row) => /─+▲|▲─+/.test(row));
		const labels = menu.find((row) => /\blow\s+medium\s+high\s+xhigh\s+max\b/.test(row));
		if (!marker || !labels) return null;
		const at = marker.indexOf('▲');
		const offsets = EFFORT.map((level) => labels.indexOf(level));
		const selected = offsets.reduce((best, offset, index) => Math.abs(at - offset) < Math.abs(at - offsets[best]) ? index : best, 0);
		return Math.abs(at - offsets[selected]) <= 4 ? { items: EFFORT, selected, shape } : null;
	}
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
	return events;
}

function latestResult(client: NativeClient, rows: string[]): string | undefined {
	const result = client === 'codex' ? /^(?:• Model changed to |■)/ : /^⎿/;
	const index = rows.findLastIndex((row) => result.test(row));
	if (index < 0) return undefined;
	const line = rows[index];
	// The Codex session-only wording can wrap separately from the result's first row.
	const joined = line + ' ' + (rows[index + 1] ?? '');
	return client === 'codex' && /^• Model changed to \S+ \S+ for this session only$/.test(joined) ? joined : line;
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
		const settings = `${modelShort(pair.model)} ${pair.effort}`;
		return composer >= 0 && rows.slice(composer + 1).some((row) => {
			const shown = row.trim().split(' · ')[0];
			return shown === settings || shown === settings + ' fast';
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

/** Claude can still show its exact model command in the composer while the submitted picker opens. */
export function claudeModelPickerOpening(screen: string): boolean {
	const rows = screen.trimEnd().split('\n');
	const rule = /^─{8,}$/;
	const composer = rows.findLastIndex((row) => rule.test(row)) - 1;
	return composer > 1 && /^❯\s+\/model$/.test(rows[composer].trimEnd()) && rule.test(rows[composer - 1]) &&
		rows.slice(0, composer - 1).some((row) => /^\s+❯ \/model\s{2,}Switch model \(currently [^)]+\)$/.test(row.trimEnd()));
}

/** Claude can require a second confirmation when the current model has cached the conversation. */
export function claudeCachedModelConfirmation(screen: string, model: string): boolean {
	const rows = screen.trimEnd().split('\n').map((row) => row.trim()).filter(Boolean);
	const heading = rows.lastIndexOf('Switch model?');
	const label = modelShort(model);
	const detail = rows.findIndex((row, index) => index > heading && row.startsWith('This conversation is cached '));
	const selected = rows.findIndex((row, index) => index > detail && row.startsWith('❯ 1. '));
	return heading >= 1 && /^▔{8,}$/.test(rows[heading - 1]) &&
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
