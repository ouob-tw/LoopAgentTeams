// A call with the voice assistant (#1120) through the built board, with a fake Codex: what it hears
// and reads, and what the board does when the voice leaves something out or the backend fails.
import { afterEach, expect, test } from 'bun:test';
import { sleep, until, type Fixture } from '../harness.ts';
import { allGone, begin, hangUp, OFFER, page, sent, step, texts, voiceLog, voiceBoard } from '../voice-call-fixture.ts';

const fixtures: Fixture[] = [];
afterEach(async () => {
	await Promise.all(fixtures.splice(0).map((fixture) => fixture.cleanup()));
});
const board = (env?: Record<string, string>, plan?: object) => voiceBoard(fixtures, env, plan);

test('a call begins, hears, reads the board as it is, answers in Traditional Chinese, and ends with nothing left running', async () => {
	const { fixture, cookie, heard } = await board({}, { mcpServers: { mail: {}, web: {} }, turns: { 有几题: { tools: [{ name: 'board_status' }], reply: '有三題在等你。', delayMs: 400 } } });
	const started = await begin(fixture, cookie);
	expect(started.sdp).toBe('v=0\r\nfake-answer');
	await until(() => heard.latest()?.phase === 'listening', 3_000, 'listening');

	// The voice hands it on, then says the result by itself.
	step(fixture, { handoff: 'item_1', words: ['看板现在有几题在等我?'] }, { said: 'user', text: '看板现在有几题在等我?' });
	await until(() => voiceLog(fixture).some((entry) => entry.tool), 5_000, 'the board read');
	step(fixture, { said: 'assistant', text: '现在有三题在等你。' });
	await until(() => texts(heard.latest()).join().endsWith('在等你。'), 3_000, 'both lines');
	expect(texts(heard.latest())).toEqual(['user:看板現在有幾題在等我?', 'assistant:現在有三題在等你。']);
	expect(heard.views.some((view) => view.phase === 'checking')).toBe(true);

	const read = voiceLog(fixture).find((entry) => entry.tool === 'board_status').result;
	expect(read.success).toBe(true);
	const { data } = JSON.parse(read.contentItems[0].text);
	// The one already answered is not waiting.
	expect(data.waiting_question_count).toBe(3);
	expect(data.waiting_questions.map((entry: any) => [entry.controller, entry.n, entry.title])).toEqual([['bure', 1, '要不要合併到測試版？'], ['bure', 2, '海報用哪一張？'], ['kilo', 1, '匯出檔用哪種格式？']]);
	expect(data.waiting_questions[0].options).toEqual(['A 合併（建議）', 'B 先不要']);

	// Nothing but the board's tools is asked for, on the subscription, with every MCP server off.
	const [thread] = sent(fixture, 'thread/start');
	expect(thread).toMatchObject({ ephemeral: true, environments: [], sandbox: 'read-only', approvalPolicy: 'never', modelProvider: 'openai', model: 'gpt-6.1-sol', config: { 'mcp_servers.mail.enabled': false, 'mcp_servers.web.enabled': false } });
	expect(thread.dynamicTools.map((tool: any) => tool.name)).toEqual(['board_status', 'read_progress', 'board_read', 'answer_question', 'send_message', 'launch', 'wake', 'interrupt', 'close', 'board_operate']);
	expect(sent(fixture, 'thread/realtime/start')[0]).toMatchObject({ version: 'v3', outputModality: 'audio', clientManagedHandoffs: false, includeStartupContext: false, transport: { type: 'webrtc', sdp: OFFER } });
	expect(sent(fixture, 'thread/realtime/start')[0].prompt).toContain('bure（專案 poster）');
	// Handed on by the voice and said by it: the board did neither again.
	await sleep(1_500);
	expect(sent(fixture, 'turn/start')).toEqual([]);
	expect(sent(fixture, 'thread/realtime/appendSpeech')).toEqual([]);

	expect((await hangUp(fixture, cookie, started)).status).toBe(200);
	await allGone(fixture);
	await until(() => heard.latest()?.phase === 'off', 2_000, 'the end');
	expect(heard.latest()).toMatchObject({ end: { kind: 'over', reason: null }, phase: 'off' });
	// The conversation stays until the next call.
	expect(texts(heard.latest())).toHaveLength(2);
	// Nothing that was said is in the log.
	expect(fixture.serverOutput()).toContain('voice_call_ended');
	expect(fixture.serverOutput()).not.toMatch(/在等你|在等我/);
	await begin(fixture, cookie);
	await until(() => heard.latest()?.phase === 'listening', 3_000, 'the next call');
	expect(texts(heard.latest())).toEqual([]);
});

