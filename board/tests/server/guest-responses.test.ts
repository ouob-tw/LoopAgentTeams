// What a visitor who is not logged in gets from the board names no host path, account name, internal
// address or host command (#876): the login, test-login and passkey-registration pages and their
// data, every public client file, the redirects the board makes, the open login endpoints'
// refusals, the protected endpoints' refusals and the demo address's answers. On a fresh board with
// nothing set and on one with everything set; internal addresses and an account name are planted
// in the board's settings so a leak shows. The board's public address and the demo address are what
// passkeys and demo links need, so they may appear. The commands themselves go to the host: the
// board's log and `bun run board start`.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { homedir, hostname, tmpdir, userInfo } from 'node:os';
import { request } from 'node:http';
import { dirname, join, relative } from 'node:path';
import { BOARD_DIR, BUILD_DIR, PASSWORD, runCli, startFixture, until, type Fixture } from '../harness.ts';
import { SoftPasskey } from '../soft-passkey.ts';

const BOARD = 'https://lat.ouob.net';
const DEMO = 'https://demo.ouob.net';
const DEMO_HOST = 'demo.ouob.net';
/** Internal addresses the board is configured with: the CPA and speech-to-text services. */
const INTERNAL = '10.77.88.99';
/** The account the board runs as, as its environment names it. */
const ACCOUNT = 'latguestaccount';

const PLANTED = {
	USER: ACCOUNT,
	LOGNAME: ACCOUNT,
	LAT_BOARD_CPA_URL: `http://${INTERNAL}:8317`,
	LAT_BOARD_ASR_URL: `http://${INTERNAL}:9000`,
	LAT_BOARD_TRUSTED_PROXIES: '127.0.0.1'
};

const escapeRegex = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const word = (text: string) => new RegExp(`(?<![\\w$.-])${escapeRegex(text)}(?![\\w$-])`);
// Match the repository root itself or a path under it, not a route with the same prefix.
const hostRoot = (path: string) => new RegExp(`${escapeRegex(path)}(?![\\w-])`);

test('the host root is recognized before sentence punctuation and in child paths', () => {
	const check = hostRoot('/work');
	expect(check.test('Error in /work. Please retry.')).toBe(true);
	expect(check.test('Cannot open /work/board.')).toBe(true);
	expect(check.test('POST /workspace/close')).toBe(false);
});

/** What no guest answer may carry, by kind. */
function forbidden(fixture: Fixture): [string, RegExp | string][] {
	return [
		['host command', /bun (run board|src\/cli)/],
		['host command', '主機的看板資料夾'],
		['host command', /\bLAT_BOARD_\w+/],
		['host command', /\b(systemctl|journalctl)\b/],
		['host path', BOARD_DIR],
		['host path', hostRoot(dirname(BOARD_DIR))],
		['host path', homedir()],
		['host path', fixture.dir],
		['account name', word(userInfo().username)],
		['account name', ACCOUNT],
		['internal address', INTERNAL],
		['internal address', word(hostname())],
		['internal address', new URL(fixture.url).host]
	];
}

type Answer = { what: string; status: number; text: string };

/** Each answer's leaks, as `<answer>: <kind> <what matched>`; empty when none leaks. */
function leaks(fixture: Fixture, answers: Answer[]): string[] {
	const rules = forbidden(fixture);
	return answers.flatMap(({ what, text }) =>
		rules.filter(([, rule]) => (typeof rule === 'string' ? text.includes(rule) : rule.test(text))).map(([kind, rule]) => `${what}: ${kind} ${rule}`)
	);
}

/** The answer as text: its status, every header (a redirect's location among them) and its body. */
async function answer(what: string, response: Response): Promise<Answer> {
	const headers = [...response.headers].map(([name, value]) => `${name}: ${value}`).join('\n');
	return { what, status: response.status, text: `${response.status}\n${headers}\n\n${await response.text()}` };
}

