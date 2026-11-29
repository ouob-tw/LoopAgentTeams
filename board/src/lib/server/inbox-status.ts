// What the inbox holds now, for `board inbox`: the page's own rules applied to the real data, but
// with nothing written. The running board does the settling, pruning and archiving; here an archive
// that is due only counts in memory.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { askNote, askRows, askTitle, ASK_KIND_TEXT } from '../board/ask-inbox.ts';
import { BOARD_ASK_STATE_TEXT, type BoardAskState } from '../board/board-asks.ts';
import { EMPTY_CLOSED } from '../board/closed-agents.ts';
import { sortEntries } from '../board/inbox.ts';
import { summaryPlain } from '../board/summary-links.ts';
import { everyController, itemLabel } from '../board/types.ts';
import { isAskFile, readAsks } from './board-asks.ts';
import type { BoardConfig } from './config.ts';
import { listAgents } from './hcom.ts';
import { listControllers, readAnswered } from './helper.ts';
import { loadInboxState, type InboxState } from './inbox-state.ts';
import { answeredSources, archiveDue, buildSnapshot, withRecorded, type Sources } from './model.ts';
import { isEventWait, linkedAgain, ordinaryPauses, readPauses } from './paused.ts';
import { createReportReader } from './reports.ts';

export interface InboxStatus {
	/** One line for each entry the inbox lists, in the page's order. */
	open: string[];
	/** The 已處理 count the page shows. */
	processedCount: number;
	/** How many ended asks are in each state; the rest of the processed items have no state. */
	endedAsks: Map<BoardAskState, number>;
	/** What could not be read: the rest may be incomplete. */
	problems: string[];
}

const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim().slice(0, 80);

/** What the folder's readers silently leave out: a record file not among those they returned, or any
 *  file beside one that is not JSON. A folder that does not exist holds none. */
function unreadable(label: string, dir: string, read: Iterable<string>): string[] {
	let names: string[];
	try {
		names = readdirSync(dir);
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === 'ENOENT' ? [] : [`${label}資料夾讀不出來：${(error as Error).message}`];
	}
	const readable = new Set(read);
	const damaged = (name: string) => {
		try {
			JSON.parse(readFileSync(join(dir, name), 'utf8'));
			return false;
		} catch {
			return true;
		}
	};
	return names
		.filter((name) => isAskFile(name) && (damaged(name) || (name.split('.').length === 2 && !readable.has(name.slice(0, -'.json'.length)))))
		.map((name) => `${label} ${name} 讀不出來`);
}

export async function readInboxStatus(config: BoardConfig): Promise<InboxStatus> {
	const [helper, reports, listed] = await Promise.all([listControllers(config), createReportReader(config.reportsDir)(), listAgents(config)]);
	const active = helper.ok ? helper.controllers : [];
	const answered = await readAnswered(config, answeredSources(active, reports.files));
	const pauses = readPauses(config.pausedDir);
	const now = config.now();
	const problems: string[] = [];
	let state: InboxState | null = null;
	try {
		state = loadInboxState(config.stateDir);
	} catch (error) {
		problems.push(`已讀與封存紀錄讀不出來：${(error as Error).message}`);
	}
	const sources: Sources = {
		active: answered.ok ? withRecorded(active, answered.files) : active,
		helperError: helper.ok ? null : helper.reason,
		reportFiles: reports.files,
		duties: reports.duties,
		reportsError: reports.error,
		running: listed.ok ? new Set(listed.agents.flatMap((agent) => (agent.sessionId ? [agent.sessionId] : []))) : null,
		paused: new Set([...ordinaryPauses(pauses).keys()].filter((id) => !(listed.ok && linkedAgain(listed.agents, id)))),
		hcomError: listed.ok ? null : listed.reason,
		agents: [],
		herdrError: null,
		workspaces: [],
		closed: EMPTY_CLOSED,
		pruneError: null,
		answered: answered.ok ? answered.files : [],
		answeredError: answered.ok ? null : answered.reason,
		ledgers: new Map(),
		ledgersError: null,
		unattended: new Map(),
		unattendedError: null,
		// Only whether each waits counts here, not its task's name.
		aways: new Map([...pauses].flatMap(([id, record]) => (isEventWait(record) ? [[id, { taskId: record.task_id, taskName: record.task_id, since: record.paused_at }] as const] : [])))
	};
	if (state) archiveDue(sources, state, now);
	const snapshot = buildSnapshot(sources, state, now);
	const asks = readAsks(config.asksDir, { now, executionWaitMs: config.askExecutionWaitMs });
	problems.push(
		...snapshot.errors,
		// Without the helper every controller repeats that failure, already in the errors.
		...(helper.ok ? everyController(snapshot) : []).flatMap((controller) => (controller.error ? [`${controller.hcomName}：${controller.error}`] : [])),
		...unreadable('提問', config.asksDir, asks.map((ask) => ask.id)),
		...unreadable('暫停紀錄', config.pausedDir, pauses.keys())
	);

	const rows = askRows(asks, []);
	const ended = rows.filter((row) => !row.open);
	const endedAsks = new Map<BoardAskState, number>();
	for (const { ask } of ended) endedAsks.set(ask.state, (endedAsks.get(ask.state) ?? 0) + 1);
	const items = snapshot.inbox.filter((item) => item.kind === 'question' || item.readAt === null);
	const open = sortEntries(items, rows.filter((row) => row.open)).map((entry) =>
		entry.kind === 'item'
			? [itemLabel(entry.item), entry.item.project, oneLine(summaryPlain(entry.item.title))].join('\t')
			: [ASK_KIND_TEXT[entry.row.ask.kind], entry.row.project, oneLine(askTitle(entry.row)), askNote(entry.row, now)].join('\t')
	);
	return { open, processedCount: snapshot.processedCount + ended.length, endedAsks, problems };
}

/** The status as the command prints it. */
export function formatInboxStatus({ open, processedCount, endedAsks, problems }: InboxStatus): string {
	const states = [...endedAsks].map(([state, count]) => `${BOARD_ASK_STATE_TEXT[state]} ${count}`);
	return [
		`待辦 ${open.length}`,
		...open.map((line) => `  ${line}`),
		`已處理 ${processedCount}`,
		...states.map((line) => `  提問：${line}`),
		...problems.map((problem) => `讀不到：${problem}`)
	].join('\n');
}
