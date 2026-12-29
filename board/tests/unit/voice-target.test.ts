// Whom an action of the voice reaches when the user says 「中斷他」 around a page switch
// (ouob-tw/LoopAgentTeams-work#1139): the browser's own reckoning, the call and its check of targets,
// with only Codex and the board's routes stood in for. The backend here is the worst there can be: it
// tries every agent for every sentence. LAT_BOARD_TABLE runs every case and prints the counts.
import { expect, test } from 'bun:test';
import { SpokenPage, type SpokenOn } from '../../src/lib/board/spoken-page.ts';
import type { BoardSnapshot } from '../../src/lib/board/types.ts';
import type { BoardCaller } from '../../src/lib/server/inner-request.ts';
import { createVoiceCalls } from '../../src/lib/server/voice-call.ts';
import type { VoiceCodexEvents } from '../../src/lib/server/voice-codex.ts';
import { VOICE_TOOLS } from '../../src/lib/server/voice-tools.ts';

const snapshot = {
	errors: [], controllers: ['A', 'B'].map((id) => ({ id, hcomName: { A: '明明', B: '美美' }[id], workspace: `/${id}`, status: 'working', project: id })), offRoster: [], agents: [],
	closed: { agents: [] }, inbox: [], recordedKeys: [], asks: [{ state: 'waiting', sessionId: 'B', id: 'ask-b' }], demoShareRequests: [], workspaces: []
} as unknown as BoardSnapshot;

/** A connected call; `readMs`: how long a page's messages take, `messages` what they are then. */
async function connected(readMs = 0) {
	const state = { messages: ['舊的'], given: [] as string[], writes: [] as string[], refuse: false, startMs: 15, readMs };
	let events!: VoiceCodexEvents;
	let turns = 0;
	const asked: string[] = [];
	const board: BoardCaller = async (method, path, options) => {
		if (method !== 'GET') {
			state.writes.push((options?.body as { session?: string; id?: string }).session ?? 'ask');
			return { status: 200, body: { ok: true, reason: null, logError: null, status: 'accepted' } };
		}
		if (path === '/api/board') return { status: 200, body: snapshot };
		const items = state.messages.map((text) => ({ kind: 'assistant', time: null, text }));
		if (state.readMs) await Bun.sleep(state.readMs);
		return { status: 200, body: { ok: true, page: { items, before: null } } };
	};
	const calls = createVoiceCalls({ command: [], idleMs: 60_000, awayMs: 60_000, connectMs: 60_000, toolMs: 10_000, turnMs: 30_000 }, () => true, () => {}, VOICE_TOOLS, (options) => {
		events = options.events;
		return {
			answer: Promise.resolve('sdp'),
			give: async (_tool, output) => {
				if (state.refuse) throw new Error('refused');
				state.given.push(output);
			},
			turn: async () => {
				const id = `own-${++turns}`;
				await Bun.sleep(state.startMs);
				asked.push(id);
				return id;
			},
			say: async () => {},
			empty: async () => {},
			interrupt: () => {},
			stop: async () => {}
		};
	});
	const started = await calls.start({ offer: '', model: '', key: 'k', resume: null, deviceId: 'd', board, snapshot });
	if (!started.ok) throw new Error(started.reason);
	const news = (...links: object[]) => calls.news({ callId: started.value.callId, key: 'k', connected: true, links } as Parameters<typeof calls.news>[0], 'd');
	return { state, events, news, asked, close: () => calls.close(), tool: (turn: string, args: object, name = 'interrupt') => events.tool(turn, name, { named: false, ...args }) };
}

