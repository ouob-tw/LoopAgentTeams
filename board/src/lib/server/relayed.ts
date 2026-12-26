// Which of the user's messages in a conversation the resident LINE agent typed in for the user
// (ouob-tw/LoopAgentTeams-work#1091): worked out from the sent logs, this board's and the other
// board's of the host (`peer-records.ts`), as either may have typed it, with every page the server hands
// out, so the first page, live updates, earlier pages and 「我說過的話」 agree. A client's record does
// not tell who typed. Every text the board typed in, the user's own too, takes at most one message:
// the same words said once more keep their own mark. A message no entry fits is the user's.
import { createHash } from 'node:crypto';
import { latCommand } from '../board/launch.ts';
import type { ActingVia } from '../board/answers.ts';
import type { MyMessage } from '../board/my-messages.ts';
import { plain, SENT_AFTER_MS, SENT_BEFORE_MS } from '../board/sent-jump.ts';
import type { TranscriptPage } from '../board/transcript.ts';
import { everyController } from '../board/types.ts';
import { actingVia } from './acting.ts';
import type { Board } from './board.ts';
import { readTranscript } from './helper.ts';
import { exceptionFields, log } from './log.ts';
import { readLines, type Line } from './sent-log.ts';
import { wakesOf } from './wake-record.ts';

/** A message as it is compared: its whole text as a short digest. */
export interface SaidKey {
	seq: number;
	time: string | null;
	key: string;
}
export const textKey = (text: string): string => createHash('sha256').update(plain(text)).digest('base64url').slice(0, 22);

/** A text the board typed into one conversation. */
export interface Typed {
	key: string;
	/** When typing began, in ms; for a message logged without that, when it was over. */
	at: number;
	/** The earliest a message of it can be recorded. */
	from: number;
	/** The LINE agent sent it. */
	line: boolean;
}

/** A text being typed in now, which the log gets only once that is over, while the client may have
 *  recorded it already: without it the message would show as the user's for a moment. */
interface Typing {
	/** The conversation; a launch has none yet, only the agent's name once hcom gives it. */
	sessionId?: string;
	hcomName?: string | null;
	text: string;
	at: number;
	via: ActingVia | null;
}
const typingNow = new Map<string, Typing>();
/** Note a text about to be typed, under its log entry's ID, for the request being handled; the
 *  caller may fill in what it learns. `typingOver` once the entry is logged. */
export function typing(id: string, what: Omit<Typing, 'via'>): Typing {
	const noted = { ...what, via: actingVia() };
	typingNow.set(id, noted);
	return noted;
}
export const typingOver = (id: string): void => void typingNow.delete(id);

/** agy records whole seconds. */
const second = (ms: number) => Math.floor(ms / 1_000) * 1_000;
const typed = (text: string, at: number, via: ActingVia | null | undefined, from = second(at)): Typed => ({ key: textKey(text), at, from, line: via === 'line' });

/** The lines of both boards' logs, one that both hold once. */
function linesOf(board: Board): readonly Line[] {
	const own = readLines(board.config.stateDir, board.config.now());
	const peer = board.peerLog.lines();
	if (!peer.length) return own;
	const ids = new Set(own.flatMap((line) => ('id' in line ? [line.id] : [])));
	return [...own, ...peer.filter((line) => !('id' in line && ids.has(line.id)))];
}

/** What the boards typed into this conversation, oldest first; none when the LINE agent typed
 *  nothing in, so there is nothing to mark. */
async function typedInto(board: Board, sessionId: string): Promise<Typed[]> {
	const { now, launchWaitMs } = board.config;
	const lines = linesOf(board);
	const under = [...typingNow];
	const byLine = lines.some((line) => 'via' in line && line.via === 'line' && (line.kind === 'launch' || ('controllerId' in line ? line.controllerId : 'agentId' in line ? line.agentId : null) === sessionId));
	if (!byLine && !under.some(([, one]) => one.via === 'line')) return [];

	const bound = new Map(lines.flatMap((line) => (line.kind === 'launch-bound' ? [[line.launchId, line.controllerId] as const] : [])));
	const logged = new Set<string>();
	const found: Typed[] = [];
	/** The name the conversation's agent goes by: a launch is bound only once its controller is active. */
	let name: string | null | undefined;
	const named = async (hcomName: string | null | undefined) => {
		if (!hcomName) return false;
		if (name === undefined) {
			const snapshot = await board.current();
			name = [...everyController(snapshot), ...snapshot.agents, ...snapshot.closed.agents].find((one) => one.id === sessionId)?.hcomName ?? null;
		}
		return name === hcomName;
	};
	for (const line of lines) {
		if ('id' in line) logged.add(line.id);
		if (line.kind === 'message' && line.controllerId === sessionId && line.ok) {
			const over = Date.parse(line.time);
			found.push(line.typedAt ? typed(line.text, Date.parse(line.typedAt), line.via) : typed(line.text, over, line.via, over - SENT_BEFORE_MS));
		} else if (line.kind === 'agent-action' && line.action === 'send' && line.agentId === sessionId && line.ok && line.text) {
			const over = Date.parse(line.time);
			found.push(line.typedAt ? typed(line.text, Date.parse(line.typedAt), line.via) : typed(line.text, over, line.via, over - SENT_BEFORE_MS));
		} else if (line.kind === 'launch' && line.role !== 'agent' && line.outcome !== 'failed') {
			const own = bound.has(line.id) ? bound.get(line.id) === sessionId : !line.earlierSessions.includes(sessionId) && (await named(line.hcomName));
			if (own) found.push(typed(latCommand(line.client, line.text), Date.parse(line.time), line.via));
		}
	}
	for (const wake of wakesOf(lines, now(), launchWaitMs)) {
		if (wake.controllerId === sessionId && wake.text && wake.outcome !== 'failed' && wake.outcome !== 'refused') found.push(typed(wake.text, Date.parse(wake.time), wake.via));
	}
	for (const [id, one] of under) {
		if (!logged.has(id) && (one.sessionId === sessionId || (await named(one.hcomName)))) found.push(typed(one.text, one.at, one.via));
	}
	return found.some((one) => one.line) ? found.sort((a, b) => a.at - b.at) : [];
}

