// Stands in for the `codex app-server` of one call with the voice assistant, in the message shapes
// of the real Codex 0.180 calls of 2026-12-27. It keeps to the real one's order: no realtime
// session without `experimentalApi`, a thread and an offer, and a hand-off during a running turn
// is added to that turn. `<dir>` is the test's own folder, which must be under the temp root:
// - voice.json, read at every use: `turns`, by a part of the text a backend turn is given (a
//   hand-off's words or a sentence the board hands on), what the turn does: `tools` it calls in
//   order (`{ name, args }`), `delayMs` before its `reply`, `fail` (Codex's error), `hang`; one not named replies
//   `skip`. `silentSays`: how many `appendSpeech` the voice leaves unsaid first. `refuse`: the
//   message realtime start fails with; `noAnswer`: no answer to the offer; `mcpServers`;
//   `refuseItems`: nothing can be put into the conversation; `startDelayMs`: how long after its turn began a `turn/start` is answered.
// - voice-steps.jsonl, followed from its start on as the test appends to it: `{ said, text }` a side's finished
//   sentence (in two parts), `{ part, text }` only a part, `{ handoff, words }` the voice hands
//   on (`noTurn`: Codex starts no turn for it), `{ emit }` any message, `{ exit }`.
// - voice-log.jsonl: what it was sent, in order, its start (`pid`), each turn's `text` as it starts and each tool's `result`.
import { appendFileSync, existsSync, readFileSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

const dir = realpathSync(process.argv[2]);
if (!dir.startsWith(realpathSync(tmpdir()) + '/')) throw new Error(`fake-voice-codex: ${dir} is not a test's folder`);
const plan = () => (existsSync(join(dir, 'voice.json')) ? JSON.parse(readFileSync(join(dir, 'voice.json'), 'utf8')) : {});
/** @param {object} entry */
const note = (entry) => appendFileSync(join(dir, 'voice-log.jsonl'), JSON.stringify(entry) + '\n');
/** @param {object} message */
const write = (message) => process.stdout.write(JSON.stringify(message) + '\n');
/** @param {string} method @param {object} params */
const tell = (method, params) => write({ method, params: { threadId: 'thread-1', ...params } });

let initialized = false;
let experimental = false;
let thread = false;
let live = false;
let turns = 0;
let calls = 1000;
let silenced = 0;
/** @type {string | null} */
let running = null;
/** @type {any[]} */
let tools = [];
/** @type {Map<number, (result: object) => void>} */
const answers = new Map();
note({ pid: process.pid });

/** @param {string} id @param {string} text */
async function turn(id, text) {
	running = id;
	note({ turn: id, text });
	tell('turn/started', { turn: { id, clientTurnId: null, items: [], status: 'inProgress', error: null } });
	const does = Object.entries(plan().turns ?? {}).find(([part]) => text.includes(part))?.[1] ?? {};
	for (const { name, args = {} } of does.tools ?? []) {
		const result = await new Promise((resolve) => {
			const call = ++calls;
			answers.set(call, resolve);
			// `named` is required: a plan that leaves it out names its target.
			const given = tools.find((/** @type {any} */ tool) => tool.name === name)?.inputSchema.properties.named ? { named: true, ...args } : args;
			write({ id: call, method: 'item/tool/call', params: { threadId: 'thread-1', turnId: id, callId: `call_${call}`, namespace: null, tool: name, arguments: given } });
		});
		note({ tool: name, turn: id, result });
	}
	if (does.hang) return;
	if (does.delayMs) await new Promise((resolve) => setTimeout(resolve, does.delayMs));
	running = null;
	if (does.fail) return tell('turn/completed', { turn: { id, items: [], status: 'failed', error: does.fail } });
	const item = { type: 'agentMessage', id: `msg_${id}`, text: does.reply ?? 'skip', phase: 'final_answer' };
	tell('item/completed', { turnId: id, item });
	tell('turn/completed', { turn: { id, items: [item], status: 'completed', error: null } });
}
/** @param {string} role @param {string} text */
function said(role, text) {
	const half = Math.ceil(text.length / 2);
	tell('thread/realtime/transcript/delta', { role, delta: ` ${text.slice(0, half)}` });
	tell('thread/realtime/transcript/delta', { role, delta: text.slice(half) });
	tell('thread/realtime/transcript/done', { role, text: ` ${text} ` });
}

/** @param {any} step */
function act(step) {
	if (step.exit) process.exit(1);
	if (step.said) said(step.said, step.text);
	if (step.part) tell('thread/realtime/transcript/delta', { role: step.part, delta: step.text });
	if (step.emit) tell(step.emit.method, step.emit.params);
	if (step.handoff) {
		tell('thread/realtime/itemAdded', {
			item: { type: 'handoff_request', handoff_id: step.handoff, item_id: step.handoff, input_transcript: step.words.join(' '), active_transcript: step.words.map((/** @type {string} */ text) => ({ role: 'user', text: ` ${text} ` })) }
		});
		if (!running && !step.noTurn) void turn(`turn-${++turns}`, step.words.join(' '));
	}
}
const steps = () => (existsSync(join(dir, 'voice-steps.jsonl')) ? readFileSync(join(dir, 'voice-steps.jsonl'), 'utf8').split('\n').slice(0, -1) : []);
// Those already there were for the call before.
let done = steps().length;
setInterval(() => {
	if (!live) return;
	const lines = steps();
	for (; done < lines.length; done++) act(JSON.parse(lines[done]));
}, 20);

createInterface({ input: process.stdin })
	.on('close', () => process.exit(0))
	.on('line', (line) => {
		const message = JSON.parse(line);
		if (message.method === undefined) {
			answers.get(message.id)?.(message.result ?? message.error);
			return;
		}
		const { id, method, params } = message;
		note({ method, params });
		/** @param {object} result */
		const ok = (result) => write({ id, result });
		/** @param {string} text */
		const no = (text) => write({ id, error: { code: -32600, message: text } });
		if (method === 'initialize') {
			if (initialized) return no('Already initialized');
			initialized = true;
			experimental = params.capabilities?.experimentalApi === true;
			ok({ userAgent: 'fake' });
		} else if (method === 'initialized') return;
		else if (!initialized) no('Not initialized');
		else if (method === 'config/read') ok({ config: { mcp_servers: plan().mcpServers ?? {} } });
		else if (method === 'thread/start') {
			if (!experimental) return no('thread/start.dynamicTools requires experimentalApi capability');
			if (params.isolatedDynamicTools) return no('explicit isolation requires a fresh ephemeral thread without environments, capability roots or inherited settings');
			thread = true;
			tools = params.dynamicTools ?? [];
			ok({ thread: { id: 'thread-1' }, model: params.model, modelProvider: params.modelProvider });
		} else if (!thread || params.threadId !== 'thread-1') no(`thread not found: ${params.threadId}`);
		else if (method === 'thread/realtime/start') {
			if (!experimental || !params.outputModality || !params.transport?.sdp) return no('invalid realtime start');
			ok({});
			const { refuse, noAnswer, sdp } = plan();
			if (refuse) return tell('thread/realtime/error', { message: refuse });
			live = true;
			tell('thread/realtime/started', { realtimeSessionId: 'rt-1', version: 'v3' });
			if (!noAnswer) tell('thread/realtime/sdp', { sdp: sdp ?? 'v=0\r\nfake-answer' });
		} else if (method === 'thread/inject_items') {
			if (plan().refuseItems) return no('failed to inject response items');
			if (!Array.isArray(params.items) || !params.items.length) return no('items must not be empty');
			ok({});
		} else if (method === 'thread/compact/start') {
			// As with a token budget: emptied in a turn of its own.
			if (running) return no('a turn is running');
			ok({});
			const own = `turn-${++turns}`;
			tell('turn/started', { turn: { id: own, clientTurnId: null, items: [], status: 'inProgress', error: null } });
			tell('item/completed', { turnId: own, item: { type: 'contextCompaction', id: `item_${own}` } });
			tell('turn/completed', { turn: { id: own, items: [], status: 'completed', error: null } });
		} else if (method === 'thread/realtime/appendSpeech') {
			if (!live) return no('conversation is not running');
			ok({});
			if (silenced++ < (plan().silentSays ?? 0)) return;
			setTimeout(() => said('assistant', params.text.replace(/^\[要念出來\] /, '')), 50);
		} else if (method === 'thread/realtime/appendText') {
			if (!live) return no('conversation is not running');
			if (!['user', 'developer', 'assistant'].includes(params.role) || !params.text) return no('invalid text');
			ok({});
		} else if (method === 'thread/realtime/stop') {
			if (!live) return no('conversation is not running');
			live = false;
			ok({});
			tell('thread/realtime/closed', { reason: 'requested' });
		} else if (method === 'turn/start') {
			const turnId = running ?? `turn-${++turns}`;
			// The real one tells of the turn before or after its answer.
			setTimeout(() => ok({ turn: { id: turnId, items: [], status: 'inProgress', error: null } }), plan().startDelayMs ?? 0);
			if (!running) void turn(turnId, params.input[0].text);
		} else if (method === 'turn/interrupt') {
			if (!running) return no('no active turn to interrupt');
			if (running !== params.turnId) return no(`expected active turn id ${params.turnId} but found ${running}`);
			ok({});
			running = null;
			tell('turn/completed', { turn: { id: params.turnId, items: [], status: 'interrupted', error: null } });
		} else no(`unknown method ${method}`);
	});
