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
	if (menu.some((row) => row.trimStart().startsWith('❯') && (kind === 'effort' || !/^\s*❯\s*\d+\.\s+/.test(row)))) return null;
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

/** No row says the menu goes on above or below what is drawn, so a model not in it is not offered. */
export function claudePickerWhole(screen: string): boolean {
	return !claudePickerFrame(screen, 'model').split('\n').slice(0, -2).some((row) => /^\s*(?:❯\s*)?(?:[↑↓](?!\/)|…|\.\.\.)/.test(row));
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
	const heading = rows.findLastIndex((row) => row.trim() === pickerHeading(kind));
	if (heading < 0) return false;
	const before = rows.slice(0, heading).findLast((row) => row.trim());
	if (before && !pickerRule.test(before)) return false;
	const content = rows.slice(heading + 1).map((row) => row.trim()).filter(Boolean);
	const footer = (kind === 'model' ? '↑/↓ to navigate · ' : '←/→ to adjust · ') +
		's to use this session only · enter to save · esc to cancel';
	const footerStart = content.findIndex((row) => row.startsWith(kind === 'model' ? '↑' : '←') || row.startsWith('s to use'));
	const choices = footerStart < 0 ? content : content.slice(0, footerStart);
	if (footerStart >= 0) {
		const drawn = content.slice(footerStart).join(' ');
		if (!footer.startsWith(drawn) && !footer.split(' · ').slice(1).join(' · ').startsWith(drawn)) return false;
	}
	return kind === 'model'
		? choices.every((row) => /^(?:❯\s*)?\d+\.\s+\S.*\s{2,}\S/.test(row))
		: choices.every((row) => /^(?:Faster\s+Smarter|[─▲]{4,}(?:\s+Ultracode\s+(?:on|off))?|low\s+medium\s+high\s+xhigh\s+max(?:\s+tab to toggle)?)$/.test(row));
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
	return heading >= 1 && /^▔{8,}$/.test(rows[heading - 1]) &&
		detail > heading && selected > detail &&
		rows.slice(heading + 1, detail).join(' ') === 'Your next response will be slower and use more tokens' &&
		rows.slice(detail, selected).join(' ') ===
			`This conversation is cached for the current model. Switching to ${label} means the full history gets re-read.` &&
		rows.slice(selected, -2).join(' ') === `❯ 1. Yes, switch to ${label}` &&
		rows.at(-2) === '2. No, go back' &&
		rows.at(-1) === 'enter to confirm · esc to cancel';
}

/** The screen after closing a model picker shows no model change since `before`. */
export function modelUnchanged(before: string, after: string): boolean {
	const changes = (screen: string) => history('claude', screen).filter((row) => row.startsWith('⎿ Set model to '));
	const earlier = changes(before);
	const later = changes(after);
	// Older rows may have scrolled away; a new one would be the last.
	return later.length <= earlier.length && (!later.length || later.at(-1) === earlier.at(-1));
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
