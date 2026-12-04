// One key press or piece of text over Herdr's socket (#792): what counts as typed, as refused and
// as perhaps typed, against a socket of the test's own. No command is run: the one set cannot be.
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
import type { BoardConfig } from '../../src/lib/server/config.ts';
import { sendPaneInput } from '../../src/lib/server/herdr.ts';

let dir: string;
let server: Server | undefined;
let asked: { id: string; method: string; params: unknown }[];
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), 'lat-board-pane-input-'));
	asked = [];
});
afterEach(async () => {
	await new Promise<void>((done) => (server ? server.close(() => done()) : done()));
	server = undefined;
	rmSync(dir, { recursive: true, force: true });
});
const config = () => ({ herdrSocket: join(dir, 'herdr.sock'), herdrCommand: ['/nonexistent/herdr'], herdrTimeoutMs: 300 }) as unknown as BoardConfig;
/** Answers each request as `answer` does. */
async function listen(answer: (socket: Socket, id: string) => void) {
	server = createServer((socket) => {
		let buffer = '';
		socket.on('error', () => {});
		socket.setEncoding('utf8').on('data', (chunk) => {
			buffer += chunk;
			if (!buffer.includes('\n')) return;
			const request = JSON.parse(buffer.slice(0, buffer.indexOf('\n')));
			asked.push(request);
			answer(socket, request.id);
		});
	});
	await new Promise<void>((done) => server!.listen(join(dir, 'herdr.sock'), done));
}
const line = (body: object) => JSON.stringify(body) + '\n';
const ok = (socket: Socket, id: string) => socket.end(line({ id, result: { type: 'ok' } }));
const SECRET = 'S3cret-typed';

test('text and keys go as they are, each request with an id of its own, and never in a command', async () => {
	await listen(ok);
	for (const text of ['中文', '-x', '--help', 'a\nb', '\x1b[H', '🙂']) expect(await sendPaneInput(config(), 'w:p', { text })).toEqual({ ok: true });
	expect(await sendPaneInput(config(), 'w:p', { key: 'shift+tab' })).toEqual({ ok: true });
	expect(asked.map(({ method, params }) => [method, params])).toEqual([
		...['中文', '-x', '--help', 'a\nb', '\x1b[H', '🙂'].map((text) => ['pane.send_text', { pane_id: 'w:p', text }]),
		['pane.send_keys', { pane_id: 'w:p', keys: ['shift+tab'] }]
	]);
	expect(new Set(asked.map(({ id }) => id)).size).toBe(7);
});

test('as with the command: NUL is refused unsent, and half a surrogate pair goes as U+FFFD', async () => {
	await listen(ok);
	expect(await sendPaneInput(config(), 'w:p', { text: 'a\0b' })).toMatchObject({ ok: false, unsure: false });
	expect(asked).toEqual([]);
	expect(await sendPaneInput(config(), 'w:p', { text: 'a\ud83d' })).toEqual({ ok: true });
	expect(asked[0].params).toEqual({ pane_id: 'w:p', text: 'a�' });
});

test('an answer in pieces, after a line for another request, is read', async () => {
	await listen((socket, id) => {
		const answer = Buffer.from(line({ id, result: { type: '好' } }));
		const cut = answer.indexOf(Buffer.from('好')) + 1;
		socket.write(line({ id: 'another', error: { code: 'x', message: 'not ours' } }));
		socket.write(answer.subarray(0, cut));
		setTimeout(() => socket.end(answer.subarray(cut)), 20);
	});
	expect(await sendPaneInput(config(), 'w:p', { text: 'x' })).toEqual({ ok: true });
});

for (const [code, reason] of [['pane_not_found', '找不到這個窗格'], ['invalid_key', 'Herdr 不認得這個按鍵'], ['invalid_request', 'Herdr 看不懂這個請求']] as const) {
	test(`refused with ${code}: not sent, in our own words, never Herdr's`, async () => {
		await listen((socket, id) => socket.end(line({ id, error: { code, message: `cannot type ${SECRET}` } })));
		expect(await sendPaneInput(config(), 'w:p', { text: SECRET })).toEqual({ ok: false, unsure: false, reason });
	});
}

for (const [text, code] of [
	[SECRET, 'something_new'],
	[SECRET, SECRET],
	// Looks like one of Herdr's codes: all of what was typed, a piece of it, and more than it.
	['correcthorse', 'correcthorse'],
	['correcthorse_battery', 'battery'],
	['horse', 'correcthorse'],
	// Typed in an earlier request, of which this one knows nothing.
	['y', 'correcthorse'],
	[SECRET, 5],
	[SECRET, undefined]
] as const) {
	test(`an error with the unknown code ${JSON.stringify(code)} for ${JSON.stringify(text)}: it may have been typed, and the log says only that it was unknown`, async () => {
		const written = spyOn(process.stderr, 'write').mockImplementation(() => true);
		try {
			await listen((socket, id) => socket.end(line({ id, error: { code, message: `cannot type ${text}` } })));
			expect(await sendPaneInput(config(), 'w:p', { text })).toEqual({ ok: false, unsure: true, reason: '回了不認得的錯誤' });
			const lines = written.mock.calls.map(([said]) => String(said));
			expect(lines).toHaveLength(1);
			const { ts, ...said } = JSON.parse(lines[0]);
			expect(Date.parse(ts)).toBeGreaterThan(0);
			expect(said).toEqual({ level: 'WARNING', logger: 'board.herdr', layer: 'lat-board', message: 'pane_input_unknown_error' });
			expect(asked).toHaveLength(1);
		} finally {
			written.mockRestore();
		}
	});
}

test('nobody listens: not sent', async () => {
	expect(await sendPaneInput(config(), 'w:p', { text: SECRET })).toEqual({ ok: false, unsure: false, reason: '連不到 Herdr' });
});

const LOST: [string, (socket: Socket, id: string) => void][] = [
	['closed without an answer', (socket) => socket.end()],
	['cut off', (socket) => socket.destroy()],
	['closed after half an answer', (socket, id) => socket.end(line({ id, result: {} }).slice(0, 12))],
	['closed after an answer without its line end', (socket, id) => socket.end(JSON.stringify({ id, result: {} }))],
	["closed after another request's answer", (socket) => socket.end(line({ id: 'another', result: {} }))],
	['an answer that is not JSON', (socket) => socket.end(`no ${SECRET}\n`)],
	['an answer that says neither', (socket, id) => socket.end(line({ id }))],
	['an answer that is not an object', (socket) => socket.end('null\n')]
];
for (const [what, answer] of LOST) {
	test(`${what}: it may have been typed, told at once, and is sent once`, async () => {
		await listen(answer);
		const begun = performance.now();
		expect(await sendPaneInput(config(), 'w:p', { text: SECRET })).toEqual({ ok: false, unsure: true, reason: '沒有收到完整回應' });
		expect(performance.now() - begun).toBeLessThan(250);
		expect(asked).toHaveLength(1);
	});
}

test('no answer in time: it may have been typed', async () => {
	await listen(() => {});
	expect(await sendPaneInput(config(), 'w:p', { text: SECRET })).toEqual({ ok: false, unsure: true, reason: '逾時沒有回應' });
	expect(asked).toHaveLength(1);
});