const json = (body: unknown) => ({ method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-proto': 'https' }, body: JSON.stringify(body) });

/** Every text file the built client serves, as a path: its compressed copies are the same files,
 *  and the icons are pictures. */
function clientFiles(): string[] {
	const root = join(BOARD_DIR, BUILD_DIR, 'client');
	const walk = (dir: string): string[] =>
		readdirSync(dir, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? walk(join(dir, entry.name)) : [join(dir, entry.name)]));
	return walk(root)
		.filter((file) => !/\.(br|gz|png|ico)$/.test(file))
		.map((file) => `/${relative(root, file)}`);
}

/** Every page, page data, redirect and endpoint refusal a guest can get, without the client files. */
async function guestAnswers(fixture: Fixture): Promise<Answer[]> {
	const get = (path: string, headers: Record<string, string> = {}) => fixture.fetch(path, { headers: { 'x-forwarded-proto': 'https', ...headers } });
	const step = (await fixture.fetch('/api/login', json({ password: PASSWORD }))).headers.getSetCookie()[0]?.split(';')[0];
	const requests: [string, () => Promise<Response>][] = [
		['GET /login', () => get('/login')],
		['GET /login/__data.json', () => get('/login/__data.json')],
		['GET /login/test', () => get('/login/test')],
		['GET /login/test/__data.json', () => get('/login/test/__data.json')],
		['GET /', () => get('/')],
		['GET / from outside', () => get('/', { 'sec-fetch-mode': 'navigate', 'sec-fetch-site': 'cross-site' })],
		['GET /__data.json', () => get('/__data.json')],
		['GET /login/nothing-here', () => get('/login/nothing-here')],
		['GET /demo-login', () => get('/demo-login?to=%2Fd1%2F&state=x')],
		['GET /demo/d1/', () => get('/demo/d1/')],
		['GET /user.css', () => get('/user.css')],
		['GET /_app/missing.js', () => get('/_app/immutable/missing.js')],
		['GET /api/board', () => get('/api/board')],
		['GET /api/events', () => get('/api/events')],
		['GET /api/passkeys', () => get('/api/passkeys')],
		['POST /api/answers', () => fixture.fetch('/api/answers', json({}))],
		['POST /api/login wrong', () => fixture.fetch('/api/login', json({ password: `${PASSWORD}-not` }))],
		['POST /api/login right', () => fixture.fetch('/api/login', json({ password: PASSWORD }))],
		['POST /api/login not json', () => fixture.fetch('/api/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{' })],
		['POST /api/login/totp', () => fixture.fetch('/api/login/totp', { ...json({ code: '000000' }), cookie: step })],
		['POST /api/login/passkey/options', () => fixture.fetch('/api/login/passkey/options', { ...json({}), cookie: step })],
		['POST /api/login/passkey', () => fixture.fetch('/api/login/passkey', { ...json({ response: { id: 'x' } }), cookie: step })],
		['POST /api/login/passwordless/options', () => fixture.fetch('/api/login/passwordless/options', json({}))],
		['POST /api/login/passwordless', () => fixture.fetch('/api/login/passwordless', json({ response: { id: 'x' } }))],
		['POST /api/login/enroll/options', () => fixture.fetch('/api/login/enroll/options', json({ password: PASSWORD, code: 'ABCDE-FGHJK' }))],
		['POST /api/login/enroll', () => fixture.fetch('/api/login/enroll', json({ enrollment: 'x', response: {} }))],
		['POST /api/login/passkey-error', () => fixture.fetch('/api/login/passkey-error', json({ flow: 'nothing' }))],
		['POST /api/login/test', () => fixture.fetch('/api/login/test', json({ code: 'x' }))],
		// A Morari pass that is wrong (#872): what refuses it names nothing of the host either.
		['GET /api/board with a wrong pass', () => get('/api/board', { 'x-morari-pass': 'lat_pass_wrong' })]
	];
	return Promise.all(requests.map(async ([what, send]) => answer(what, await send())));
}

/** Every public client file, fetched from the board as a guest. */
async function clientAnswers(fixture: Fixture): Promise<Answer[]> {
	const files = clientFiles();
	expect(files.length).toBeGreaterThan(10);
	const answers = await Promise.all(files.map(async (path) => answer(`GET ${path}`, await fixture.fetch(path))));
	// They are public indeed: the check would mean nothing on a login redirect.
	expect(answers.filter(({ status }) => status !== 200).map(({ what }) => what)).toEqual([]);
	return answers;
}

/** A request to the demo address: the board's port with the demo host name, as the proxy sends it. */
function demo(fixture: Fixture, path: string, method = 'GET'): Promise<Answer> {
	return new Promise((resolve, reject) => {
		const { hostname: host, port } = new URL(fixture.url);
		const req = request({ hostname: host, port, path, method, headers: { host: DEMO_HOST } }, (res) => {
			let body = '';
			res.setEncoding('utf8');
			res.on('data', (chunk) => (body += chunk));
			res.on('end', () => {
				const headers = Object.entries(res.headers).map(([name, value]) => `${name}: ${value}`).join('\n');
				resolve({ what: `demo address ${method} ${path}`, status: res.statusCode ?? 0, text: `${res.statusCode}\n${headers}\n\n${body}` });
			});
		});
		req.on('error', reject);
		req.end();
	});
}