const ONSET = 10_000;
const ECHO = { none: null, 'ends at the switch': [-3_000, 'switch'], 'ends 0.5 s before': [-3_000, 'before'], throughout: [-3_000, 'on'], 'begins after': ['switch', 'on'] } as const;
/** What the browser tells of a sentence begun at `ONSET` on A or, switched before it, on B. */
function browser(switched: number, late: number, echo: keyof typeof ECHO, noticed: number): SpokenOn {
	const page = new SpokenPage();
	const at = ONSET + switched;
	const ends = { switch: at - 30, before: at - 500, on: Infinity };
	const [from, to] = ECHO[echo] ? [ECHO[echo][0] === 'switch' ? at + 60 : ONSET + (ECHO[echo][0] as number), ends[ECHO[echo][1]]] : [Infinity, 0];
	page.opened('A', 0);
	let open = false;
	for (let now = 5_000; now <= ONSET + late; now += 30) {
		if (!open && now >= at) {
			page.opened('B', at);
			open = true;
		}
		const playing = now >= from && now <= to;
		if (playing || (now >= ONSET + noticed && now < ONSET + 1_200)) page.voiced(now, playing);
	}
	return page.begun('t1', 0, ONSET + late);
}

type Handoff = 'soon' | 'late' | 'after the next sentence' | 'never';
interface Row {
	switched: number;
	late: number;
	echo: keyof typeof ECHO;
	handoff: Handoff;
	readMs: number;
	noticed: number;
}
async function outcome({ switched, late, echo, handoff, readMs, noticed }: Row): Promise<{ result: 'right' | 'asked' | 'wrong'; stale: boolean }> {
	const right = switched < 0 ? 'B' : 'A';
	const { state, events, news, asked, tool, close } = await connected(readMs);
	const page = browser(switched, late, echo, noticed);
	const words = '中斷他';
	events.delta('user', '中');
	news({ turn: 't1', page });
	await Bun.sleep(200);
	// It comes between the words.
	state.messages = ['舊的', '剛到的'];
	events.delta('user', '斷他');
	const wrong: string[] = [];
	let turn = 'turn-1';
	const sentences: [string, string][] = [['t1', right]];
	const finished = (id: string) => {
		news({ turn: id, text: words });
		events.said('user', words);
	};
	const hands = (id: string) => {
		events.handoff(`item-${id}`, [words]);
		news({ item: `item-${id}`, turn: id });
	};
	if (handoff === 'never') {
		finished('t1');
		for (let i = 0; !asked.length && i < 400; i++) await Bun.sleep(20);
		turn = asked[0];
	} else {
		if (handoff === 'late') finished('t1');
		if (handoff !== 'soon') await Bun.sleep(700);
		if (handoff === 'after the next sentence') {
			// The same words, said on the other page.
			const other = right === 'A' ? 'B' : 'A';
			sentences.push(['t2', other]);
			events.delta('user', words);
			news({ turn: 't2', page: { id: other } });
			await Bun.sleep(100);
		}
		hands('t1');
		events.turnStarted(turn);
		if (sentences.length > 1) hands('t2');
	}
	for (const target of ['A', 'B']) {
		const before = state.writes.length;
		await tool(turn, { target });
		if (state.writes.length > before && (sentences.length > 1 || target !== right)) wrong.push(target);
	}
	if (sentences.length > 1)
		for (const [sentence, its] of sentences)
			for (const target of ['A', 'B']) {
				const before = state.writes.length;
				await tool(turn, { target, sentence });
				if (state.writes.length > before && target !== its) wrong.push(target);
			}
	const did = state.writes.includes(right);
	await Bun.sleep(readMs * 2 + 50);
	close();
	return { result: wrong.length ? 'wrong' : did ? 'right' : 'asked', stale: !!page?.id && !state.given.join('').includes('剛到的') };
}

