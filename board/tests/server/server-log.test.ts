// The board's error log, read from what the server writes to standard error: failed responses,
// exceptions nothing caught, and errors pages report from the browser. Never the user's password,
// device token, answers or messages.
import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test';
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { connect } from 'node:net';
import { join } from 'node:path';
import { CLIENT_ERRORS_PER_WINDOW, MAX_CLIENT_ERROR_CHARS, MAX_FRAMES, MAX_USER_AGENT } from '../../src/lib/server/client-errors.ts';
import { createSourceLocator } from '../../src/lib/server/source-maps.ts';
import { BUILD_DIR, logged, PASSWORD, question, startFixture, type Fixture } from '../harness.ts';

let fixture: Fixture;
let cookie: string;
/** Where this test's part of the server output starts. */
let mark = 0;

beforeAll(async () => {
	fixture = await startFixture();
	cookie = await fixture.login('server-log');
});
afterAll(() => fixture.cleanup());
beforeEach(() => (mark = fixture.serverOutput().length));

const SENTINEL = 'flush-sentinel';
/** Whole lines only (a line still arriving is not there yet), without the flush markers. */
const output = () => {
	const text = fixture.serverOutput().slice(mark);
	return text
		.slice(0, text.lastIndexOf('\n') + 1)
		.split('\n')
		.filter((line) => !line.includes(SENTINEL))
		.join('\n');
};
const lines = (message: string) => logged(output(), message);

const until = async (done: () => boolean, what: string) => {
	const deadline = Date.now() + 5_000;
	while (!done()) {
		if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
		await Bun.sleep(10);
	}
};
/** The server's output reaches the test after its response does: wait until `count` such lines are there. */
const waitLines = async (message: string, count = 1) => {
	await until(() => lines(message).length >= count, `${count} "${message}" line(s)`);
	return lines(message);
};
/**
 * Before asserting something was not logged: the server writes in order, so once a report from a
 * device of its own shows up, everything written before it has arrived too.
 */
const settled = async () => {
	const device = await fixture.login(`flush-${crypto.randomUUID()}`);
	const text = () => fixture.serverOutput().slice(mark);
	const seen = text().split(SENTINEL).length;
	expect((await post('/api/client-error', report(), { cookie: device, headers: { 'user-agent': SENTINEL } })).status).toBe(204);
	await until(() => text().split(SENTINEL).length > seen && text().lastIndexOf(SENTINEL) < text().lastIndexOf('\n'), 'the flush marker');
};
const post = (path: string, body: unknown, init: { cookie?: string; headers?: Record<string, string> } = { cookie }) =>
	fixture.fetch(path, {
		method: 'POST',
		headers: { 'content-type': 'application/json', ...init.headers },
		body: typeof body === 'string' ? body : JSON.stringify(body),
		cookie: init.cookie
	});

test('a 502 from a helper failure is one JSON line with the path, status and reason, without the answer', async () => {
	const asked = question({ id: 'T-1', kind: 'text' });
	const luna = fixture.bound('alpha', 'luna', { questions: [asked] });
	const secret = '答案內文-絕不記錄';
	fixture.setHelper({ output: { controllers: [luna] }, answer: { output: { status: 'error', reason: `cannot write: ${secret}` }, exit: 1 } });

	const response = await post(
		'/api/answers',
		{ controllerId: luna.session_id, questionId: 'T-1', revision: 1, sectionSha256: asked.section_sha256, select: [], text: secret, note: '備註也不記' },
		{ cookie, headers: { 'x-request-id': 'req-502' } }
	);

	expect(response.status).toBe(502);
	const [line, ...rest] = await waitLines('http_error');
	expect(rest).toEqual([]);
	expect(line).toMatchObject({
		level: 'ERROR',
		logger: 'board.http',
		layer: 'lat-board',
		request_id: 'req-502',
		method: 'POST',
		path: '/api/answers',
		status: 502,
		reason: 'cannot write: [omitted]'
	});
	expect(line.ts).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
	expect(output()).not.toContain(secret);
	expect(output()).not.toContain('備註也不記');
});

