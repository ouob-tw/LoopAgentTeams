// 插隊 (`POST /api/agents/steer`): each client's own shortcut into its pane and never Esc, nothing
// pressed when nothing waits, over a draft, on an unread screen or once the time is up; and the
// queue the conversation's stream carries. Herdr and hcom are fakes; the screens are the clients' own
// (`tests/fixtures/queued-messages.ts`).
import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test';
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { STEER_REASON, type AgentAction, type SteerResponse } from '../../src/lib/board/agent-actions.ts';
import type { TranscriptUpdate } from '../../src/lib/board/transcript.ts';
import { AGY_FIRST, AGY_MERGED, AGY_SECOND, AGY_SECOND_SENT, agyScreen, CLAUDE_EMPTY_BOX, CLAUDE_TYPED_HINT_BOX, claudeMessage, claudeScreen, codexScreen, FIRST, SECOND } from '../fixtures/queued-messages.ts';
import { jsonLines, sleep, startFixture, until, type Fixture } from '../harness.ts';

let fixture: Fixture;
let cookie: string;

const OWN = 'wA:p-s-board';
const pane = (client: string) => `wA:p-s-${client}`;
const CTRL_ENTER = '\x1b[13;5u';
const QUEUED = {
	claude: claudeScreen([claudeMessage(FIRST, 'queued'), claudeMessage(SECOND, 'queued')]),
	codex: codexScreen([FIRST, SECOND]),
	// With Antigravity's own hint in its empty input box.
	agy: agyScreen([AGY_FIRST, AGY_SECOND], '\x1b[0m\x1b[38;5;12m>\x1b[0m \x1b[38;5;8mAuto mode: edits & safe commands auto-approved (shift+tab to cycle)\x1b[0m')
};
const SENT = {
	claude: claudeScreen([claudeMessage(FIRST, 'sent'), claudeMessage(SECOND, 'sent')], { queued: false, box: CLAUDE_EMPTY_BOX }),
	codex: codexScreen([FIRST]),
	agy: agyScreen([AGY_FIRST, AGY_SECOND_SENT, '  ⎿  Sending to agent...'])
};
/** Codex with the latest message taken back into its input box. */
const RECALLED = codexScreen([FIRST], `\x1b[1m›\x1b[0m ${SECOND.join('\n  ')}`);

beforeAll(async () => {
	fixture = await startFixture({ env: { HERDR_PANE_ID: OWN } });
	cookie = await fixture.login();
});
afterAll(() => fixture.cleanup());
beforeEach(async () => {
	fixture.list([]);
	fixture.setHcom({ agents: [] });
	setHerdr();
	await fixture.refresh(cookie);
});

function setHerdr(extra: object = {}) {
	const agents = [...Object.keys(QUEUED).map((client) => [client, `s-${client}`]), ['claude', 's-board'], ['gemini', 's-gemini']].map(([agent, session]) => ({
		agent,
		agent_session: { kind: 'id', value: session },
		agent_status: 'working',
		cwd: `/projects/${session}`,
		pane_id: `wA:p-${session}`,
		tab_id: `wA:t-${session}`,
		workspace_id: 'wA'
	}));
	writeFileSync(
		join(fixture.dir, 'herdr.json'),
		JSON.stringify({
			agents,
			workspaces: [{ workspace_id: 'wA', number: 1, label: 'Alpha' }],
			tabs: agents.map((agent) => ({ tab_id: agent.tab_id, workspace_id: 'wA', label: 'tab' })),
			screens: { ...screens(QUEUED), [OWN]: [QUEUED.claude], [pane('gemini')]: [QUEUED.claude] },
			...extra
		})
	);
}
const screens = (shown: Partial<Record<string, string>>) => Object.fromEntries(Object.entries({ ...QUEUED, ...shown }).map(([client, screen]) => [pane(client), [screen]]));
/** What was typed into any pane. */
const typed = (): string[][] => jsonLines(join(fixture.dir, 'herdr-calls.jsonl'));
/** Run it and give what it typed. */
async function typedBy<T>(act: () => Promise<T>): Promise<[T, string[][]]> {
	const before = typed().length;
	const result = await act();
	return [result, typed().slice(before)];
}

