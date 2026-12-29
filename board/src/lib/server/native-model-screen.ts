import { effortShort, modelShort } from '../board/models.ts';
import { claudeComposerEmpty, claudeInputFrame, inputBoxEmpty } from '../board/permissions.ts';
import { screenLines } from '../board/screen.ts';

export type NativeClient = 'claude' | 'codex';
export type NativePair = { model: string | null; effort: string; unprovenModel?: true };
export type NativePaneChoice = { model: string | null; effort: string | null; unprovenModel?: true; unprovenEffort?: true };
export type PickerKind = 'model' | 'effort';
export type Picker = { items: string[]; selected: number; windowed?: true; effortAction?: 's' | 'enter'; ultracodeOn?: true };
const EFFORT = ['low', 'medium', 'high', 'xhigh', 'max'];
const CODEX_ACK = /^• Model changed to \S+ \S+ for this session only$/;
const CLAUDE_MODEL_ACK = /^⎿ Set model to (?:Opus|Sonnet|Haiku|Fable) \d+(?:\.\d+)* for this session only$/;
const CLAUDE_MODEL_RESULT = /^⎿ Set model to (Opus|Sonnet|Haiku|Fable) (\d+(?:\.\d+)*) (?:for this session only|and saved as your default)\.?$/;
const CLAUDE_EFFORT_RESULT = /^⎿ Set effort level to (low|medium|high|xhigh|max)(?: \(this session only\)| and saved as your default)(?:: .+|\.?)$/;

export function nativeComposerEmpty(client: NativeClient, screen: string): boolean {
	return client === 'claude' ? claudeComposerEmpty(screen, true) : inputBoxEmpty(client, screen);
}