test('a message that cannot be passed to the input command is logged without its text', async () => {
	const luna = fixture.bound('alpha', 'luna');
	fixture.list([luna]);
	const secret = '訊息內文\u0000絕不記錄';

	const response = await post('/api/messages', { controllerId: luna.session_id, text: secret });

	expect(response.status).toBe(502);
	const [line] = await waitLines('http_error');
	expect(line).toMatchObject({ path: '/api/messages', status: 502 });
	expect(String(line.reason)).toContain('null bytes');
	expect(JSON.stringify(await response.json().then(({ reason }) => reason))).not.toContain('訊息內文');
	expect(output()).not.toContain('訊息內文');
	expect(output()).not.toContain('絕不記錄');
});

test('the answer is taken out however the reason repeats it, whatever the request says its body is', async () => {
	const asked = question({ id: 'T-1', kind: 'text' });
	const luna = fixture.bound('alpha', 'luna', { questions: [asked] });
	const token = cookie.split('=')[1];
	const answer = (text: string, contentType: string) =>
		post(
			'/api/answers',
			{ controllerId: luna.session_id, questionId: 'T-1', revision: 1, sectionSha256: asked.section_sha256, select: [], text, note: '' },
			{ cookie, headers: { 'content-type': contentType } }
		);
	const cases = [
		{ text: '  前後有空白的答案  ', reason: 'failed: 前後有空白的答案', contentType: 'application/json' },
		{ text: '另一種內容類型的答案', reason: 'failed: 另一種內容類型的答案', contentType: 'application/octet-stream' },
		{ text: '第一行沒事\r\n第二行是秘密內容', reason: 'failed at line 2: 第二行是秘密內容', contentType: 'application/json' },
		{ text: '有"引號"與\\的答案', reason: 'failed: "有\\"引號\\"與\\\\的答案"', contentType: 'application/json' },
		{ text: '好', reason: `token ${token} leaked`, contentType: 'application/json' }
	];
	for (const { text, reason, contentType } of cases) {
		fixture.setHelper({ output: { controllers: [luna] }, answer: { output: { status: 'error', reason }, exit: 1 } });
		expect((await answer(text, contentType)).status).toBe(502);
	}
	const reasons = (await waitLines('http_error', cases.length)).map((line) => line.reason);
	expect(reasons).toEqual([
		'failed: [omitted]',
		'failed: [omitted]',
		'failed at line 2: [omitted]',
		'failed: "[omitted]"',
		'token [omitted] leaked'
	]);
	for (const secret of ['前後有空白的答案', '另一種內容類型的答案', '第二行是秘密內容', '引號', token]) expect(output()).not.toContain(secret);
});

test('a 500 is logged with its error and without the password, and a request id is made up when none is given', async () => {
	const path = join(fixture.dir, 'board-state/password.json');
	const saved = readFileSync(path, 'utf8');
	writeFileSync(path, 'not json');
	try {
		const response = await fixture.tryLogin(PASSWORD);
		expect(response.status).toBe(500);
	} finally {
		writeFileSync(path, saved);
	}
	const [line] = await waitLines('http_error');
	expect(line).toMatchObject({ path: '/api/login', status: 500, error: 'password_unreadable' });
	expect(line.request_id).toMatch(/^[0-9a-f-]{36}$/);
	expect(output()).not.toContain(PASSWORD);
});

test('an exception nothing caught leaves its path and whole stack, with the same request id as its 500', async () => {
	const stateFile = join(fixture.dir, 'board-state', 'inbox.json');
	writeFileSync(stateFile, '{ not json');
	try {
		await fixture.refresh(cookie);
		const response = await fixture.fetch('/api/archive', { cookie, headers: { 'x-request-id': 'req-crash' } });
		expect(response.status).toBe(500);
	} finally {
		rmSync(stateFile);
	}
	const [crash] = await waitLines('unhandled_error');
	expect(crash).toMatchObject({ level: 'ERROR', request_id: 'req-crash', method: 'GET', path: '/api/archive' });
	expect(crash.exc_type).toBeString();
	expect(crash.exc_message).toBeString();
	expect(String(crash.traceback)).toContain('\n    at ');
	expect(await waitLines('http_error')).toMatchObject([{ request_id: 'req-crash', path: '/api/archive', status: 500 }]);
});