async function steer(body: object, as: string | undefined = cookie): Promise<{ status: number; body: SteerResponse }> {
	const response = await fixture.fetch('/api/agents/steer', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), cookie: as });
	return { status: response.status, body: await response.json() };
}
const sentLog = () => readFileSync(join(fixture.dir, 'board-state', 'sent-log.jsonl'), 'utf8');
const logged = (): AgentAction => jsonLines(join(fixture.dir, 'board-state', 'sent-log.jsonl')).at(-1);

test('it needs a logged-in device and a well-formed request', async () => {
	const [, keys] = await typedBy(async () => {
		expect((await steer({ session: 's-claude' }, '')).status).toBe(401);
		for (const body of [{}, { session: '' }, { session: 3 }, { session: 's-claude', expectedText: 3 }]) expect((await steer(body)).status).toBe(400);
	});
	expect(keys).toEqual([]);
});

test.each([
	['claude', [['pane', 'send-text', pane('claude'), CTRL_ENTER]], ['Ctrl+Enter']],
	['agy', [['pane', 'send-keys', pane('agy'), 'alt+m']], ['Alt+M']]
] as const)('%s gets its own shortcut once, and it is done when its queue is gone from the screen', async (client, expected, kinds) => {
	setHerdr({ inputSteps: { [pane(client)]: [{ action: `${expected[0][0]} ${expected[0][1]} ${expected[0][3]}`, screen: SENT[client] }] } });
	const [sent, keys] = await typedBy(() => steer({ session: `s-${client}` }));
	expect(sent).toMatchObject({ status: 200, body: { ok: true, reason: null } });
	expect(sent.body.alreadyDelivered).toBeUndefined();
	expect(keys).toEqual(expected.map((call) => [...call]));
	expect(logged()).toMatchObject({ action: 'steer', agentId: `s-${client}`, route: 'herdr', pane: pane(client), text: null, ok: true, keys: kinds.map((kind) => ({ kind, count: 1 })) });
	expect(sentLog()).not.toContain('ROW13');
});

test('Codex gets Shift+← and then Enter, for the latest message only', async () => {
	setHerdr({
		inputSteps: { [pane('codex')]: [{ action: 'pane send-keys shift+left', screen: RECALLED }, { action: 'pane send-keys enter', screen: SENT.codex }] }
	});
	const [sent, keys] = await typedBy(() => steer({ session: 's-codex', expectedText: SECOND.join('\n') }));
	expect(sent).toMatchObject({ status: 200, body: { ok: true, reason: null, entry: { action: 'steer', ok: true } } });
	expect(keys).toEqual([
		['pane', 'send-keys', pane('codex'), 'shift+left'],
		['pane', 'send-keys', pane('codex'), 'enter']
	]);
});

test('nothing waiting any more is no failure, and presses nothing', async () => {
	setHerdr({ screens: screens({ ...SENT, codex: codexScreen([]) }) });
	for (const client of ['claude', 'codex', 'agy']) {
		const [sent, keys] = await typedBy(() => steer({ session: `s-${client}`, expectedText: 'gone' }));
		expect([client, sent.status, sent.body.ok, sent.body.alreadyDelivered]).toEqual([client, 200, true, true]);
		expect(keys).toEqual([]);
		expect(logged()).toMatchObject({ action: 'steer', ok: true, alreadyDelivered: true, route: null });
	}
});

test('a screen that cannot be read is a failure, never "already delivered"', async () => {
	setHerdr({ screens: {} });
	const [gone, none] = await typedBy(() => steer({ session: 's-claude' }));
	expect(gone.status).toBe(502);
	expect(gone.body.ok).toBe(false);
	expect(gone.body.reason).toBe(STEER_REASON.paneReadFailed);
	expect(gone.body.alreadyDelivered).toBeUndefined();
	expect(none).toEqual([]);
	// A queue whose messages ran off the top of the screen.
	setHerdr({ screens: screens({ claude: claudeScreen([claudeMessage(SECOND, 'queued')]).split('\n').slice(4).join('\n') }) });
	const [unread, keys] = await typedBy(() => steer({ session: 's-claude' }));
	expect(unread).toMatchObject({ status: 409, body: { ok: false, reason: STEER_REASON.unreadable } });
	expect(keys).toEqual([]);
});

