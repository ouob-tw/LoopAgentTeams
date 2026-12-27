import { modelShort } from '../board/models.ts';
import { inputBoxEmpty } from '../board/permissions.ts';

export type NativeClient = 'claude' | 'codex';
export type NativePair = { model: string; effort: string };
export type PickerKind = 'model' | 'effort';
export type Picker = { items: string[]; selected: number };
const EFFORT = ['low', 'medium', 'high', 'xhigh', 'max'];

export function nativeComposerEmpty(client: NativeClient, screen: string): boolean {
	if (!inputBoxEmpty(client, screen)) return false;
	if (client === 'codex') return true;
	const rows = screen.trimEnd().split('\n');
	const bottom = rows.findLastIndex((row, index) => /^\s*─{8,}\s*$/.test(row) && rows[index - 1]?.trim() === '❯');
	return bottom >= 0 && rows.slice(bottom + 1).every((row) => !row.trim() ||
		/^\s*(?:[⏵⏸]+\s+(?:auto mode|manual mode|bypass permissions|plan mode|accept edits) on\b.*|\? for shortcuts|⚠ Not loaded: a custom \/[\w-]+\. Rename it, then restart\..*)\s*$/.test(row));
}

export function modelVersion(client: NativeClient, screen: string): string | null {
	const match = client === 'claude'
		? /^[\s▐▛█▜▀▝▚▞▌▖▗▄▘]*Claude Code v(\d+\.\d+\.\d+)\s*$/m.exec(screen)
		: /^\s*>_ OpenAI Codex \(v(\d+\.\d+\.\d+)\)\s*$/m.exec(screen);
	return match?.[1] ?? null;
}

export function supportsNativeModel(client: NativeClient, version: string): boolean {
	const [major, minor, patch] = version.split('.').map(Number);
	return client === 'claude'
		? major > 2 || (major === 2 && (minor > 1 || (minor === 1 && patch >= 257)))
		: major > 0 || minor >= 180;
}

const PICKER_FOOTER = {
	model: /^↑\/↓ to navigate · s to use this session only · enter to save · esc to cancel$/,
	effort: /^←\/→ to adjust · s to use this session only · enter to save · esc to cancel$/
};

export function claudePicker(screen: string, kind: PickerKind): Picker | null {
	const rows = screen.trimEnd().split('\n');
	if (!PICKER_FOOTER[kind].test(rows.at(-1)?.trim() ?? '')) return null;
	const heading = rows.findLastIndex((row) => row.trim() === (kind === 'model' ? 'Select model' : 'Effort'));
	if (heading < 0) return null;
	const menu = rows.slice(heading + 1, -1);
	if (kind === 'effort') {
		const marker = menu.find((row) => /─+▲|▲─+/.test(row));
		const labels = menu.find((row) => /\blow\s+medium\s+high\s+xhigh\s+max\b/.test(row));
		if (!marker || !labels) return null;
		const at = marker.indexOf('▲');
		const offsets = EFFORT.map((level) => labels.indexOf(level));
		const selected = offsets.reduce((best, offset, index) => Math.abs(at - offset) < Math.abs(at - offsets[best]) ? index : best, 0);
		return Math.abs(at - offsets[selected]) <= 4 ? { items: EFFORT, selected } : null;
	}
	const options = menu.flatMap((row) => {
		const option = /^\s*(❯\s*)?(\d+)\.\s+(\S.*?)\s{2,}(.+)$/.exec(row);
		if (!option) return [];
		const label = option[4].match(/^(?:Opus|Sonnet|Haiku|Fable) \d+(?:\.\d+)*/)?.[0] ?? option[3].replace(/\s*✔$/, '');
		return [{ label, ordinal: Number(option[2]), selected: Boolean(option[1]) }];
	});
	if (!options.length || options.some((option, index) => option.ordinal !== index + 1) || options.filter((option) => option.selected).length !== 1)
		return null;
	return { items: options.map((option) => option.label), selected: options.findIndex((option) => option.selected) };
}

export function pickerGoal(picker: Picker, kind: PickerKind, chosen: string): number {
	return picker.items.indexOf(kind === 'model' ? modelShort(chosen) : chosen);
}

/** Count matching native acknowledgements already visible, including scrollback shown with the composer. */
export function nativeAcknowledgements(client: NativeClient, screen: string, pair: NativePair, kind: PickerKind): { matches: number; latest: boolean } {
	const target = client === 'codex'
		? `• Model changed to ${pair.model} ${pair.effort} for this session only`
		: kind === 'model'
			? `⎿ Set model to ${modelShort(pair.model)} for this session only`
			: `⎿ Set effort level to ${pair.effort} (this session only)`;
	const prefix = client === 'codex' ? '• Model changed to ' : kind === 'model' ? '⎿ Set model to ' : '⎿ Set effort level to ';
	const acknowledgements = screen.split('\n').map((row) => row.trim().replace(/\s+/g, ' ')).filter((row) => row.startsWith(prefix));
	const matching = acknowledgements.map((text) => {
		return text === target || (client === 'claude' && kind === 'effort' && text.startsWith(target + ': '));
	});
	return { matches: matching.filter(Boolean).length, latest: matching.at(-1) === true };
}