test('a failure in the hook itself before the page is rendered still logs its 500 and stack under the request id', async () => {
	const devices = join(fixture.dir, 'board-state/devices.json');
	const saved = readFileSync(devices, 'utf8');
	// Long enough that JSON.parse quotes only its start, cut short.
	writeFileSync(devices, 'PRIVATE-STATE!'.repeat(10));
	try {
		const page = await fixture.fetch('/', { cookie, headers: { 'x-request-id': 'req-hook' } });
		expect(page.status).toBe(500);
	} finally {
		writeFileSync(devices, saved);
	}
	expect(await waitLines('http_error')).toMatchObject([{ request_id: 'req-hook', method: 'GET', path: '/', status: 500 }]);
	const [crash] = await waitLines('unhandled_error');
	expect(crash).toMatchObject({ request_id: 'req-hook', path: '/', exc_type: 'SyntaxError' });
	expect(String(crash.traceback)).toContain('findDevice');
	expect(output()).not.toContain('PRIVATE-STATE');
});

test('ordinary refusals and successes write nothing', async () => {
	expect((await fixture.tryLogin('wrong')).status).toBe(401);
	expect((await post('/api/answers', {})).status).toBe(400);
	expect((await fixture.fetch('/no-such-page', { cookie })).status).toBe(404);
	expect((await fixture.fetch('/api/board', { cookie })).status).toBe(200);
	await settled();
	// Logins, the wrong password included, have lines of their own (tests/server/login-log.test.ts).
	expect(output().split('\n').filter((line) => line.startsWith('{') && !line.includes('"logger":"board.login"'))).toEqual([]);
});

/** A report as a page of this board sends it; `at` is an address on this board. */
const at = (path: string) => `${fixture.url}${path}`;
// Two script files this build really has.
const [CHUNK, ENTRY] = ['chunks', 'entry'].map((dir) => {
	const file = readdirSync(join(import.meta.dir, '../..', BUILD_DIR, 'client/_app/immutable', dir)).find((name) => name.endsWith('.js'));
	return `/_app/immutable/${dir}/${file}`;
});
/** The build's source maps, which the server reads as well. */
const locate = createSourceLocator(join(import.meta.dir, '../..', BUILD_DIR, 'sourcemaps'));
/** A frame as the server logs it: with the original place when the map has one. */
const frame = (script: string, line: number, column: number) => {
	const source = locate(script, line, column);
	return source ? `at ${source} (${script}:${line}:${column})` : `at ${script}:${line}:${column}`;
};
const report = () => ({
	kind: 'handleError',
	type: 'Error',
	message: 'https://svelte.dev/e/each_key_duplicate',
	stack: `Error: https://svelte.dev/e/each_key_duplicate\n    at Pe (${at(CHUNK!)}:1:200)\n    at ${at(ENTRY!)}:3:40`,
	url: at('/'),
	route: '/'
});

test('a browser error from a logged-in device is one line of what the server checked: message code, type, script locations, page path', async () => {
	const response = await post('/api/client-error', report(), { cookie, headers: { 'user-agent': 'TestBrowser/1.0' } });

	expect(response.status).toBe(204);
	const [line, ...rest] = await waitLines('client_error');
	expect(rest).toEqual([]);
	expect(line).toMatchObject({
		level: 'ERROR',
		logger: 'board.client',
		layer: 'lat-board',
		kind: 'handleError',
		exc_type: 'Error',
		exc_message: 'svelte:each_key_duplicate',
		traceback: `${frame(CHUNK!, 1, 200)}\n${frame(ENTRY!, 3, 40)}`,
		url: '/',
		route: '/',
		user_agent: 'TestBrowser/1.0'
	});
	expect(line.device_id).toBeString();
	expect(output()).not.toContain(cookie.split('=')[1]);
});