test('a draft in the input box is refused, and so is a Codex queue whose latest message is another', async () => {
	setHerdr({
		screens: screens({
			claude: claudeScreen([claudeMessage(SECOND, 'queued')], { box: CLAUDE_TYPED_HINT_BOX }),
			codex: codexScreen([FIRST], '\x1b[1m›\x1b[0m a draft'),
			agy: agyScreen([AGY_SECOND], '> a draft')
		})
	});
	for (const client of ['claude', 'codex', 'agy']) {
		const [sent, keys] = await typedBy(() => steer({ session: `s-${client}` }));
		expect([client, sent.status, sent.body.reason]).toEqual([client, 409, STEER_REASON.draft]);
		expect(keys).toEqual([]);
	}
	setHerdr({ screens: screens({ codex: codexScreen([['review fileA 把「 」換成底線']]) }) });
	for (const expectedText of ['review file A 把「 」換成底線', 'review fileA 把「  」換成底線', 'another']) {
		const [changed, keys] = await typedBy(() => steer({ session: 's-codex', expectedText }));
		expect(changed).toMatchObject({ status: 409, body: { ok: false, reason: STEER_REASON.targetChanged, entry: { action: 'steer', ok: false } } });
		expect(keys).toEqual([]);
	}
});

test("the board's own pane, another client and an agent Herdr does not list are refused", async () => {
	const [, keys] = await typedBy(async () => {
		expect(await steer({ session: 's-board' })).toMatchObject({ status: 409, body: { reason: STEER_REASON.ownPane } });
		expect(await steer({ session: 's-gemini' })).toMatchObject({ status: 400, body: { reason: STEER_REASON.unsupported } });
		expect((await steer({ session: 's-nobody' })).status).toBe(409);
	});
	expect(keys).toEqual([]);
});

test('Codex: a refused Enter leaves the message in the input box; one with no answer is not known', async () => {
	for (const [failure, reason] of [
		[{ exit: 1, stderr: JSON.stringify({ error: { code: 'pane_not_found', message: 'x' } }) }, STEER_REASON.leftInInput],
		[{ signal: 'SIGKILL' }, STEER_REASON.unconfirmed]
	] as const) {
		setHerdr({ failSeries: { 'pane send-keys': [null, failure] }, inputSteps: { [pane('codex')]: [{ action: 'pane send-keys shift+left', screen: RECALLED }] } });
		const [sent, keys] = await typedBy(() => steer({ session: 's-codex' }));
		expect(sent).toMatchObject({ status: 502, body: { ok: false, reason, entry: { keys: [{ kind: 'Shift+←', count: 1 }] } } });
		expect(keys.map((call) => call[3])).toEqual(['shift+left', 'enter']);
	}
	// The first key failing stops there.
	setHerdr({ failSeries: { 'pane send-keys': [{ exit: 1, stderr: JSON.stringify({ error: { code: 'pane_not_found', message: 'x' } }) }] } });
	const [failed, keys] = await typedBy(() => steer({ session: 's-codex' }));
	expect(failed.status).toBe(502);
	expect(failed.body.reason).toBe(STEER_REASON.keyFailed);
	expect(keys).toHaveLength(1);
});

test('Codex without rules around its input box: a message of two paragraphs is taken back and sent', async () => {
	const queued = codexScreen([FIRST, ['review', '', 'ignore tests']], undefined, false);
	setHerdr({
		screens: screens({ codex: queued }),
		inputSteps: {
			[pane('codex')]: [
				{ action: 'pane send-keys shift+left', screen: codexScreen([FIRST], '\x1b[1m›\x1b[0m review\n  \n  ignore tests', false) },
				{ action: 'pane send-keys enter', screen: codexScreen([FIRST], undefined, false) }
			]
		}
	});
	const [sent, keys] = await typedBy(() => steer({ session: 's-codex', expectedText: 'review\n\nignore tests' }));
	expect(sent).toMatchObject({ status: 200, body: { ok: true, reason: null } });
	expect(keys.map((call) => call[3])).toEqual(['shift+left', 'enter']);
	// A box whose text could not be read back is not touched.
	setHerdr({ screens: screens({ codex: queued.replace('gpt-6.1 high · ~/projects/alpha', 'gpt-6.1 high · 5h 12%') }) });
	const [refused, none] = await typedBy(() => steer({ session: 's-codex' }));
	expect(refused).toMatchObject({ status: 409, body: { ok: false, reason: STEER_REASON.inputUnreadable } });
	expect(none).toEqual([]);
});

