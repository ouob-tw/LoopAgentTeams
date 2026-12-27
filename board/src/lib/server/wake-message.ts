// Whether the text a resume went with arrived (#1007). hcom reporting the client ready, or listing it,
// is no proof: the client can end before it reads its first message, as it does when hcom cannot
// write its own database. The proof is the message in the conversation's own record, which the panel
// helper reads for Claude, Codex and agy alike. Nothing here sends anything again.
import { open } from 'node:fs/promises';
import { join } from 'node:path';
import type { Board } from './board.ts';
import type { WakeView } from '../board/wake.ts';
import { listAgents } from './hcom.ts';
import { readTranscript } from './helper.ts';
import { listHerdrAgents } from './herdr.ts';
import { exceptionFields, log } from './log.ts';
import { clientGone } from './process-hooks.ts';
import { appendMessage, resumedIn } from './resume-record.ts';
import { appendTo, readLines } from './sent-log.ts';
import { wakesOf } from './wake-record.ts';

/** How often the record is looked at: a client takes its first message within seconds, or late. */
const POLL_MS = 1_000;
const SOON_MS = 30_000;
const POLL_LATE_MS = 5_000;
/** How many reads in a row may show the client nowhere before it counts as gone. */
const GONE_AFTER = 3;
/** A page that asks again after the follower is over makes at most one look per this long. */
const LOOK_EVERY_MS = 5_000;
/** How long a message taken for lost is still looked for when a page asks. */
const LOST_LOOKED_MS = 3_600_000;
/** Pages of the record read back for a message sent a while ago. */
const PAGES = 10;
/** How much of the end of hcom's log is searched for why a client ended. */
const LOG_TAIL_BYTES = 512 * 1024;

const plain = (text: string) => text.replace(/\s+/g, ' ').trim();

/** This session's resumes with a text, oldest first. */
function resumesOf(board: Board, sessionId: string): WakeView[] {
	const { stateDir, now, launchWaitMs } = board.config;
	return wakesOf(readLines(stateDir, now()), now(), launchWaitMs).filter((wake) => wake.controllerId === sessionId && wake.messageClient);
}
const viewOf = (board: Board, wake: Pick<WakeView, 'id' | 'controllerId'>) => resumesOf(board, wake.controllerId).find((one) => one.id === wake.id);

/** Whether the record has the text as the user's message, said after this resume was logged and
 *  before the session's next one; null when the record cannot be read. */
async function arrived(board: Board, wake: WakeView): Promise<boolean | null> {
	// agy's record has whole seconds.
	const second = (time: string) => Math.floor(Date.parse(time) / 1_000) * 1_000;
	const from = second(wake.time);
	const next = resumesOf(board, wake.controllerId).find((one) => Date.parse(one.time) > Date.parse(wake.time));
	const until = next ? second(next.time) : Infinity;
	return transcriptHasMessage(board, wake.messageClient!, wake.controllerId, wake.text, from, until);
}

/** A transcript receipt for the specified conversation and input time window. */
export async function transcriptHasMessage(board: Board, client: string, sessionId: string, message: string, from: number, until = Infinity): Promise<boolean | null> {
	const text = plain(message);
	// Agy writes whole seconds and adds /plan in plan mode.
	if (client === 'agy') from = Math.floor(from / 1_000) * 1_000;
	const texts = client === 'agy' ? [text, `/plan ${text}`] : [text];
	let before: number | null = null;
	for (let page = 0; page < PAGES; page++) {
		const read = await readTranscript(board.config, client, sessionId, before);
		if (!read.ok) return read.missing ? false : null;
		const timed = read.page.items.filter((item) => item.time !== null);
		if (timed.some((item) => item.kind === 'user' && texts.includes(plain(item.text)) && Date.parse(item.time!) >= from && Date.parse(item.time!) < until)) return true;
		before = read.page.before;
		if (before === null || (timed.length && Date.parse(timed[0].time!) < from)) return false;
	}
	return false;
}