/** Some place in the built pages that came from the main page's own component. */
function pagePlace(): { script: string; line: number; column: number; source: string } {
	const client = join(import.meta.dir, '../..', BUILD_DIR, 'client');
	for (const name of readdirSync(join(client, '_app/immutable/nodes'))) {
		const script = `/_app/immutable/nodes/${name}`;
		const lines = readFileSync(join(client, script), 'utf8').split('\n');
		for (let line = 1; line <= lines.length; line++)
			for (let column = 1; column <= lines[line - 1]!.length; column += 97) {
				const source = locate(script, line, column);
				if (source?.startsWith('src/routes/+page.svelte:')) return { script, line, column, source };
			}
	}
	throw new Error('no place in the built pages maps to src/routes/+page.svelte');
}

test("a frame in a page's built script is logged with the page's source file and line; one its map does not explain stays as built", async () => {
	const { script, line, column, source } = pagePlace();

	const stack = `TypeError: x\n    at render (${at(script)}:${line}:${column})\n    at ${at(script)}:99999:1`;
	// A device of its own: this file's main device has only so many reports a minute.
	const device = await fixture.login('source-map');
	mark = fixture.serverOutput().length;
	expect((await post('/api/client-error', { ...report(), type: 'TypeError', stack }, { cookie: device })).status).toBe(204);

	const [logged] = await waitLines('client_error');
	expect(logged!.traceback).toBe(`at ${source} (${script}:${line}:${column})\nat ${script}:99999:1`);
	expect(source).toMatch(/^src\/routes\/\+page\.svelte:\d+:\d+$/);
});

test('a report tells whether the page runs this build, and counts the frames of script files only another build has', async () => {
	const own = JSON.parse(readFileSync(join(import.meta.dir, '../..', BUILD_DIR, 'client/_app/version.json'), 'utf8')).version;
	const gone = (name: string) => `    at ${at(`/_app/immutable/nodes/2.${name}.js`)}:1:2`;
	const device = await fixture.login('build-of-page');
	mark = fixture.serverOutput().length;
	for (const body of [
		{ ...report(), version: own },
		// A page left open across a deploy: its scripts are gone from this build.
		{ ...report(), version: `${own}-older`, stack: `TypeError: x\n${gone('aaaa')}\n${gone('bbbb')}` },
		{ ...report(), version: `${own}-older`, stack: `TypeError: x\n    at ${at(CHUNK!)}:1:200\n${gone('cccc')}` },
		// A page from before pages sent their build.
		report()
	])
		expect((await post('/api/client-error', body, { cookie: device })).status).toBe(204);

	const [current, other, mixed, unknown] = await waitLines('client_error', 4);
	expect(current).toMatchObject({ build: 'current', traceback: `${frame(CHUNK!, 1, 200)}\n${frame(ENTRY!, 3, 40)}` });
	expect(other).toMatchObject({ build: 'other', traceback: '[2 frames from another build]' });
	expect(mixed).toMatchObject({ build: 'other', traceback: `${frame(CHUNK!, 1, 200)}\n[1 frame from another build]` });
	expect(unknown!.build ?? null).toBeNull();
	// Only which of the two: the version itself is not logged.
	expect(output()).not.toContain(own);
});

test('a page opened at an address other than the one its requests name (a proxy that sends its own Host) keeps its script locations', async () => {
	const proxied = (path: string) => `https://s5.ouob.tw${path}`;
	const device = await fixture.login('proxied-host');
	mark = fixture.serverOutput().length;
	const stack = [
		'Error: https://svelte.dev/e/each_key_duplicate',
		`    at Pe (${proxied(CHUNK!)}:1:200)`,
		`    at ${proxied(ENTRY!)}:3:40`,
		// Another host's script, even of the same name, is still not the board's.
		`    at render (https://elsewhere.example${CHUNK}:5:6)`
	].join('\n');
	expect((await post('/api/client-error', { ...report(), url: proxied('/'), stack }, { cookie: device })).status).toBe(204);

	const [line] = await waitLines('client_error');
	expect(line!.traceback).toBe(`${frame(CHUNK!, 1, 200)}\n${frame(ENTRY!, 3, 40)}`);
});

