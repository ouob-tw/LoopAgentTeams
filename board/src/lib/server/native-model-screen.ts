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

/** The active picker frame starts at its own heading. The conversation above can repaint freely. */
export function claudePickerFrame(screen: string, kind: PickerKind): string {
	const rows = screen.trimEnd().split('\n');
	const title = kind === 'model' ? 'Select model' : 'Effort';
	return rows.slice(rows.findLastIndex((row) => row.trim() === title)).join('\n');
}

/** Native acknowledgements belong directly above the composer, independently of the status header. */
export function acknowledgedAfter(client: NativeClient, before: string, after: string, pair: NativePair, kind: PickerKind): boolean {
	const target = client === 'codex'
		? `• Model changed to ${pair.model} ${pair.effort} for this session only`
		: kind === 'model'
			? `⎿ Set model to ${modelShort(pair.model)} for this session only`
			: `⎿ Set effort level to ${pair.effort} (this session only)`;
	const earlier = history(client, before);
	const later = history(client, after);
	const last = later.at(-1);
	if (last !== target && !(client === 'claude' && kind === 'effort' && last?.startsWith(target + ': '))) return false;
	if (client === 'claude' && later.at(-2) !== `❯ /${kind}`) return false;
	// Joining the earlier rows also detects a same-pair confirmation that was wrapped.
	return !earlier.slice(-2).join(' ').includes(target);
}