/** The messages the LINE agent sent, by `seq`: each text, oldest first, takes the message with the
 *  same text nearest its time that none before it took, the earlier of two as near: the pages
 *  and 「我說過的話」 hold them in opposite orders. */
export function relayedSeqs(said: readonly SaidKey[], sent: readonly Typed[]): Set<number> {
	const taken = new Set<number>();
	const relayed = new Set<number>();
	for (const one of sent) {
		let best: { seq: number; distance: number } | null = null;
		for (const message of said) {
			if (message.key !== one.key || !message.time || taken.has(message.seq)) continue;
			const time = Date.parse(message.time);
			if (time < one.from || time > one.at + SENT_AFTER_MS) continue;
			const distance = Math.abs(time - one.at);
			if (!best || distance < best.distance || (distance === best.distance && message.seq < best.seq)) best = { seq: message.seq, distance };
		}
		if (!best) continue;
		taken.add(best.seq);
		if (one.line) relayed.add(best.seq);
	}
	return relayed;
}

/** How far back the conversation has to be known to tell who sent these messages: to the first of
 *  the sends that may have taken one of them, or taken the message of one that did. Infinity when
 *  the LINE agent sent none of those. */
export function reachOf(said: readonly SaidKey[], sent: readonly Typed[]): number {
	let reach = Infinity;
	for (const key of new Set(said.map((message) => message.key))) {
		const times = said.flatMap((message) => (message.key === key && message.time ? [Date.parse(message.time)] : []));
		let from = Infinity;
		let line = false;
		for (const one of sent.toReversed()) {
			if (one.key !== key) continue;
			const until = one.at + SENT_AFTER_MS;
			if (until < from && !times.some((time) => time >= one.from && time <= until)) continue;
			from = Math.min(from, one.from);
			line ||= one.line;
		}
		if (line) reach = Math.min(reach, from);
	}
	return reach;
}

const saidIn = (page: TranscriptPage): SaidKey[] => page.items.flatMap((item) => (item.kind === 'user' ? [{ seq: item.seq, time: item.time, key: textKey(item.text) }] : []));

/** Earlier pages read at most to tell who sent the messages of one. */
const PAGES = 10;

/** The page with the messages the LINE agent sent marked `via`. Earlier pages are read only when a
 *  message of this one may belong to a send from before it. Unmarked when that cannot be told. */
export async function withRelayed(board: Board, source: { client: string; sessionId: string }, page: TranscriptPage, signal?: AbortSignal): Promise<TranscriptPage> {
	try {
		const own = saidIn(page);
		if (!own.length) return page;
		const sent = await typedInto(board, source.sessionId);
		if (!sent.length) return page;
		const reach = reachOf(own, sent);
		if (reach === Infinity) return page;
		const said = [...own];
		let first = page;
		for (let read = 0; first.before !== null; read++) {
			const start = first.items.find((item) => item.time)?.time;
			if (start && Date.parse(start) < reach) break;
			if (read === PAGES) return page;
			const earlier = await readTranscript(board.config, source.client, source.sessionId, first.before, signal);
			if (!earlier.ok || earlier.page.revision !== page.revision) return page;
			first = earlier.page;
			said.push(...saidIn(first));
		}
		const relayed = relayedSeqs(said, sent);
		return { ...page, items: page.items.map((item) => (item.kind === 'user' && relayed.has(item.seq) ? { ...item, via: 'line' as const } : item)) };
	} catch (error) {
		// The conversation shows all the same, as the user's own words.
		log('ERROR', 'board.transcript', 'relayed_mark_failed', { client: source.client, session_id: source.sessionId, ...exceptionFields(error) });
		return page;
	}
}

/** Where a read going back through a conversation has got to: the `seq` and time of the first item read. */
export interface ReadTo {
	seq: number;
	time: number;
}

/** The same marks for 「我說過的話」, which holds the messages from the newest back as far as read.
 *  Until it is read through (`readTo`), a message that a send from before that may own is unmarked. */
export async function relayedAmong(board: Board, sessionId: string, said: readonly SaidKey[], readTo: ReadTo | null): Promise<ReadonlySet<MyMessage['seq']>> {
	try {
		const sent = await typedInto(board, sessionId);
		const relayed = relayedSeqs(said, sent);
		// Below `readTo` stands what an earlier read holds, which went back to the start.
		if (readTo) for (const message of said) if (relayed.has(message.seq) && message.seq >= readTo.seq && readTo.time >= reachOf([message], sent)) relayed.delete(message.seq);
		return relayed;
	} catch (error) {
		log('ERROR', 'board.transcript', 'relayed_mark_failed', { session_id: sessionId, ...exceptionFields(error) });
		return new Set();
	}
}