test("a page left open across a deploy has its frames logged by source file and line while the deploy kept its build's maps", async () => {
	// The deploy keeps the earlier builds' maps beside the new one's (scripts/deploy.sh): here a copy
	// of the tested build holds one more map, of a page script it does not serve.
	const { script, line, column, source } = pagePlace();
	const earlier = '/_app/immutable/nodes/2.earlier-build.js';
	const copy = mkdtempSync(join(tmpdir(), 'lat-board-kept-maps-'));
	cpSync(join(import.meta.dir, '../..', BUILD_DIR), join(copy, 'build'), { recursive: true });
	symlinkSync(join(import.meta.dir, '../../node_modules'), join(copy, 'node_modules'));
	cpSync(join(import.meta.dir, '../../package.json'), join(copy, 'package.json'));
	cpSync(join(copy, 'build/sourcemaps', `${script}.map`), join(copy, 'build/sourcemaps', `${earlier}.map`));
	await fixture.stop();
	try {
		await fixture.start({ build: join(copy, 'build/index.js') });
		const device = await fixture.login('kept-maps');
		mark = fixture.serverOutput().length;
		const stack = `TypeError: x\n    at render (${at(earlier)}:${line}:${column})\n    at ${at('/_app/immutable/nodes/2.no-map-kept.js')}:1:2`;
		expect((await post('/api/client-error', { ...report(), type: 'TypeError', stack }, { cookie: device })).status).toBe(204);

		const [logged] = await waitLines('client_error');
		expect(logged!.traceback).toBe(`at ${source} (${earlier}:${line}:${column}, another build)\n[1 frame from another build]`);
	} finally {
		await fixture.stop();
		await fixture.start();
		rmSync(copy, { recursive: true, force: true });
	}
});

test('the source maps are built but never served, and no served script names one', async () => {
	const build = join(import.meta.dir, '../..', BUILD_DIR);
	const maps = readdirSync(join(build, 'sourcemaps/_app/immutable'), { recursive: true, encoding: 'utf8' }).filter((file) => file.endsWith('.js.map'));
	expect(maps.length).toBeGreaterThan(0);
	const served = readdirSync(join(build, 'client'), { recursive: true, encoding: 'utf8' });
	expect(served.filter((file) => file.endsWith('.map'))).toEqual([]);
	for (const file of served.filter((name) => name.endsWith('.js'))) expect(readFileSync(join(build, 'client', file), 'utf8')).not.toContain('sourceMappingURL');

	for (const script of [CHUNK!, ENTRY!]) {
		const response = await fixture.fetch(`${script}.map`, { cookie });
		expect(response.status).not.toBe(200);
		expect(await response.text()).not.toContain('"mappings"');
	}
	const hidden = await fixture.fetch(`/sourcemaps${CHUNK}.map`, { cookie });
	expect(await hidden.text()).not.toContain('"mappings"');
});

test("a report sent before SvelteKit started has no route: it gets its page's, and none for any other address", async () => {
	const device = await fixture.login('route-from-path');
	mark = fixture.serverOutput().length;
	const { route: _, ...early } = report();
	for (const url of [at('/login'), `${at('/')}?password=${PASSWORD}#x`, at('/not-a-page'), 'http://elsewhere.example/login'])
		expect((await post('/api/client-error', { ...early, url }, { cookie: device })).status).toBe(204);
	expect((await waitLines('client_error', 4)).map((line) => line.route ?? null)).toEqual(['/login', '/', null, null]);
	expect(output()).not.toContain(PASSWORD);
});

test('known engine messages are logged by their canonical text, never with what they name', async () => {
	const messages = {
		"Cannot read properties of undefined (reading 'secret-answer-1')": 'cannot read a property of undefined',
		'secretAnswer2 is not a function': 'not a function',
		'secretAnswer3 is not defined': 'not defined',
		"Unexpected token 's', \"secret-answer-4\" is not valid JSON": 'invalid JSON',
		'Failed to fetch': 'network request failed'
	};
	for (const message of Object.keys(messages)) expect((await post('/api/client-error', { ...report(), type: 'TypeError', message })).status).toBe(204);

	expect((await waitLines('client_error', 5)).map((line) => line.exc_message)).toEqual(Object.values(messages));
	expect(output()).not.toMatch(/secret-?answer/i);
});

