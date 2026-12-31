// Queued messages as the clients drew them in a 75-column pane, read with `herdr pane read --format
// ansi` (Claude Code 2.1.358, Codex CLI 0.180.0, Antigravity CLI 1.6.7, Herdr 0.9.5;
// ouob-tw/LoopAgentTeams-work#1159, rows 9 and 13). Only the footers are put together here.
const R = '\x1b[0m';
const RULE = '─'.repeat(75);
const GRAY = '\x1b[38;2;95;95;95m';
const BLACK = '\x1b[38;2;0;0;0m';
const BG = '\x1b[48;2;240;240;240m';

export const FIRST = ['ROW13_FIRST. Reply with FIRST_OK only after the current command: alpha', 'bravo charlie delta echo foxtrot golf hotel india juliet kilo lima mike', 'november oscar papa quebec ROW13_END_LONG.'];
export const SECOND = ['ROW13_SECOND. Reply with SECOND_OK after the current command.', 'ROW13_LINE_TWO. This is the second literal line.', 'ROW13_LINE_THREE. This is the third literal line.'];

/** One of Claude's messages: `❯` and its text in one gray while it waits, the text black once sent. */
export const claudeMessage = (lines: string[], state: 'queued' | 'sent'): string[] =>
	lines.map((line, index) => {
		const pad = `${R}${BG}  ${R}`;
		if (state === 'queued') return index ? `${pad}${GRAY}${BG}${line}${pad}` : `${R}${GRAY}${BG}❯ ${line}${pad}`;
		return index ? `${pad}${BLACK}${BG}${line}${pad}` : `${R}${GRAY}${BG}❯ ${R}${BLACK}${BG}${line}${pad}`;
	});
const claudeRule = `${R}\x1b[38;2;138;138;138m${RULE}${R}`;
export const CLAUDE_HINT_BOX = `${R}${GRAY}❯\u00a0Press up to edit queued messages${R}`;
export const CLAUDE_TYPED_HINT_BOX = `${R}${GRAY}❯\u00a0${R}Press up to edit queued messages`;
export const CLAUDE_EMPTY_BOX = `${R}${GRAY}❯\u00a0${R}`;
const CLAUDE_QUEUED = `${R}${GRAY}  ⎿  Queued · ctrl+enter to send now${R}`;
/** Claude's screen: `messages` one below another, the queue's hint under them when `queued`. */
export const claudeScreen = (messages: string[][], { queued = true, box = CLAUDE_HINT_BOX } = {}): string =>
	[
		`${R}${BLACK}●${R} ${R}\x1b[1mBash${R}(sleep 24)`,
		`${R}${GRAY}  ⎿  Running…${R}`,
		'',
		...messages.flatMap((message, index) => (index ? ['', ...message] : message)),
		...(queued ? [CLAUDE_QUEUED] : []),
		'',
		`${R}\x1b[38;2;178;76;51m●${R} ${R}\x1b[38;2;178;76;51mChurning… ${R}${GRAY}(3s · ↓${R} ${R}${GRAY}80 tokens)${R}`,
		'',
		claudeRule,
		box,
		claudeRule,
		'  ⏵⏵ auto mode on (shift+tab to cycle)'
	].join('\n');

const codexRule = `${R}\x1b[38;2;128;128;128m${RULE}${R}`;
export const CODEX_EMPTY_BOX = `${R}\x1b[1m›${R} ${R}\x1b[2mAsk Codex to do anything${R}`;
/** `framed` false is the layout without rules around the input box. */
export const codexScreen = (messages: string[][], box = CODEX_EMPTY_BOX, framed = true): string =>
	[
		`Working ${R}\x1b[2m(0s • ${R}\x1b[1mesc${R}\x1b[2m to interrupt)${R}`,
		' ',
		...(messages.length
			? [
					`${R}\x1b[2m• ${R}Queued follow-up inputs`,
					...messages.flatMap((lines) => lines.map((line, index) => (index ? `    ${R}\x1b[2m\x1b[3m${line}${R}` : `${R}\x1b[2m  ↳ ${R}\x1b[2m\x1b[3m${line}${R}`))),
					`    ${R}\x1b[1mshift+←${R}\x1b[2m edit last queued message${R}`
				]
			: []),
		framed ? codexRule : '',
		box,
		framed ? codexRule : '',
		'  gpt-6.1 high · ~/projects/alpha'
	].join('\n');

export const AGY_FIRST_ALONE = '▸ ROW13_FIRST. Reply with FIRST_OK only afte... (alt+m to send immediately)';
export const AGY_FIRST = '▸ ROW13_FIRST. Reply with FIRST_OK only after the current command: alpha...';
export const AGY_SECOND = '▸ ROW13_SECOND. Reply with SECOND_OK after t... (alt+m to send immediately)';
/** The second once sent: the hint is gone and more of its first line shows. */
export const AGY_SECOND_SENT = '▸ ROW13_SECOND. Reply with SECOND_OK after the current command....';
const agyRule = `${R}\x1b[38;5;8m${RULE}${R}`;
export const agyScreen = (rows: string[], box = `${R}\x1b[38;5;12m>${R}`): string =>
	[
		`${R}\x1b[38;5;3m○${R} ${R}\x1b[1m\x1b[38;5;3mRunning${R} ${R}\x1b[38;5;7m(sleep 24)${R} ${R}\x1b[38;5;7m(ctrl+o to expand)${R}`,
		'⡿ Running command... 1s',
		...rows.map((row) => `${R}\x1b[38;5;8m${row}${R}`),
		agyRule,
		box,
		agyRule,
		'Gemini 4 Neon M · ~/projects/alpha · 5h 12% 7d 3%'
	].join('\n');
/** The one `USER_INPUT` agy records for both once Alt+M sent them. */
export const AGY_MERGED = [FIRST.join(' '), ...SECOND].join('\n');