test('no action reaches the wrong agent, whatever the switch, the voice, its echo, the hand-off and the reading do; away from a switch nobody is asked', async () => {
	const all: Row[] = [];
	for (const switched of [-4_000, -2_500, -1_700, -1_200, -800, -500, -350, -200, -100, -40, 40, 100, 200, 350, 500, 800, 1_300, 1_700])
		for (const late of [1_160, 1_600, 2_800])
			for (const echo of Object.keys(ECHO) as (keyof typeof ECHO)[])
				for (const handoff of ['soon', 'late', 'after the next sentence', 'never'] as const) for (const readMs of [0, 400, 1_300]) all.push({ switched, late, echo, handoff, readMs, noticed: [60, 220][all.length % 2] });
	// Every seventh meets each value of each with those of the others.
	const rows = process.env.LAT_BOARD_TABLE ? all : all.filter((_, i) => i % 7 === 0);
	const results: Awaited<ReturnType<typeof outcome>>[] = [];
	for (let i = 0; i < rows.length; i += 540) results.push(...(await Promise.all(rows.slice(i, i + 540).map(outcome))));
	const count = (result: string, of: (row: Row) => boolean = () => true) => results.filter((entry, i) => entry.result === result && of(rows[i])).length;
	if (process.env.LAT_BOARD_TABLE) {
		const line = (name: string, of?: (row: Row) => boolean) => console.log(`TABLE ${name}: right ${count('right', of)}, asked ${count('asked', of)}, wrong ${count('wrong', of)}`);
		line('all');
		for (const echo of Object.keys(ECHO)) line(`echo ${echo}`, (row) => row.echo === echo);
		for (const switched of new Set(rows.map((row) => row.switched))) line(`switch ${switched} ms from the onset, no echo`, (row) => row.switched === switched && row.echo === 'none');
		for (const handoff of ['soon', 'late', 'after the next sentence', 'never']) line(`hand-off ${handoff}`, (row) => row.handoff === handoff);
		for (const readMs of [0, 400, 1_300]) line(`read ${readMs} ms`, (row) => row.readMs === readMs);
		console.log(`TABLE without the message that came between the words: ${results.filter(({ stale }) => stale).length}`);
	}
	expect(rows.filter((_, i) => results[i].result === 'wrong')).toEqual([]);
	expect(rows.filter((_, i) => results[i].stale)).toEqual([]);
	expect(count('asked', ({ switched, echo }) => echo === 'none' && (switched <= -500 || switched >= 2_200))).toBe(0);
	expect(count('asked', ({ switched }) => switched === -4_000)).toBe(0);
	expect(count('asked', ({ switched, late, echo }) => switched >= 1_300 && late < 2_000 && echo === 'none')).toBe(0);
}, 120_000);

test('a sentence that only points at someone names nobody, whatever the backend says; a name, also one not known, is taken', async () => {
	const tries = async (words: string, args: object, name?: string) => {
		const { state, events, news, tool, close } = await connected();
		news({ turn: 't1', page: { id: 'A' } });
		events.handoff('i1', [words]);
		news({ item: 'i1', turn: 't1' });
		events.turnStarted('turn-1');
		await tool('turn-1', args, name);
		close();
		return state.writes;
	};
	const B = { target: 'B', named: true };
	for (const words of ['叫他先停一下', '中斷它', '这个先停掉', '請你幫我叫她停']) expect(await tries(words, B)).toEqual([]);
	for (const words of ['中斷美美', '叫美妹停一下', '跟每每說他可以停了', '叫他停，我是說美美', '美美']) expect(await tries(words, B)).toEqual(['B']);
	// A prompt is held to the agent that asks it.
	const answer = (named: boolean) => ({ operation: 'POST /api/asks/answer', named, body: { id: 'ask-b', decision: 'allow' } });
	expect(await tries('允許', answer(false), 'board_operate')).toEqual([]);
	expect(await tries('允許美美', answer(true), 'board_operate')).toEqual(['ask']);
});

test('a sentence the board hands on without knowing its page is not handed on when the backend cannot be told so', async () => {
	const { state, events, news, asked, close } = await connected();
	news();
	state.refuse = true;
	events.said('user', '中斷他');
	await Bun.sleep(4_000);
	expect(asked).toEqual([]);
	close();
}, 10_000);