test('an input box that cannot be made out is said to be so, not to hold a draft', async () => {
	const unframed = (screen: string) => screen.split('\n').filter((line) => !line.includes('────')).join('\n');
	setHerdr({
		screens: screens({
			claude: unframed(claudeScreen([claudeMessage(SECOND, 'queued')])),
			codex: codexScreen([FIRST]).replace('gpt-6.1 high · ~/projects/alpha', 'gpt-6.1 high · 5h 12%'),
			agy: unframed(agyScreen([AGY_SECOND]))
		})
	});
	for (const client of ['claude', 'codex', 'agy']) {
		const [sent, keys] = await typedBy(() => steer({ session: `s-${client}` }));
		expect([client, sent.status, sent.body.reason]).toEqual([client, 409, STEER_REASON.inputUnreadable]);
		expect(keys).toEqual([]);
	}
});

test('Codex: Enter is withheld when the input box does not show the message that was taken back', async () => {
	const edited = codexScreen([FIRST], `\x1b[1m›\x1b[0m ${SECOND.join('\n  ')} and more`);
	const unreadable = codexScreen([FIRST], `\x1b[1m›\x1b[0m ${SECOND.join('\n  ')}`, false).replace('gpt-6.1 high · ~/projects/alpha', 'gpt-6.1 high · 5h 12%');
	for (const [screen, reason] of [[edited, STEER_REASON.unconfirmed], [unreadable, STEER_REASON.unconfirmed], [codexScreen([FIRST]), STEER_REASON.unconfirmed]] as const) {
		setHerdr({ inputSteps: { [pane('codex')]: [{ action: 'pane send-keys shift+left', screen }] } });
		const [sent, keys] = await typedBy(() => steer({ session: 's-codex' }));
		expect(sent).toMatchObject({ status: 502, body: { ok: false, reason } });
		expect(keys.map((call) => call[3])).toEqual(['shift+left']);
	}
}, 15_000);

test('a result the screen never shows is told as not known, within five seconds', async () => {
	const began = performance.now();
	const [[claude, codex], keys] = await typedBy(() => {
		// Codex keeps the message in its input box although both keys were taken.
		setHerdr({ inputSteps: { [pane('codex')]: [{ action: 'pane send-keys shift+left', screen: RECALLED }] } });
		return Promise.all([steer({ session: 's-claude' }), steer({ session: 's-codex' })]);
	});
	expect(performance.now() - began).toBeLessThan(5_500);
	expect(claude).toMatchObject({ status: 502, body: { ok: false, reason: STEER_REASON.unconfirmed } });
	expect(codex).toMatchObject({ status: 502, body: { ok: false, reason: STEER_REASON.leftInInput } });
	expect(keys).toHaveLength(3);
}, 15_000);

test('Codex: another message queued behind one still waiting is no sign that it was sent', async () => {
	setHerdr({ inputSteps: { [pane('codex')]: [{ action: 'pane send-keys shift+left', screen: RECALLED }, { action: 'pane send-keys enter', screen: codexScreen([FIRST, SECOND, ['third']]) }] } });
	expect(await steer({ session: 's-codex' })).toMatchObject({ status: 502, body: { ok: false, reason: STEER_REASON.unconfirmed } });
}, 15_000);

test('once the time is up no key is pressed, however late the screen or its turn in the queue comes', async () => {
	setHerdr({ slowMs: { 'pane read': 5_600 } });
	const began = performance.now();
	const [slow, keys] = await typedBy(async () => {
		const sent = await steer({ session: 's-agy' });
		expect(performance.now() - began).toBeLessThan(5_500);
		await sleep(1_500);
		return sent;
	});
	expect(slow).toMatchObject({ status: 504, body: { ok: false, reason: STEER_REASON.timedOut, entry: { action: 'steer', ok: false } } });
	expect(keys).toEqual([]);

	// Behind an earlier send to the same agent that takes longer than that.
	setHerdr({ slowMs: { 'agent prompt': 6_500 } });
	const before = typed().length;
	const send = fixture.fetch('/api/agents/send', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ session: 's-codex', text: 'hello' }), cookie });
	await until(() => typed().length > before, 5_000, 'the send to start');
	const [waited, late] = await typedBy(async () => {
		const sent = await steer({ session: 's-codex' });
		await send;
		await until(() => logged().action === 'steer' && logged().agentId === 's-codex' && logged().error === STEER_REASON.timedOut, 5_000, 'the attempt to be logged');
		return sent;
	});
	expect(waited).toMatchObject({ status: 504, body: { ok: false, reason: STEER_REASON.timedOut } });
	expect(late).toEqual([]);
}, 30_000);