test('anything a report says that the server does not recognise reaches the log only as [omitted] or not at all', async () => {
	const token = cookie.split('=')[1];
	const answer = '這是答覆內容';
	const response = await post('/api/client-error', {
		kind: `error ${answer}`,
		type: `Error ${answer}`,
		message: `答覆是：${answer}`,
		stack: [
			`Error: ${answer}`,
			`    at ${answer} (${at(CHUNK!)}?q=${answer}:1:2)`,
			`    at render (https://elsewhere.example/${encodeURIComponent(answer)}.js:3:4)`,
			`    at ${at('/_app/' + encodeURIComponent(answer) + '.js')}:5:6`,
			// Plain characters a path may hold, but no file this build has.
			`    at ${at(`/_app/immutable/chunks/${token}.js`)}:9:9`,
			`    at ${at('/_app/PRIVATE-MESSAGE.js')}:9:9`,
			`    at ${at(ENTRY!)}#${token}:7:8`,
			`    ${answer}`
		].join('\n'),
		url: `${at('/login')}?password=${PASSWORD}#${token}`,
		route: `/login?password=${PASSWORD}`
	});

	expect(response.status).toBe(204);
	const [line] = await waitLines('client_error');
	expect(line).toMatchObject({
		kind: '[omitted]',
		exc_type: '[omitted]',
		exc_message: '[omitted]',
		// The made-up chunk is a build's script file this build does not have: counted, never named.
		traceback: `${frame(CHUNK!, 1, 2)}\n${frame(ENTRY!, 7, 8)}\n[1 frame from another build]`,
		url: '/login',
		route: '[omitted]'
	});
	for (const secret of [answer, encodeURIComponent(answer), token, PASSWORD, 'PRIVATE-MESSAGE']) expect(output()).not.toContain(secret);

	mark = fixture.serverOutput().length;
	await post('/api/client-error', { ...report(), message: `https://svelte.dev/e/${'not_a_code'}`, url: `http://elsewhere.example/${answer}` });
	await post('/api/client-error', { ...report(), url: at(`/${token}/PRIVATE-ANSWER`) });
	expect(await waitLines('client_error', 2)).toMatchObject([
		{ exc_message: 'svelte:unknown', url: '[omitted]' },
		{ url: '[omitted]' }
	]);
	for (const secret of [answer, token, 'PRIVATE-ANSWER']) expect(output()).not.toContain(secret);
});

test('a device that is not logged in is refused and nothing is logged', async () => {
	const anonymous = await post('/api/client-error', report(), {});
	const revoked = await post('/api/client-error', report(), { cookie: 'lat_board_device=not-a-token' });

	expect(anonymous.status).toBe(401);
	expect(revoked.status).toBe(401);
	await settled();
	expect(lines('client_error')).toEqual([]);
	expect(output()).not.toContain('not-a-token');
});

test('long content is cut: frames past the limit and a long user agent; a huge body is refused', async () => {
	const frames = Array.from({ length: MAX_FRAMES + 5 }, (_, i) => `    at ${at(CHUNK!)}:${i + 1}:1`).join('\n');
	expect((await post('/api/client-error', { ...report(), stack: frames }, { cookie, headers: { 'user-agent': 'a'.repeat(2_000) } })).status).toBe(204);
	const [line] = await waitLines('client_error');
	expect(String(line.traceback).split('\n')).toHaveLength(MAX_FRAMES + 1);
	expect(String(line.traceback).split('\n').at(-1)).toBe('…[truncated]');
	expect(line.user_agent).toBe('a'.repeat(MAX_USER_AGENT) + '…[truncated]');

	// A token the cut would split is taken out before cutting. A device of its own: this file's
	// main device has used up its reports for the minute by now.
	const fresh = await fixture.login('user-agent-cut');
	const token = fresh.split('=')[1]!;
	mark = fixture.serverOutput().length;
	const cut = await post('/api/client-error', report(), { cookie: fresh, headers: { 'user-agent': 'a'.repeat(MAX_USER_AGENT - 10) + token } });
	expect(cut.status).toBe(204);
	expect(await waitLines('client_error')).toMatchObject([{ user_agent: 'a'.repeat(MAX_USER_AGENT - 10) + '[omitted]' }]);
	expect(output()).not.toContain(token.slice(0, 8));

	mark = fixture.serverOutput().length;
	expect((await post('/api/client-error', { message: 'x'.repeat(100_000) })).status).toBe(413);
	await settled();
	expect(lines('client_error')).toEqual([]);
});