/** Look once, and note it if it arrived. */
async function look(board: Board, wake: WakeView): Promise<boolean | null> {
	const has = await arrived(board, wake);
	if (has && viewOf(board, wake)?.message !== 'delivered') {
		appendMessage(appendTo(board.config.stateDir), wake.id, 'delivered', board.config.now());
		board.resumeTold(wake.controllerId, wake.id, true);
		// Open pages read the record again, so a box still holding the text is cleared.
		board.agentActed(wake.controllerId);
	}
	return has;
}

/** Whether the resumed client is on neither list, or only in a pane back at its shell; null when a list
 *  cannot be read. */
type MessagePlace = Pick<WakeView, 'controllerId' | 'hcomName' | 'resumedName' | 'resumeClient' | 'messageClient' | 'earlierPanes'>;

async function gone(board: Board, wake: MessagePlace): Promise<boolean | null> {
	const [hcom, herdr] = await Promise.all([listAgents(board.config), listHerdrAgents(board.config)]);
	if (!hcom.ok || !herdr.ok) return null;
	// Under its name only while it has no session yet: another conversation may have taken the name.
	const names = [wake.hcomName, wake.resumedName];
	const client = wake.resumeClient ?? wake.messageClient;
	if (hcom.agents.some((agent) => agent.client === client &&
		(agent.sessionId === wake.controllerId || (agent.sessionId === null && (names.includes(agent.name) || (agent.baseName && names.includes(agent.baseName))))))) return false;
	const shown = resumedIn(wake, herdr.agents.filter((agent) => agent.client === client));
	return !shown || (await clientGone(board.config, shown.pane));
}

/** Follow an event's recorded input using the wake receipt and missing-client rules. */
export async function eventMessageOutcome(
	board: Board, sessionId: string, name: string | null, text: string, at: number, current: () => boolean
): Promise<'delivered' | 'lost' | 'unknown'> {
	const deadline = Date.now() + Math.min(SOON_MS, board.config.launchWaitMs);
	const place: MessagePlace = { controllerId: sessionId, resumeClient: 'agy', messageClient: 'agy', hcomName: name ?? '', resumedName: name };
	let missing = 0;
	while (current()) {
		const left = await gone(board, place);
		missing = left ? missing + 1 : left === null ? missing : 0;
		const has = await transcriptHasMessage(board, 'agy', sessionId, text, at);
		if (has) return 'delivered';
		if (missing >= GONE_AFTER && has === false) return 'lost';
		const remaining = deadline - Date.now();
		if (remaining <= 0) break;
		await new Promise((resolve) => setTimeout(resolve, Math.min(POLL_MS, remaining)));
	}
	return 'unknown';
}

/** Why hcom ended the client, in the words of its log; null when it does not say. */
async function spawnFailure(board: Board, wake: WakeView): Promise<string | null> {
	const file = await open(join(board.config.hcomDir, '.tmp/logs/hcom.log')).catch(() => null);
	if (!file) return null;
	try {
		const { size } = await file.stat();
		const start = Math.max(0, size - LOG_TAIL_BYTES);
		const { buffer, bytesRead } = await file.read(Buffer.alloc(size - start), 0, size - start, start);
		for (const line of buffer.toString('utf8', 0, bytesRead).split('\n').reverse()) {
			if (!line.includes('"spawn_failed"')) continue;
			try {
				const { event, instance, msg, ts } = JSON.parse(line);
				// The log has whole seconds.
				if (event === 'spawn_failed' && [wake.hcomName, wake.resumedName].includes(instance) && Date.parse(ts) + 1_000 > Date.parse(wake.time)) return String(msg);
			} catch {
				// The cut first line.
			}
		}
		return null;
	} catch {
		return null;
	} finally {
		await file.close();
	}
}

/** Followed by this board process, by entry ID. */
const following = new Map<string, Promise<void>>();