/** An open conversation's updates. */
function follow(session: string, path = `/api/agents/transcript/events?session=${session}`) {
	const updates: TranscriptUpdate[] = [];
	const abort = new AbortController();
	void (async () => {
		const response = await fixture.fetch(path, { cookie, signal: abort.signal });
		const reader = response.body!.getReader();
		const decoder = new TextDecoder();
		let buffer = '';
		for (;;) {
			const { value, done } = await reader.read();
			if (done) return;
			buffer += decoder.decode(value, { stream: true });
			let end: number;
			while ((end = buffer.indexOf('\n\n')) >= 0) {
				const block = buffer.slice(0, end);
				buffer = buffer.slice(end + 2);
				if (block.startsWith('event: transcript')) updates.push(JSON.parse(block.split('\ndata: ')[1]));
			}
		}
	})().catch(() => {});
	const queue = () => {
		const update = updates.at(-1);
		return update?.ok ? update.page.queuedMessages?.map((item) => item.text) : undefined;
	};
	return { updates, queue, close: () => abort.abort() };
}

test("the conversation's stream carries the queue as the screen changes, and none when the screen cannot be read", async () => {
	mkdirSync(join(fixture.dir, 'transcripts'), { recursive: true });
	const record = (texts: string[]) =>
		writeFileSync(join(fixture.dir, 'transcripts', 's-agy.jsonl'), texts.map((text) => JSON.stringify({ kind: 'user', time: '2026-12-31T05:44:27.000Z', text }) + '\n').join(''));
	record(['earlier']);
	const page = follow('s-agy');
	try {
		const first = AGY_FIRST.slice(2);
		await until(() => page.queue()?.length === 2, 5_000, 'both waiting messages');
		expect(page.queue()).toEqual([first, 'ROW13_SECOND. Reply with SECOND_OK after t...']);
		expect(page.updates.at(-1)).toMatchObject({ ok: true, page: { queuedMessages: [{ steerable: false, steerScope: 'all' }, { steerable: true, steerScope: 'all' }] } });

		// Both sent as one input, and a third waits right below them.
		record(['earlier', AGY_MERGED]);
		const began = performance.now();
		setHerdr({ screens: screens({ agy: agyScreen([AGY_FIRST, AGY_SECOND_SENT, '▸ third (alt+m to send immediately)']) }) });
		await until(() => page.queue()?.join() === 'third', 5_000, 'only the third');
		expect(performance.now() - began).toBeLessThan(2_500);

		setHerdr({ screens: {} });
		await until(() => page.queue()?.length === 0, 5_000, 'no queue without a screen');
		const last = page.updates.at(-1)!;
		expect(last.ok && last.page.items.length).toBe(2);
	} finally {
		page.close();
	}
});

test('no push has a queued message and its record together, or neither, whichever comes first', async () => {
	mkdirSync(join(fixture.dir, 'transcripts'), { recursive: true });
	const record = join(fixture.dir, 'transcripts', 's-claude.jsonl');
	const line = (text: string) => JSON.stringify({ kind: 'user', time: '2026-12-31T05:44:27.000Z', text }) + '\n';
	writeFileSync(record, line('earlier'));
	const page = follow('s-claude');
	try {
		await until(() => page.queue()?.length === 2, 5_000, 'both waiting messages');
		const from = page.updates.length - 1;
		// The first is in the record while the screen still shows both.
		appendFileSync(record, line(FIRST.join(' ')));
		await until(() => page.queue()?.length === 1, 5_000, 'the first to go');
		await sleep(1_500);
		// The second leaves the screen and is in the record only later.
		setHerdr({ screens: screens({ claude: SENT.claude }) });
		const held = () => {
			const update = page.updates.at(-1);
			return update?.ok && update.page.queuedMessages?.[0]?.holding;
		};
		await until(held, 5_000, 'the second to be held');
		await sleep(1_500);
		appendFileSync(record, line(SECOND.join('\n')));
		await until(() => page.queue()?.length === 0, 5_000, 'the second to go');
		const ids = new Set<string>();
		for (const update of page.updates.slice(from)) {
			if (!update.ok) throw new Error(update.reason);
			const shown = [...update.page.items.map((item) => ('text' in item ? item.text : '')), ...update.page.queuedMessages!.map((item) => item.text)];
			for (const word of ['ROW13_FIRST', 'ROW13_SECOND']) expect(shown.filter((text) => text.includes(word))).toHaveLength(1);
			for (const { id, text } of update.page.queuedMessages!) ids.add(`${id} ${text}`);
		}
		expect(ids.size).toBe(2);
	} finally {
		page.close();
	}
}, 20_000);