test('what a controller is doing is read from its own conversation and reports; a name nobody has is a failed read that stays', async () => {
	const { fixture, cookie, heard } = await board({}, {
		turns: { 進度: { tools: [{ name: 'read_progress', args: { target: 'Kilo' } }], reply: '匯出功能做完了。' }, 小明: { tools: [{ name: 'read_progress', args: { target: '小明' } }], reply: '找不到小明。' } }
	});
	await begin(fixture, cookie);
	step(fixture, { said: 'user', text: 'kilo 的進度' });
	await until(() => voiceLog(fixture).some((entry) => entry.tool), 5_000, 'the read');
	const { data } = JSON.parse(voiceLog(fixture).find((entry) => entry.tool).result.contentItems[0].text);
	expect(data).toMatchObject({ name: 'kilo', conversation: [{ from: 'agent', text: '匯出功能的測試跑完了，共 42 項通過。' }] });
	expect(data.reports[0]).toMatchObject({ tag: 'DONE', summary: '匯出功能已完成' });

	step(fixture, { said: 'user', text: '小明在做什麼' });
	await until(() => heard.latest()?.lines.some((line) => line.kind === 'read-failed'), 8_000, 'the failed read');
	expect(heard.latest()!.lines.find((line) => line.kind === 'read-failed')!.reason).toContain('看板上沒有這個主控或 Agent');
	await until(() => texts(heard.latest()).includes('assistant:找不到小明。'), 5_000, 'the failure said');
	expect(heard.latest()!.lines.some((line) => line.kind === 'read')).toBe(false);
});

test('a sentence the voice did not hand on: the board does, and its answer is said, again when the voice stays silent; skip is not', async () => {
	const { fixture, cookie, heard } = await board({}, { silentSays: 1, turns: { 有幾題: { tools: [{ name: 'board_status' }], reply: '有三題在等你。' }, 哪一個: { reply: '你是說 bure 還是 kilo？' } } });
	const started = await begin(fixture, cookie);
	step(fixture, { said: 'user', text: '你好' });
	await until(() => sent(fixture, 'turn/start').length === 1, 3_000, 'the small talk handed on');
	await sleep(600);
	expect(sent(fixture, 'thread/realtime/appendSpeech')).toEqual([]);

	step(fixture, { said: 'user', text: '有幾題在等我' });
	await until(() => texts(heard.latest()).includes('assistant:有三題在等你。'), 12_000, 'the answer said');
	expect(sent(fixture, 'thread/realtime/appendSpeech').map((entry) => entry.text)).toEqual(['[要念出來] 有三題在等你。', '[要念出來] 有三題在等你。']);
	// A question back, without any tool, is said too.
	step(fixture, { said: 'user', text: '哪一個主控' });
	await until(() => texts(heard.latest()).includes('assistant:你是說 bure 還是 kilo？'), 5_000, 'the question said');
	expect(sent(fixture, 'turn/start')).toHaveLength(3);
	await hangUp(fixture, cookie, started);
}, 40_000);

test('nothing is said over the user or the voice itself', async () => {
	const { fixture, cookie } = await board({}, { turns: { 有幾題: { reply: '有三題在等你。' } } });
	await begin(fixture, cookie);
	step(fixture, { said: 'user', text: '有幾題在等我' }, { part: 'assistant', text: '好，' });
	const going = setInterval(() => step(fixture, { part: 'assistant', text: '我看看' }), 300);
	await until(() => sent(fixture, 'turn/start').length === 1, 3_000, 'the hand-on');
	await sleep(1_500);
	expect(sent(fixture, 'thread/realtime/appendSpeech')).toEqual([]);
	clearInterval(going);
	step(fixture, { emit: { method: 'thread/realtime/transcript/done', params: { role: 'assistant', text: '好，我看看' } } });
	await until(() => sent(fixture, 'thread/realtime/appendSpeech').length === 1, 3_000, 'said once quiet');
});

test('a hand-off by its IDs alone is known for its sentence; one that comes after the board handed the sentence on leads to no third turn', async () => {
	const { fixture, cookie } = await board();
	const started = await begin(fixture, cookie);
	// Other words than the transcript, earlier than it.
	await page(fixture, cookie, started, { links: [{ item: 'item_1', turn: 'turn_a' }] });
	step(fixture, { handoff: 'item_1', words: ['查待辦'] }, { said: 'user', text: '有幾題在等我' });
	await page(fixture, cookie, started, { links: [{ turn: 'turn_a', text: '有幾題在等我' }] });
	await sleep(2_000);
	expect(sent(fixture, 'turn/start')).toEqual([]);
	step(fixture, { said: 'user', text: '海報做完了沒' });
	await until(() => sent(fixture, 'turn/start').length === 1, 3_000, 'the hand-on');
	step(fixture, { handoff: 'item_2', words: ['海報做完了沒'] });
	await sleep(2_000);
	expect(sent(fixture, 'turn/start')).toHaveLength(1);
});