let fresh: Fixture;
let configured: Fixture;
let demoDir: string;

beforeAll(async () => {
	demoDir = mkdtempSync(join(tmpdir(), 'lat-board-guest-demo-'));
	[fresh, configured] = await Promise.all([
		startFixture({ password: null, totp: null, env: PLANTED }),
		startFixture({ env: { ...PLANTED, LAT_BOARD_URL: BOARD, LAT_BOARD_DEMO_URL: DEMO, LAT_BOARD_DEMO_DIR: demoDir } })
	]);
	// The configured board has a passkey besides its password and TOTP.
	const code = /登記碼：(\S+)/.exec((await configured.cli('passkey', 'code')).stdout)![1];
	const { options, enrollment } = await (await configured.fetch('/api/login/enroll/options', json({ password: PASSWORD, code }))).json();
	const enrolled = await configured.fetch('/api/login/enroll', json({ enrollment, response: new SoftPasskey(BOARD, 'lat.ouob.net').register(options) }));
	expect(enrolled.status).toBe(200);
}, 60_000);

afterAll(async () => {
	await Promise.all([fresh?.cleanup(), configured?.cleanup()]);
	rmSync(demoDir, { recursive: true, force: true });
});

describe('a fresh board with nothing set', () => {
	test('no guest page, page data, redirect or endpoint refusal names the host', async () => {
		const answers = await guestAnswers(fresh);
		expect(leaks(fresh, answers)).toEqual([]);
		// The login page says the board cannot log in yet, without saying what to run.
		const page = answers.find(({ what }) => what === 'GET /login')!.text;
		expect(page).toContain('看板還沒設定密碼，目前無法登入。');
		expect(page).not.toContain('<pre>');
	});

	test('the commands that fix it go to the board log, once', async () => {
		await fresh.fetch('/login');
		await fresh.fetch('/login');
		const advice = fresh.serverOutput().split('\n').filter((line) => line.includes('login_setup_needed'));
		expect(advice).toHaveLength(1);
		expect(advice[0]).toContain('bun run board password');
	});

	test('no public client file names the host', async () => {
		expect(leaks(fresh, await clientAnswers(fresh))).toEqual([]);
	});

	test('with a password but no second step, the page and the board log still split the same way', async () => {
		await fresh.setPassword(PASSWORD);
		const answers = await guestAnswers(fresh);
		expect(leaks(fresh, answers)).toEqual([]);
		expect(answers.find(({ what }) => what === 'GET /login')!.text).toContain('看板還沒設定第二道驗證，目前無法登入。');
		await until(() => fresh.serverOutput().includes('bun run board totp'), 5_000, 'the second-step advice in the log');
	});
});

describe('a board with everything set', () => {
	test('no guest page, page data, redirect or endpoint refusal names the host', async () => {
		const answers = await guestAnswers(configured);
		expect(leaks(configured, answers)).toEqual([]);
		// The passkey's address is there, as passkeys need it.
		expect(answers.find(({ what }) => what === 'GET /login/__data.json')!.text).toContain(BOARD);
	});

	test('no public client file names the host', async () => {
		expect(leaks(configured, await clientAnswers(configured))).toEqual([]);
	});

	test("no answer of the demo address names the host; its login redirect goes to the board's public address", async () => {
		const answers = await Promise.all([demo(configured, '/d1/'), demo(configured, '/nothing.txt'), demo(configured, '/d1/', 'POST'), demo(configured, '/__login?code=x&state=y')]);
		expect(leaks(configured, answers)).toEqual([]);
		expect(answers[0].status).toBe(303);
		expect(answers[0].text).toContain(`location: ${BOARD}/demo-login?`);
	});

	test('the board log names no setup command once logging in works', async () => {
		await configured.fetch('/login');
		expect(configured.serverOutput()).not.toContain('login_setup_needed');
	});
});

test('`bun run board start` prints what the host must run before anyone can log in', async () => {
	// With no build to run, start says what is missing and stops: no second server on the fixture's sockets.
	const env = { ...fresh.serverEnv(), LAT_BOARD_STATE_DIR: join(fresh.dir, 'start-state'), LAT_BOARD_BUILD_DIR: 'no-such-build' };
	const { stdout, code } = await runCli('bun', [join(BOARD_DIR, 'src/cli.ts'), 'start'], { env });
	expect(code).toBe(1);
	expect(stdout).toContain('看板還沒設定密碼，無法登入：在主機的看板資料夾（board/）執行 bun run board password。');
});