test('many reports in a short time from one device log only a few; another device still gets its own', async () => {
	const flood = await fixture.login('flood');
	const statuses = [];
	for (let i = 0; i < CLIENT_ERRORS_PER_WINDOW + 15; i++) statuses.push((await post('/api/client-error', { ...report(), message: `flood ${i}` }, { cookie: flood })).status);

	expect(statuses.filter((status) => status === 204)).toHaveLength(CLIENT_ERRORS_PER_WINDOW);
	expect(statuses.filter((status) => status === 429)).toHaveLength(15);
	await waitLines('client_error', CLIENT_ERRORS_PER_WINDOW);
	await settled();
	expect(lines('client_error')).toHaveLength(CLIENT_ERRORS_PER_WINDOW);

	const other = await fixture.login('other');
	expect((await post('/api/client-error', report(), { cookie: other })).status).toBe(204);
	await waitLines('client_error', CLIENT_ERRORS_PER_WINDOW + 1);
	await settled();
	expect(lines('client_error')).toHaveLength(CLIENT_ERRORS_PER_WINDOW + 1);
});

test('a report that is not one JSON object is refused with 400 and nothing is logged', async () => {
	const device = await fixture.login('malformed');
	for (const body of ['{ not json', '', 'null', '"text"', '42', 'true', '[]', '[{"message":"x"}]']) {
		const response = await post('/api/client-error', body, { cookie: device });
		expect({ body, status: response.status }).toEqual({ body, status: 400 });
	}
	await settled();
	expect(lines('client_error')).toEqual([]);
});

/** Send a request byte for byte, so its Content-Length can say what the body is not. */
function rawPost(path: string, headers: Record<string, string>, body: string): Promise<number> {
	const { hostname, port } = new URL(fixture.url);
	return new Promise((resolve, reject) => {
		const socket = connect(Number(port), hostname, () => {
			const head = Object.entries({ host: `${hostname}:${port}`, connection: 'close', ...headers }).map(([name, value]) => `${name}: ${value}`);
			socket.write(`POST ${path} HTTP/1.1\r\n${head.join('\r\n')}\r\n\r\n${body}`);
		});
		let reply = '';
		socket.on('data', (chunk) => {
			reply += chunk;
			const status = /^HTTP\/1\.1 (\d{3})/.exec(reply);
			if (status) resolve(Number(status[1])), socket.destroy();
		});
		socket.on('error', reject);
	});
}

test('a body over the limit is refused with 413 whether its Content-Length says so or it comes without one', async () => {
	const device = await fixture.login('oversize');
	const small = JSON.stringify(report());

	// Declared too long: refused before the body is read, whatever it really holds.
	expect(await rawPost('/api/client-error', { cookie: device, 'content-type': 'application/json', 'content-length': String(MAX_CLIENT_ERROR_CHARS + 1) }, small)).toBe(413);

	// No length given (chunked): refused once read.
	const huge = JSON.stringify({ ...report(), message: 'x'.repeat(MAX_CLIENT_ERROR_CHARS) });
	const streamed = await fixture.fetch('/api/client-error', {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: new ReadableStream({ start: (controller) => (controller.enqueue(new TextEncoder().encode(huge)), controller.close()) }),
		cookie: device
	});
	expect(streamed.status).toBe(413);

	// Just within the limit is taken.
	const within = JSON.stringify({ ...report(), message: 'x'.repeat(MAX_CLIENT_ERROR_CHARS - small.length - 100) });
	expect((await post('/api/client-error', within, { cookie: device })).status).toBe(204);
	await waitLines('client_error');
	await settled();
	expect(lines('client_error')).toHaveLength(1);
});