/** Watch a resume just made until its text arrived, its client is gone or the wait is over. */
export function followMessage(board: Board, wake: Pick<WakeView, 'id' | 'controllerId'>): Promise<void> {
	const { config } = board;
	// A page's read may have started one while hcom still ran.
	const running = following.get(wake.id);
	if (running) return running;
	const follow = async () => {
		const started = Date.now();
		let missing = 0;
		let past = 0;
		let seen = false;
		for (;;) {
			const now = viewOf(board, wake);
			if (!now || (now.message !== 'waiting' && now.message !== 'unknown')) return;
			// A client already missing when the wait runs out is still told gone or not, if the lists can be read.
			if (now.message === 'unknown' && (missing === 0 || past++ >= GONE_AFTER)) return;
			// The lists first: a message that arrived just before the client ended is still found.
			const left = await gone(board, now);
			missing = left ? missing + 1 : left === null ? missing : 0;
			seen ||= left === false || now.closed === 'succeeded' || now.outcome === 'started';
			const has = await look(board, now);
			if (has) return;
			// A record that cannot be read does not say it is lost, nor does a client not seen yet, which may
			// just be slow, unless hcom's log says it failed.
			const why = missing >= GONE_AFTER && has === false ? await spawnFailure(board, now) : null;
			if (why || (missing >= GONE_AFTER && has === false && seen)) {
				appendMessage(appendTo(config.stateDir), now.id, 'lost', config.now(), `client 在收到訊息前就結束了${why ? `：${why}` : ''}`);
				return;
			}
			await new Promise((resolve) => setTimeout(resolve, missing || Date.now() - started < SOON_MS ? POLL_MS : POLL_LATE_MS));
		}
	};
	const started = follow()
		// Lost here, ended by a later check or given up by the user: its controller does not go to work for it.
		.then(() => {
			if (viewOf(board, wake)?.message === 'lost') board.resumeTold(wake.controllerId, wake.id, false);
		})
		.catch((error) => log('ERROR', 'board.wake', 'message_follow_failed', { session_id: wake.controllerId, ...exceptionFields(error) }))
		.finally(() => following.delete(wake.id));
	following.set(wake.id, started);
	return started;
}

/** What is known of the text by the end of the follow; null without one to follow. */
export async function messageOutcome(board: Board, wake: Pick<WakeView, 'id' | 'controllerId'>): Promise<Pick<WakeView, 'message' | 'messageReason'> | null> {
	await following.get(wake.id);
	return viewOf(board, wake) ?? null;
}

/** Whether a text this session was resumed with is still awaited: it may yet arrive, so nothing is
 *  resumed again, though the lists lack the client for a moment. */
export const messageAwaited = (board: Board, sessionId: string): boolean => resumesOf(board, sessionId).at(-1)?.message === 'waiting';

const lookedAt = new Map<string, number>();
/** Sessions asked for again too soon: looked at once more when it is time. */
const lookDue = new Set<string>();

/** A page asks for this session's log: look again for a text not seen yet that nothing follows, after a
 *  board restart or once the wait is over. What it finds is in the log by the page's next read. */
export function lookAgain(board: Board, sessionId: string): void {
	const last = lookedAt.get(sessionId);
	const left = last === undefined ? 0 : last + LOOK_EVERY_MS - Date.now();
	if (left > 0) {
		if (lookDue.has(sessionId)) return;
		lookDue.add(sessionId);
		setTimeout(() => {
			lookDue.delete(sessionId);
			lookAgain(board, sessionId);
		}, left).unref();
		return;
	}
	const now = board.config.now();
	const due = resumesOf(board, sessionId).filter(
		(wake) => !following.has(wake.id) && wake.message !== 'delivered' && (wake.message !== 'lost' || now - Date.parse(wake.time) < LOST_LOOKED_MS)
	);
	if (!due.length) return;
	lookedAt.set(sessionId, Date.now());
	for (const wake of due) {
		// Still within the wait: a restarted board takes the follow up again.
		if (wake.message === 'waiting') void followMessage(board, wake);
		else void look(board, wake).catch(() => undefined);
	}
}