export function nativeComposerHasDraft(client: NativeClient, screen: string): boolean {
	if (client === 'claude') {
		const frame = claudeInputFrame(screen, true);
		return frame !== null && (frame.bottom > frame.top + 2 || frame.lines[frame.top + 1].trim() !== '❯');
	}
	const rows = screenLines(screen);
	const index = rows.findLastIndex((row) => row[0]?.text.startsWith('›'));
	if (index < 0) return false;
	const input = rows[index].map((part) => part.text).join('').slice(1).trim();
	return !!input && (input !== 'Ask Codex to do anything' ||
		!rows[index].some((part) => part.text.trim() === input && part.style.split(';').includes('opacity:.65')));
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

const MORE_MODELS_FOOTER = /^(?:↑\/↓ to navigate · )?enter to (expand|collapse) · esc to cancel$/;
const SESSION_ONLY_EFFORT_FOOTER = /^(?:←\/→ to adjust · )?enter to use this session only · esc to cancel$/;
function pickerFooter(rows: string[], pattern: RegExp) {
	for (let length = 1; length <= Math.min(3, rows.length); length++) {
		const match = pattern.exec(rows.slice(-length).map((row) => row.trim()).join(' '));
		if (match) return { length, match };
	}
	return null;
}

const MODEL_HEADING = 'Select model';
const EFFORT_HEADING = 'Effort';
const CACHED_MODEL_HEADING = 'Switch model?';
const CACHED_MODEL_FOOTER = /^enter to confirm · esc to cancel$/;
const pickerHeading = (kind: PickerKind) => kind === 'model' ? MODEL_HEADING : EFFORT_HEADING;
function rowsOf(screen: string): string[] {
	const rows = plainRows(screen).map((row) => row.trimEnd());
	return rows.slice(0, rows.findLastIndex((row) => row !== '') + 1);
}
const claudeRule = /^\s*─{8,}\s*$/;
const pickerRule = /^\s*▔{8,}\s*$/;
const ordinal = /^\s*(❯\s*)?(\d+)\.\s+(\S.*)$/;
const modelFamily = /^(?:Opus|Sonnet|Haiku|Fable)$/;
const effortRail = /^\s*[─▲]{8,}(?:\s.*)?$/;
const effortLabels = /^\s*low\s+medium\s+high\s+xhigh\s+max(?:\s.*)?$/;
const compactEffort = /^\s*(?:‹\s+(low|medium|high|xhigh|max)\s+›|(low)\s+›|‹\s+(max))\s*$/;
const ultracodeToggle = /^(?:(.*?)\s{2,})?Ultracode\s+(on|off)\s*$/;
const foreignControl = /^\s*(?:[›>]\s|Switch model\?|Do you want to proceed\?|Requesting permission for:)/i;
const MODEL_PICKER_PREAMBLE = 'Your pick is the default for new sessions. For other models, use --model.';

function retainedPickerPrefix(rows: string[], kind: PickerKind): boolean {
	if (rows[0] !== pickerHeading(kind)) return false;
	const detail = rows.slice(1);
	if (kind === 'effort') return detail.every((row) =>
		/^Faster\s+Smarter$/.test(row) || effortRail.test(row) || effortLabels.test(row) || compactEffort.test(row));
	const listRow = (row: string) => /^[↑↓]\s+\d+ more$/.test(row) ||
		/^(?:❯\s+)?▸\s+More models$/.test(row) ||
		modelOption(row).some(({ label }) => /^(?:Default \(recommended\)|(?:Opus|Sonnet|Haiku|Fable) \d+(?:\.\d+)*)$/.test(label));
	const first = detail.findIndex(listRow);
	const preamble = detail.slice(0, first < 0 ? detail.length : first).join(' ').replace(/\s+/g, ' ');
	return first < 0 ? MODEL_PICKER_PREAMBLE.startsWith(preamble) :
		preamble === MODEL_PICKER_PREAMBLE && detail.slice(first).every(listRow);
}

function panelHasForeignControl(rows: string[], kind: PickerKind, selection = kind === 'model' ? ordinal : null): boolean {
	return rows.some((row) => {
		const trimmed = row.trim();
		return foreignControl.test(row) || (trimmed !== pickerHeading(kind) && [MODEL_HEADING, EFFORT_HEADING].includes(trimmed)) ||
			(trimmed.startsWith('❯') && !selection?.test(row));
	});
}

type ModelOption = { selected: boolean; ordinal: number | null; label: string };

function modelOption(row: string): ModelOption[] {
	const match = ordinal.exec(row);
	if (!match) return [];
	const [name, detail] = match[3].split(/\s{2,}/, 2);
	const title = name.replace(/\s*✔$/, '');
	const detailLabel = detail?.split(' · ', 1)[0];
	const label = modelFamily.test(title) && detailLabel?.startsWith(title + ' ') ? detailLabel : title;
	return [{ selected: Boolean(match[1]), ordinal: Number(match[2]), label }];
}

function compactModelCounts(row: string) {
	const fields = row.trim().split(' · ');
	if (fields.length < 2) return null;
	const up = /^↑ (\d+) more$/.exec(fields[0]);
	const down = /^↓ (\d+) more$/.exec(fields[up ? 1 : 0]);
	return up || down ? { before: Number(up?.[1] ?? 0), after: Number(down?.[1] ?? 0) } : null;
}

/** Claude can show a whole menu or a window of it with counts above and below. */
function claudeModelOptions(menu: string[], group: number, selectedGroup: boolean, previous?: Picker): Picker | null {
	const above = menu.flatMap((row, index) => {
		const count = /^\s*↑ (\d+) more\s*$/.exec(row);
		return count ? [{ count: Number(count[1]), index }] : [];
	});
	const below = menu.filter((row) => /^\s*↓ \d+ more\s*$/.test(row));
	const options = menu.flatMap((row, index) => index === group
		? [{ selected: selectedGroup, ordinal: null, label: '' }] : modelOption(row));
	if (below.length > 1 || !options.length || options.filter((option) => option.selected).length !== 1) return null;
	const compact = menu.flatMap((row, index) => {
		const counts = compactModelCounts(row);
		return counts ? [{ ...counts, index }] : [];
	});
	const first = menu.findIndex((row, index) => index === group || ordinal.test(row));
	const last = menu.findLastIndex((row, index) => index === group || ordinal.test(row));
	const afterGroup = selectedGroup && options.length === 1 ? above.filter((count) => count.index > group) : [];
	const compactGroup = afterGroup.length === 1;
	if (afterGroup.length > 1 || above.some((count) => count.index >= first && !(compactGroup && count.index > group)) ||
		(below.length && menu.indexOf(below[0]) <= last)) return null;
	// A compact redraw can leave the previous standalone count above the current choice.
	if (compact.length > 1 || (compact.length && (options.length !== 1 || compact[0].index <= last))) return null;
	// The footer identifies a collapsed group at the end of a menu already seen during this move.
	// If the current count is absent, a count above the group may belong to the last frame.
	const knownGroup = selectedGroup && options.length === 1 && !compactGroup && !compact.length && !below.length && previous?.windowed
		? previous.items.length - 1 : undefined;
	let before = compact[0]?.before ?? knownGroup ?? above.at(-1)?.count ?? 0;
	const after = compact[0]?.after ?? Number(below[0]?.match(/\d+/)?.[0] ?? 0);
	// When moving an already identified menu, its numbered choice and the other count
	// can confirm the layout even if the number of rows above was not repainted.
	const ordinalBefore = options[0].ordinal === null ? before : options[0].ordinal - 1;
	if (!compact.length && above.length && previous?.windowed && ordinalBefore >= 0 &&
		ordinalBefore + options.length + after === previous.items.length) before = ordinalBefore;
	if (group >= 0 && (last !== group || after || options.length + before < 2)) return null;
	const total = before + options.length + after;
	if (total < 2 || total > 12 || options.some((option, index) => option.ordinal !== null && option.ordinal !== before + index + 1)) return null;
	const items = Array<string>(total).fill('');
	for (const [index, option] of options.entries()) items[before + index] = option.label;
	return { items, selected: before + options.findIndex((option) => option.selected), ...(above.length || below.length || compact.length || knownGroup ? { windowed: true } : {}) };
}

function claudeMoreModels(rows: string[], heading: number, previous?: Picker): Picker | null {
	const footer = pickerFooter(rows, MORE_MODELS_FOOTER);
	if (footer?.match[1] !== 'expand') return null;
	const panel = rows.slice(heading + 1, -footer.length).map((row) => row.trim()).filter(Boolean);
	const selected = panel.findIndex((row) => /^❯ ▸\s+More models$/.test(row));
	if (selected < 1 || panelHasForeignControl(panel.filter((_, index) => index !== selected), 'model', null)) return null;
	return claudeModelOptions(panel, selected, true, previous);
}

export function claudePicker(screen: string, kind: PickerKind, previous?: Picker): Picker | null {
	const rows = rowsOf(screen);
	const heading = rows.findLastIndex((row) => row.trim() === pickerHeading(kind));
	if (heading < 0) return null;
	if (kind === 'effort') return claudeEffortPicker(rows, heading);
	const footer = pickerFooter(rows, PICKER_FOOTER[kind]);
	if (!footer) return claudeMoreModels(rows, heading, previous);
	const menu = rows.slice(heading + 1, -footer.length);
	if (panelHasForeignControl(menu, kind)) return null;
	const group = menu.findIndex((row) => /^\s*▸\s+More models\s*$/.test(row));
	return claudeModelOptions(menu, group, false, previous);
}

function claudeEffortPicker(rows: string[], heading: number): Picker | null {
	const standard = pickerFooter(rows, PICKER_FOOTER.effort);
	const footer = standard ?? pickerFooter(rows, SESSION_ONLY_EFFORT_FOOTER);
	if (!footer) return null;
	const menu = rows.slice(heading + 1, -footer.length);
	if (panelHasForeignControl(menu, 'effort')) return null;
	const picker = claudeEffortOptions(menu);
	if (!picker) return null;
	const toggles = menu.flatMap((row) => {
		const match = ultracodeToggle.exec(row.trim());
		if (!match || (match[1] && !/^(?:[─▲]{8,}|low\s+medium\s+high\s+xhigh\s+max)$/.test(match[1]))) return [];
		return [match[2]];
	});
	if (toggles.includes('on')) picker.ultracodeOn = true;
	if (toggles.length === 1 && toggles[0] === 'off') {
		if (standard) picker.effortAction = 's';
		else if (picker.items[picker.selected] === 'max') picker.effortAction = 'enter';
	}
	return picker;
}

function claudeEffortOptions(menu: string[]): Picker | null {
	const rails = menu.filter((row) => effortRail.test(row) && row.includes('▲'));
	const labels = menu.filter((row) => effortLabels.test(row));
	const compact = menu.flatMap((row) => {
		const match = compactEffort.exec(row);
		return match ? [match[1] ?? match[2] ?? match[3]] : [];
	});
	if (compact.length) return compact.length === 1 && !rails.length && !labels.length
		? { items: EFFORT, selected: EFFORT.indexOf(compact[0]) } : null;
	if (rails.length !== 1 || labels.length !== 1 || rails[0].match(/▲/g)?.length !== 1 ||
		menu.indexOf(rails[0]) >= menu.indexOf(labels[0])) return null;
	const marker = rails[0].indexOf('▲');
	const offsets = EFFORT.map((level) => Math.abs(marker - labels[0].indexOf(level)));
	const distance = Math.min(...offsets);
	if (distance > 4 || offsets.filter((offset) => offset === distance).length !== 1) return null;
	return { items: EFFORT, selected: offsets.indexOf(distance) };
}

export function claudePickerOpen(screen: string): boolean {
	const rows = rowsOf(screen);
	if (cachedModelDialog(rows)) return true;
	const heading = rows.findLastIndex((row) => [MODEL_HEADING, EFFORT_HEADING].includes(row.trim()));
	if (heading < 0) return false;
	if (rows[heading].trim() === EFFORT_HEADING) return claudeEffortPicker(rows, heading) !== null;
	const choices = pickerFooter(rows, PICKER_FOOTER.model);
	if (choices) {
		// Expanded menus can be longer than the switcher's navigation limit.
		const menu = rows.slice(heading + 1, -choices.length);
		return !panelHasForeignControl(menu, 'model') && menu.filter((row) => ordinal.exec(row)?.[1]).length === 1;
	}
	const group = pickerFooter(rows, MORE_MODELS_FOOTER);
	if (!group) return false;
	const menu = rows.slice(heading + 1, -group.length);
	const groupRow = group.match[1] === 'collapse' ? /^❯ ▾\s+More models$/ : /^❯ ▸\s+More models$/;
	const selected = menu.findIndex((row) => groupRow.test(row.trim()));
	return selected >= 0 && !panelHasForeignControl(menu.filter((_, index) => index !== selected), 'model', null);
}

/** The shortest model menu shows one selection but loses the rest of the list and its counts. */
export function claudeClippedModelPicker(screen: string): boolean {
	const rows = rowsOf(screen);
	const heading = rows.findLastIndex((row) => row.trim() === MODEL_HEADING);
	const footer = pickerFooter(rows, PICKER_FOOTER.model);
	if (heading < 0 || !footer) return false;
	const menu = rows.slice(heading + 1, -footer.length);
	const choices = menu.flatMap(modelOption);
	return choices.length === 1 && choices[0].selected &&
		!panelHasForeignControl(menu, 'model') && !menu.some((row) => /^\s*[↑↓]\s+\d+ more/.test(row));
}

/** No row says the menu goes on above or below what is drawn, so a model not in it is not offered. */
export function claudePickerWhole(screen: string): boolean {
	const rows = rowsOf(screen);
	return !rows.slice(rows.findLastIndex((row) => row.trim() === MODEL_HEADING) + 1).some((row) => /^\s*(?:❯\s*)?(?:[↑↓](?!\/)|…|\.\.\.)/.test(row));
}

export function pickerGoal(picker: Picker, kind: PickerKind, chosen: string): number {
	return picker.items.indexOf(kind === 'model' ? modelShort(chosen) : chosen);
}

function history(client: NativeClient, screen: string): string[] {
	const rows = plainRows(screen);
	const composer = client === 'claude' ? claudeInputFrame(screen, true)?.top ?? -1 :
		rows.findLastIndex((row) => row.startsWith('›'));
	if (composer < 0) return [];
	const events: string[] = [];
	for (const line of rows.slice(0, composer)) {
		const row = line.trim().replace(/\s+/g, ' ');
		if (!row || /^─{8,}$/.test(row) || /^\s{5,}[○◐●◉]\s+\w+\s+·\s+\/effort\s*$/.test(line)) continue;
		if ((client === 'codex' && /^\s+• Model changed to /.test(line)) ||
			(client === 'claude' && /^\s+❯ \/(?:model|effort)\b/.test(line))) {
			events.push(line.trimEnd());
			continue;
		}
		if (/^\s{3,}\S/.test(line) && /^(?:⎿ Set effort level to |• Model changed to )/.test(events.at(-1) ?? '') && !/^[❯›•■⎿]/.test(row)) {
			events[events.length - 1] += ' ' + row;
		} else events.push(row);
	}
	// Narrow panes can wrap the result without indenting its continuation.
	// Only join an exact native result, and never skip a later event.
	const exact = (row: string) => client === 'codex' ? CODEX_ACK.test(row) :
		CLAUDE_MODEL_RESULT.test(row) || CLAUDE_EFFORT_RESULT.test(row);
	for (let i = events.length - 2; i >= 0; i--) {
		if (!/^(?:• Model changed to |⎿ Set (?:model|effort level) to )/.test(events[i]) || exact(events[i])) continue;
		for (let count = 2; count <= 4 && i + count <= events.length; count++) {
			const joined = events.slice(i, i + count).join(' ');
			if (!exact(joined)) continue;
			events.splice(i, count, joined);
			break;
		}
	}
	if (client === 'claude') {
		for (let i = events.length - 1; i >= 2; i--) {
			const result = events[i];
			const kind = CLAUDE_MODEL_RESULT.test(result) || /^⎿ Kept model as (?:Opus|Sonnet|Haiku|Fable) \d+(?:\.\d+)*$/.test(result) ? 'model'
				: CLAUDE_EFFORT_RESULT.test(result) ? 'effort' : null;
			if (!kind) continue;
			const command = events.findLastIndex((row, index) => index < i && row.startsWith('❯'));
			if (events[command] === `❯ /${kind}` && retainedPickerPrefix(events.slice(command + 1, i), kind))
				events.splice(command + 1, i - command - 1);
		}
	}
	return events;
}

const modelAck = (model: string) => `⎿ Set model to ${modelShort(model)} for this session only`;
const effortAck = (effort: string) => `⎿ Set effort level to ${effort} (this session only)`;
const codexAck = (pair: NativePair) => `• Model changed to ${pair.model} ${pair.effort} for this session only`;
const isEffortAck = (row: string | undefined, effort: string) => row === effortAck(effort) || row?.startsWith(effortAck(effort) + ': ') === true;

/** The client footer can supply the unrequested half of a new pair on a fresh board. */
export function liveNativeSettings(client: NativeClient, screen: string): NativePair | null {
	const frame = client === 'claude' ? claudeInputFrame(screen, true) : null;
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

/** A Claude badge exposes effort even with a custom or disabled status line. Codex's
 * standalone native result exposes the session pair when the status line is hidden. */
export function nativePaneEvidence(client: NativeClient, screen: string): NativePaneChoice[] {
	const footer = liveNativeSettings(client, screen);
	const rows = history(client, screen);
	const evidence: NativePaneChoice[] = footer ? [footer] : [];
	if (client === 'codex') {
		const recent = /^• Model changed to (\S+) (\S+) for this session only$/.exec(rows.at(-1) ?? '');
		if (recent) evidence.push({ model: recent[1], effort: recent[2] });
		return evidence;
	}
	const frame = claudeInputFrame(screen, true);
	const badge = frame?.lines.slice(0, frame.top).findLastIndex((line) => line.trim() !== '') ?? -1;
	const badgeEffort = /^\s{5,}[○◐●◉]\s+(\w+)\s+·\s+\/effort\s*$/.exec(frame?.lines[badge] ?? '')?.[1];
	if (badgeEffort && EFFORT.includes(badgeEffort)) evidence.push({ model: null, effort: badgeEffort });
	const actions: NativePaneChoice[] = [];
	// A result immediately under a real command can arrive before the custom footer redraws.
	// Walk the consecutive native actions above the composer, keeping the newest result per field.
	for (let index = rows.length - 1; index >= 1; index -= 2) {
		const command = rows[index - 1];
		const result = rows[index];
		if (/^❯ \/model(?: [\w.-]+)?$/.test(command) && result.startsWith('⎿ Set model to ')) {
			const name = CLAUDE_MODEL_RESULT.exec(result);
			if (name) actions.push({ model: 'claude-' + name[1].toLowerCase() + '-' + name[2].replaceAll('.', '-'), effort: null });
			else actions.push({ model: null, effort: null, unprovenModel: true });
		} else if (/^❯ \/effort(?: [\w.-]+)?$/.test(command) && result.startsWith('⎿ Set effort level to ')) {
			const level = CLAUDE_EFFORT_RESULT.exec(result)?.[1];
			if (level) actions.push({ model: null, effort: level });
			else if (!badgeEffort) actions.push({ model: null, effort: null, unprovenEffort: true });
		} else break;
	}
	return [...evidence, ...actions.reverse()];
}

/** Log redraw structure without retaining terminal text. */
export function nativeScreenFingerprint(client: NativeClient, screen: string) {
	const rows = rowsOf(screen);
	const panel = rows.map((row) => row.trim());
	const footer = [PICKER_FOOTER.model, PICKER_FOOTER.effort, SESSION_ONLY_EFFORT_FOOTER, MORE_MODELS_FOOTER, CACHED_MODEL_FOOTER]
		.some((pattern) => pickerFooter(rows, pattern) !== null);
	return {
		rows: rows.length,
		heading: panel.some((row) => row === EFFORT_HEADING || row === MODEL_HEADING || row === CACHED_MODEL_HEADING),
		rail: rows.some((row) => effortRail.test(row)),
		labels: rows.some((row) => effortLabels.test(row) || compactEffort.test(row) || ordinal.test(row)),
		footer,
		input_box: client === 'claude' ? claudeInputFrame(screen, true) !== null : rows.some((row) => /^›(?:\s|$)/.test(row))
	};
}

const CACHED_MODEL_BODY = /^Your next response will be slower and use more tokens This conversation is cached for the current model\. Switching to ((?:Opus|Sonnet|Haiku|Fable) \d+(?:\.\d+)*) means the full history gets re-read\. (❯ )?1\. Yes, switch to \1 (❯ )?2\. No, go back$/;

function cachedModelDialog(lines: string[]) {
	const rows = lines.map((row) => row.trim()).filter(Boolean);
	const heading = rows.lastIndexOf(CACHED_MODEL_HEADING);
	const footer = pickerFooter(rows, CACHED_MODEL_FOOTER);
	if (heading < 1 || !footer) return null;
	const match = CACHED_MODEL_BODY.exec(rows.slice(heading + 1, -footer.length).join(' ').replace(/\s+/g, ' '));
	if (!match || Boolean(match[2]) === Boolean(match[3])) return null;

	const border = rows[heading - 1];
	if (!pickerRule.test(border)) {
		if (!claudeRule.test(border)) return null;
		// An undersized viewport can clip the dialog itself. Recent text supplies its
		// top and the command, but any model picker rows between them are immaterial.
		const lastPrompt = rows.slice(0, heading - 1).findLast((row) =>
			row.startsWith('❯') && !ordinal.test(row) && !/^❯ [▸▾]\s+More models$/.test(row));
		if (lastPrompt !== '❯ /model') return null;
	}
	return { model: match[1], acceptSelected: Boolean(match[2]) };
}

/** Claude can require a second confirmation when the current model has cached the conversation. */
export function claudeCachedModelConfirmation(screen: string, model: string): boolean {
	const dialog = cachedModelDialog(rowsOf(screen));
	return dialog?.acceptSelected === true && dialog.model === modelShort(model);
}

/** The screen after closing a model picker shows no model change since `before`. */
export function modelUnchanged(before: string, after: string): boolean {
	const rows = history('claude', after);
	// Claude says so under the command it just ran, whatever a redraw repeated above it.
	const command = rows.findLastIndex((row) => row.startsWith('❯ /model'));
	if (command >= 0 && rows[command + 1]?.startsWith('⎿ Kept model as ')) return true;
	const changes = (lines: string[]) => lines.filter((row) => row.startsWith('⎿ Set model to '));
	const earlier = changes(history('claude', before));
	const later = changes(rows);
	// Older rows may have scrolled away; a new one would be the last.
	return later.length <= earlier.length && (!later.length || later.at(-1) === earlier.at(-1));
}

/** Native acknowledgements belong directly above the composer, independently of the status header. */
export function acknowledgedAfter(client: NativeClient, before: string, after: string, pair: NativePair, kind: PickerKind): boolean {
	const earlier = history(client, before);
	const later = history(client, after);
	const last = later.at(-1);
	if (client === 'codex') {
		const count = (rows: string[]) => rows.filter((row) => CODEX_ACK.test(row)).length;
		return last === codexAck(pair) && (count(later) > count(earlier) || appendedAfterScroll(earlier, later));
	}
	if (later.at(-2) !== `❯ /${kind}`) return false;
	const count = (rows: string[]) => rows.filter((row, index) =>
		rows[index - 1] === `❯ /${kind}` && (kind === 'model' ? CLAUDE_MODEL_ACK.test(row) : row.startsWith('⎿ Set effort level to '))).length;
	return (count(later) > count(earlier) || appendedAfterScroll(earlier, later, later.length)) && (kind === 'model' ? pair.model !== null && last === modelAck(pair.model) :
		isEffortAck(last, pair.effort));
}

/** Align the existing tail with the new history. Claude can also replay old history above that tail. */
function appendedAfterScroll(before: string[], after: string[], starts = 4): boolean {
	let longest = 1;
	let end = after.length;
	for (let start = 0; start < Math.min(starts, after.length); start++) {
		for (let length = Math.min(before.length, after.length - start); length >= longest; length--) {
			if (!before.slice(-length).every((row, index) => row === after[start + index])) continue;
			end = length > longest ? start + length : Math.max(end, start + length);
			longest = length;
			break;
		}
	}
	return end < after.length;
}

/** Confirm that dismissing a picker restored the same observable settings. */
export function claudeSettingsUnchanged(before: string, after: string): boolean {
	const previous = liveNativeSettings('claude', before);
	const current = liveNativeSettings('claude', after);
	if (!previous || current?.model !== previous.model || current.effort !== previous.effort) return false;
	const changes = (screen: string) => history('claude', screen)
		.filter((line) => CLAUDE_MODEL_RESULT.test(line) || CLAUDE_EFFORT_RESULT.test(line));
	const earlier = changes(before);
	const later = changes(after);
	return modelUnchanged(before, after) && later.length <= earlier.length &&
		(!later.length || later.at(-1) === earlier.at(-1));
}