test('the backend failing, out of quota or silent is told and said, and the call goes on', async () => {
	const { fixture, cookie, heard } = await board(
		{ LAT_BOARD_VOICE_CALL_TURN_SECONDS: '1' },
		{
			turns: {
				第一: { fail: { message: "The 'x' model is not supported when using Codex with a ChatGPT account.", codexErrorInfo: 'modelNotFound', additionalDetails: null } },
				第二: { fail: { message: 'Quota exceeded for 第二句', codexErrorInfo: 'usageLimitExceeded', additionalDetails: null } },
				第三: { hang: true }
			}
		}
	);
	await begin(fixture, cookie);
	for (const [text, reason] of [['第一句', '助理後端出錯，無法查看看板'], ['第二句', 'Codex 額度已用完'], ['第三句', '助理後端沒有回應，請再說一次。']]) {
		step(fixture, { said: 'user', text });
		await until(() => texts(heard.latest()).includes(`note:${reason}`), 6_000, reason);
		await until(() => texts(heard.latest()).includes(`assistant:${reason}`), 6_000, `${reason} said`);
		await until(() => heard.latest()?.phase === 'listening', 3_000, 'listening again');
	}
	expect(sent(fixture, 'turn/interrupt')).toHaveLength(1);
	// Codex's own sentence, which may repeat what was said, is not logged; its code is.
	expect(fixture.serverOutput()).toContain('usageLimitExceeded');
	expect(fixture.serverOutput()).not.toMatch(/Quota exceeded|第二句/);
}, 40_000);

test('a hand-off Codex starts no turn for is told as unanswered; one added to a turn being asked for is not', async () => {
	const { fixture, cookie, heard } = await board({ LAT_BOARD_VOICE_CALL_TURN_SECONDS: '1' }, { startDelayMs: 400, turns: { 海報: { delayMs: 500, reply: '海報做完了。' } } });
	await begin(fixture, cookie);
	step(fixture, { said: 'user', text: '海報做完了沒' });
	await until(() => sent(fixture, 'turn/start').length === 1, 3_000, 'the hand-on');
	step(fixture, { handoff: 'item_1', words: ['海報做完了沒'] });
	await until(() => texts(heard.latest()).includes('assistant:海報做完了。'), 6_000, 'the answer');
	await sleep(1_500);
	expect(texts(heard.latest()).some((line) => line.startsWith('note:'))).toBe(false);
	step(fixture, { handoff: 'item_2', words: ['有幾題'], noTurn: true });
	await until(() => heard.latest()?.phase === 'checking', 1_000, 'checking');
	await until(() => texts(heard.latest()).includes('note:助理後端沒有回應，請再說一次。'), 4_000, 'the missing turn');
}, 30_000);

test('an answer the user speaks over is said again after', async () => {
	const { fixture, cookie, heard } = await board({}, { silentSays: 1, turns: { 有幾題: { reply: '有三題在等你。' } } });
	await begin(fixture, cookie);
	step(fixture, { said: 'user', text: '有幾題在等我' });
	await until(() => sent(fixture, 'thread/realtime/appendSpeech').length === 1, 4_000, 'the answer given');
	// Dropped by the voice, which answers what the user says over it.
	step(fixture, { handoff: 'item_2', words: ['順便看海報'] }, { said: 'user', text: '順便看海報' }, { said: 'assistant', text: '我看看' });
	await until(() => texts(heard.latest()).includes('assistant:有三題在等你。'), 6_000, 'the answer after all');
});

test('a board that does not answer in time is a failed read', async () => {
	const { fixture, cookie, heard } = await board({ LAT_BOARD_VOICE_CALL_TOOL_SECONDS: '0.5' }, { turns: { 進度: { tools: [{ name: 'read_progress', args: { target: 'kilo' } }], reply: '讀取失敗。' } } });
	await begin(fixture, cookie);
	fixture.setHelper({ output: { controllers: fixture.listed() }, transcriptChildMs: 5_000 });
	step(fixture, { said: 'user', text: 'kilo 的進度' });
	await until(() => heard.latest()?.lines.some((line) => line.reason === '看板太久沒有回應'), 6_000, 'the late read');
	expect(heard.views.some((view) => view.phase === 'checking' && view.lines.some((line) => line.kind === 'read' && line.text === '查看對話紀錄'))).toBe(true);
});