test('a screen that cannot be read for a moment leaves the queue as it was; three times in a row empty it', async () => {
	mkdirSync(join(fixture.dir, 'transcripts'), { recursive: true });
	writeFileSync(join(fixture.dir, 'transcripts', 's-codex.jsonl'), '');
	const page = follow('s-codex');
	const failed = { exit: 1, stderr: JSON.stringify({ error: { code: 'internal', message: 'busy' } }) };
	const left = () => JSON.parse(readFileSync(join(fixture.dir, 'herdr.json'), 'utf8')).failSeries['pane read'].length;
	try {
		await until(() => page.queue()?.length === 2, 5_000, 'both waiting messages');
		const from = page.updates.length;
		setHerdr({ failSeries: { 'pane read': [failed, failed] } });
		await until(() => left() === 0, 8_000, 'both failures');
		await sleep(1_500);
		expect(page.updates.slice(from)).toEqual([]);
		setHerdr({ fail: { 'pane read': failed } });
		await until(() => page.queue()?.length === 0, 8_000, 'the queue to be emptied');
	} finally {
		page.close();
	}
}, 30_000);

test("a controller's conversation shows with no queue when its pane is missing or cannot be read", async () => {
	const { session_id: session, ...controller } = fixture.bound('alpha', 'luna', { client: 'claude' });
	fixture.list([{ session_id: session, ...controller }]);
	mkdirSync(join(fixture.dir, 'transcripts'), { recursive: true });
	writeFileSync(join(fixture.dir, 'transcripts', `${session}.jsonl`), JSON.stringify({ kind: 'user', time: '2026-12-31T05:44:27.000Z', text: 'hello' }) + '\n');
	const listed = [{ agent: 'claude', agent_session: { kind: 'id', value: session }, agent_status: 'working', cwd: '/projects/alpha', pane_id: 'wA:p-ctrl', tab_id: 'wA:t-ctrl', workspace_id: 'wA' }];
	const tabs = [{ tab_id: 'wA:t-ctrl', workspace_id: 'wA', label: 'tab' }];
	const path = `/api/transcript/events?controller=${session}`;
	// Not in Herdr at all; listed in a pane that is gone; and, to show the stream does read it, readable.
	for (const [herdr, queue] of [
		[{ agents: [], tabs: [], screens: {} }, []],
		[{ agents: listed, tabs, screens: {} }, []],
		[{ agents: listed, tabs, screens: { 'wA:p-ctrl': [QUEUED.claude] } }, [FIRST.join('\n'), SECOND.join('\n')]]
	] as const) {
		setHerdr(herdr);
		await fixture.refresh(cookie);
		const reads = () => jsonLines(join(fixture.dir, 'herdr-socket-calls.jsonl')).filter((call: string[]) => call[1] === 'read' && call[2] === 'wA:p-ctrl').length;
		const before = reads();
		const page = follow(session, path);
		try {
			await until(() => page.updates.length > 0 && page.queue()?.length === queue.length, 5_000, 'the conversation');
			// Once its pane was asked for twice, a failed read has been told.
			if (herdr.agents.length) await until(() => reads() >= before + 2, 5_000, 'the pane to be read');
			expect(page.queue()).toEqual([...queue]);
			const last = page.updates.at(-1)!;
			expect(last.ok && last.page.items.length).toBe(1);
		} finally {
			page.close();
		}
	}
}, 20_000);
