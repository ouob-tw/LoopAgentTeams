// Per-device memory in the browser. When storage is unavailable the board works the same, it
// just does not remember.
//
// The appearance keys and limits below are also read by the startup script in `src/app.html`,
// which applies them before the first paint; keep the two in step.

export const THEMES = ['dark', 'light'] as const;
export type Theme = (typeof THEMES)[number];
export const THEME_KEY = 'lat-board-theme';

export const oppositeTheme = (theme: Theme): Theme => (theme === 'dark' ? 'light' : 'dark');

/** What shows for this saved value (nothing saved or unknown means follow the system) under this system theme.
 *  `auto` is true while the choice reads as 自動: nothing saved, or a saved theme equal to the system's. */
export function resolveTheme(saved: string | null, system: Theme): { theme: Theme; auto: boolean } {
	const chosen = THEMES.find((theme) => theme === saved) ?? null;
	return { theme: chosen ?? system, auto: chosen === null || chosen === system };
}

/** Where the usage line's style used to be kept. It is the board's setting for every device now;
 *  the old value is only cleared. */
export const LEGACY_USAGE_STYLE_KEY = 'lat-board-usage-style';

/** Overall size, in percent of the browser's own text size. */
export const SCALE = { key: 'lat-board-scale', min: 80, max: 150, step: 10, base: 100 } as const;

/** The smallest text size in px; nothing saved means no floor. */
export const MIN_FONT = { key: 'lat-board-min-font', min: 10, max: 24, step: 1, start: 12 } as const;

/** The 終端分頁's text size in px; nothing saved means the default. It ignores 整體大小 and 最小字體. */
export const SCREEN_FONT = { key: 'lat-board-screen-font', min: 10, max: 28, step: 1, base: 16 } as const;

/** '1' while the wide layout's roster is folded into the rail. */
export const FOLDED_KEY = 'lat-board-roster-folded';

/** '1' while a phone's command line is put away behind its floating button. */
export const COMMAND_HIDDEN_KEY = 'lat-board-command-hidden';

/** What is typed in the command line and not sent yet, so a reload keeps it. */
export const COMMAND_DRAFT_KEY = 'lat-board-command-draft';

/** The same for each agent's own draft, as JSON from agent ID to text. */
export const AGENT_DRAFTS_KEY = 'lat-board-agent-drafts';
/** Before an agent's session ID: its box (agent-boxes.svelte.ts). The key above is an earlier build's, moved here. */
export const AGENT_BOX_PREFIX = 'lat-board-agent-box:';

/** Which list the middle column shows: the inbox, or the Herdr 分頁. */
export const MIDDLE_TAB_KEY = 'lat-board-middle-tab';

/** How an opened ticket draws its stage times: one line per segment, or three lanes. */
export const STAGE_VIEW_KEY = 'lat-board-stage-view';

/** '1' while an information page shows its details (path, Herdr place). */
export const INFO_DETAILS_KEY = 'lat-board-info-details';

/** Where the translation switch used to be kept. Whether conversations open translated is the
 *  board's setting for every device now; the old value is only cleared. */
export const LEGACY_TRANSLATE_KEY = 'lat-board-translate';

/** Column widths of the wide layout in px. The defaults live in the page's styles. */
export const WIDTHS = {
	roster: { key: 'lat-board-roster-width', min: 170, max: 440 },
	inbox: { key: 'lat-board-inbox-width', min: 0, max: 720 }
} as const;
export type Column = keyof typeof WIDTHS;

export function remembered<T extends string>(key: string, allowed: readonly T[], fallback: T): T {
	try {
		const saved = localStorage.getItem(key) as T | null;
		return saved !== null && allowed.includes(saved) ? saved : fallback;
	} catch {
		return fallback;
	}
}

/** The saved number, or null when nothing usable is saved: missing, not a number or out of range. */
export function rememberedNumber(key: string, min: number, max: number): number | null {
	try {
		const saved = localStorage.getItem(key);
		const value = Number(saved);
		return saved !== null && saved.trim() !== '' && value >= min && value <= max ? value : null;
	} catch {
		return null;
	}
}

/** The saved text as it is, or '' when nothing is saved. */
export function rememberedText(key: string): string {
	try {
		return localStorage.getItem(key) ?? '';
	} catch {
		return '';
	}
}

/** Whether it is saved now. */
export function remember(key: string, value: string): boolean {
	try {
		localStorage.setItem(key, value);
		return true;
	} catch {
		// Private mode, or storage full or blocked.
		return false;
	}
}

export function forget(key: string): void {
	try {
		localStorage.removeItem(key);
	} catch {
		// Private mode or blocked storage.
	}
}