// The user goes on talking before the backend has told how an action went (#1121): what the voice
// says next answers that, and the result is still owed.
for (const [title, turnMs, hello, hi] of [['before the turn is over', 440, 160, 660], ['after it is over', 0, 160, 660], ['twice', 440, 160, 660]] as const) {
	test(`a result is said although the user speaks ${title}`, async () => {
		const failed = '沒有送出，找不到這個人。';
		const { fixture, cookie, heard } = await board({}, { turns: { 傳話: { tools: [{ name: 'board_operate', args: { operation: 'POST /api/automation/[id]/run', path: { id: 'none' } } }], delayMs: turnMs, reply: failed } } });
		await begin(fixture, cookie);
		step(fixture, { said: 'user', text: '傳話給小明' }, { handoff: 'item_1', words: ['傳話給小明'] });
		await until(() => heard.latest()?.lines.some((line) => line.kind === 'action' && line.state === 'failed'), 8_000, 'the failed line');
		await sleep(hello);
		step(fixture, { said: 'user', text: '你好' });
		await sleep(hi - hello);
		step(fixture, { said: 'assistant', text: '嗨' });
		if (title === 'twice') {
			await sleep(300);
			step(fixture, { said: 'user', text: '今天好嗎' });
			await sleep(300);
			step(fixture, { said: 'assistant', text: '很好' });
		}
		await until(() => texts(heard.latest()).includes(`assistant:${failed}`), 10_000, 'the result said');
		await sleep(1_500);
		expect(sent(fixture, 'thread/realtime/appendSpeech').filter((entry) => entry.text.includes(failed))).toHaveLength(1);
	}, 30_000);
}

test('a result the voice tells by itself is not said again; one the backend leaves out or breaks off after is', async () => {
	const act = { name: 'board_operate', args: { operation: 'POST /api/automation/[id]/run', path: { id: 'none' } } };
	const { fixture, cookie, heard } = await board({}, { turns: { 第一: { tools: [act], delayMs: 300, reply: '沒有送出。' }, 第二: { tools: [act] }, 第三: { tools: [act], fail: { message: 'x', codexErrorInfo: 'other', additionalDetails: null } } } });
	await begin(fixture, cookie);
	const said = () => sent(fixture, 'thread/realtime/appendSpeech').map((entry) => entry.text as string);
	const failed = (count: number) => until(() => heard.latest()?.lines.filter((line) => line.kind === 'action').length === count, 8_000, `${count} lines`);
	step(fixture, { said: 'user', text: '第一件' }, { handoff: 'item_1', words: ['第一件'] });
	await failed(1);
	await sleep(500);
	step(fixture, { said: 'assistant', text: '沒有送出喔' });
	await sleep(4_000);
	expect(said()).toEqual([]);
	for (const [n, text] of [[2, '第二件'], [3, '第三件']] as const) {
		step(fixture, { said: 'user', text }, { handoff: `item_${n}`, words: [text] });
		// Heard, not only asked for: spoken over, it would be said again.
		await until(() => texts(heard.latest()).filter((line) => line.startsWith('assistant:') && line.includes('沒做成')).length === n - 1, 12_000, `the result of ${text}`);
		await sleep(300);
	}
	expect(said().slice(0, 2).map((entry) => entry.includes('沒做成'))).toEqual([true, true]);
}, 45_000);

test('a turn given up after it did something tells that, and does not ask for it again; what the voice has said is not repeated', async () => {
	const act = { name: 'board_operate', args: { operation: 'POST /api/automation/[id]/run', path: { id: 'none' } } };
	const { fixture, cookie, heard } = await board({ LAT_BOARD_VOICE_CALL_TURN_SECONDS: '1' }, { turns: { 第一: { tools: [act], hang: true }, 第二: { hang: true }, 第三: { tools: [act], delayMs: 700 } } });
	await begin(fixture, cookie);
	const said = () => sent(fixture, 'thread/realtime/appendSpeech').map((entry) => entry.text as string);
	step(fixture, { said: 'user', text: '第一件' });
	await until(() => said().length === 2, 12_000, 'the result and why it broke off');
	expect(said()[0]).toContain('沒做成');
	expect(said()[1]).toContain('後來沒有回應');
	expect(said().join()).not.toContain('請再說一次');
	const spoken = async (text: string) => {
		await until(() => texts(heard.latest()).some((line) => line.startsWith('assistant:') && line.includes(text)), 5_000, text);
		await sleep(300);
	};
	await spoken('後來沒有回應');
	step(fixture, { said: 'user', text: '第二件' });
	await until(() => said().length === 3, 12_000, 'nothing done');
	expect(said()[2]).toContain('請再說一次');
	await spoken('請再說一次');
	step(fixture, { said: 'user', text: '第三件' });
	await until(() => heard.latest()?.lines.filter((line) => line.kind === 'action').length === 2, 8_000, 'its line');
	step(fixture, { said: 'assistant', text: said()[0].replace('[要念出來] ', '') });
	await sleep(4_000);
	expect(said()).toHaveLength(3);
}, 60_000);
