// `/api/model-settings` (ouob-tw/LoopAgentTeams-work#1079) on the built board with the real
// `model_config.py` and fake clients: only a logged-in device changes or tries a model. Every other way
// in (no login, a revoked one, both passes, the test device, the preview board, another site's page)
// is refused before anything runs; the same requests from a logged-in device go through.
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { ModelSettings } from '../../src/lib/board/model-settings.ts';
import { LINE_PASS, PASS_HEADER } from '../../src/lib/server/morari-pass.ts';
import { fakeModelClient, fakeModelClients, jsonLines, NODE, setModels, startFixture, uvPython, type Fixture } from '../harness.ts';

const PATH = '/api/model-settings';
const FILE = '# mine\n[models]\nopus = "claude-opus-8"  # keep\n';
const clients = mkdtempSync(join(tmpdir(), 'lat-board-model-settings-'));
let live: Fixture;
let preview: Fixture;
let cookie: string;

beforeAll(async () => {
	const env = fakeModelClients(clients);
	[live, preview] = await Promise.all([startFixture({ env }), startFixture({ env: { ...env, LAT_BOARD_PREVIEW: '1' } })]);
	cookie = await live.login();
}, 60_000);
afterAll(async () => {
	await Promise.all([live?.cleanup(), preview?.cleanup()]);
	rmSync(clients, { recursive: true, force: true });
});

const file = (fixture: Fixture) => join(fixture.dir, 'home/.config/lat/models.toml');
const text = (fixture: Fixture) => (existsSync(file(fixture)) ? readFileSync(file(fixture), 'utf8') : null);
const trials = () => jsonLines(join(clients, 'model-trials.jsonl')).map(({ model }) => model);
const settings = async (): Promise<ModelSettings> => (await live.fetch(PATH, { cookie })).json();
const post = (fixture: Fixture, body: unknown, init: { cookie?: string; headers?: Record<string, string>; method?: string } = {}) =>
	fixture.fetch(PATH, { method: init.method ?? 'POST', cookie: init.cookie, headers: { 'content-type': 'application/json', ...init.headers }, body: JSON.stringify(body) });

test('only a logged-in device changes, restores or tries a model', async () => {
	for (const fixture of [live, preview]) setModels(fixture, FILE);
	const { version } = await settings();
	const pass = async (path: string) => (await (await live.fetch(path, { method: 'POST', cookie, headers: { 'content-type': 'application/json' }, body: '{}' })).json()).pass as string;
	const [line, morari] = [await pass('/api/line-agent-pass'), await pass('/api/morari-pass')];
	const link = (await live.cli('test-login', '--label', 'models', '--url', live.url)).stdout.match(/login\/test#(\S+)/)![1];
	const redeemed = await live.fetch('/api/login/test', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: link }) });
	const testCookie = redeemed.headers.getSetCookie()[0].split(';')[0];
	const revoked = await live.login('models-revoked');
	expect((await live.fetch('/api/device', { method: 'DELETE', cookie: revoked, headers: { 'content-type': 'application/json' }, body: '{}' })).status).toBe(200);

	const ways: [name: string, fixture: Fixture, init: { cookie?: string; headers?: Record<string, string> }, status: number][] = [
		['no login', live, {}, 401],
		['revoked login', live, { cookie: revoked }, 401],
		['LINE agent pass', live, { headers: { [LINE_PASS.header]: line } }, 403],
		['Morari pass', live, { headers: { [PASS_HEADER]: morari } }, 403],
		['test device', live, { cookie: testCookie }, 403],
		['preview board', preview, { cookie: await preview.login() }, 403],
		["another site's form", live, { cookie, headers: { 'content-type': 'text/plain', origin: 'https://evil.example' } }, 403]
	];
	const changes = [
		{ item: 'models.fable', model: 'claude-fable-9', version },
		{ item: 'uses.claude-fallback', model: 'claude-haiku-9', version },
		{ item: 'models.opus', model: null, version }
	];
	for (const [name, fixture, init, status] of ways) {
		for (const change of changes) expect([name, change.item, (await post(fixture, change, init)).status]).toEqual([name, change.item, status]);
		for (const method of ['PUT', 'PATCH', 'DELETE']) expect([name, method, (await post(fixture, changes[0], { ...init, method })).status >= 400]).toEqual([name, method, true]);
	}
	expect(trials()).toEqual([]);
	expect([text(live), text(preview)]).toEqual([FILE, FILE]);
	// Reading stays as each one's rules for reading have it.
	const read = async (fixture: Fixture, init: { cookie?: string; headers?: Record<string, string> }) => (await fixture.fetch(PATH, init)).status;
	expect(await Promise.all(ways.slice(0, 6).map(([, fixture, init]) => read(fixture, init)))).toEqual([401, 401, 403, 200, 200, 200]);

	// The same requests from a logged-in device do go through.
	let now = version;
	for (const change of changes) {
		const answer = await post(live, { ...change, version: now }, { cookie });
		expect([change.item, answer.status]).toEqual([change.item, 200]);
		now = ((await answer.json()) as ModelSettings).version;
	}
	expect(trials()).toEqual(['claude-fable-9', 'claude-haiku-9']);
	expect(text(live)).toBe('# mine\n[models]\n# keep\nfable = "claude-fable-9"\n\n[uses]\nclaude-fallback = "claude-haiku-9"\n');
}, 60_000);

test('a malformed request or a bad name runs no client and leaves the file alone', async () => {
	setModels(live, FILE);
	const { version } = await settings();
	const before = trials().length;
	for (const body of [null, [], {}, { item: 'models.opus', model: 'claude-x' }, { item: 'models.opus', model: 5, version }, { item: 'routes.backend', model: 'opus low', version }, { item: '--help', model: 'x', version }, { item: 'models.opus', model: 'claude-x', version: '--help' }]) {
		expect((await post(live, body, { cookie })).status).toBe(400);
	}
	for (const model of ['', ' ', 'opus 9', '-h', '--expect', 'claude-"x"', 'claude-x\ny = 1', 'claude-\u0000', 'gpt-9-sol']) {
		const answer = await post(live, { item: 'models.opus', model, version }, { cookie });
		expect([model, answer.status, (await answer.json()).code]).toEqual([model, 409, 'invalid']);
	}
	expect(trials().length).toBe(before);
	expect(text(live)).toBe(FILE);
}, 60_000);

test('a service whose PATH has none of the clients finds each where its installer puts it', async () => {
	// As on a host: Bun installs codex in ~/.bun/bin, the others put themselves in ~/.local/bin. The
	// board uses its own default command, `uv run … model_config.py`, not one given by the test.
	const dir = mkdtempSync(join(tmpdir(), 'lat-board-model-installed-'));
	// The test's own host commands run with `bun`, found alone here: beside it may be a real codex.
	symlinkSync(process.execPath, join(dir, 'bun'));
	const fixture = await startFixture({
		env: {
			PATH: `${dir}:${dirname(NODE)}:/usr/local/bin:/usr/bin:/bin`,
			LAT_BOARD_MODEL_CONFIG_COMMAND: '',
			LAT_BOARD_LAT_DIR: join(import.meta.dir, '../../../skills/local/lat'),
			UV_PYTHON: uvPython()
		}
	});
	try {
		const home = join(fixture.dir, 'home');
		fakeModelClient(join(home, '.bun/bin'), 'codex', dir);
		for (const client of ['claude', 'agy'] as const) fakeModelClient(join(home, '.local/bin'), client, dir);
		mkdirSync(join(home, '.local/bin'), { recursive: true });
		symlinkSync(Bun.which('uv')!, join(home, '.local/bin/uv'));
		const as = await fixture.login();
		const first = await fixture.fetch(PATH, { cookie: as });
		expect(first.status).toBe(200);
		let { version } = (await first.json()) as ModelSettings;
		for (const [item, model] of [
			['models.sol', 'gpt-9-sol'],
			['uses.review-codex', 'gpt-9-sol'],
			['models.opus', 'claude-opus-9'],
			['uses.ui-copy', 'gemini-4-neon-high']
		]) {
			const answer = await post(fixture, { item, model, version }, { cookie: as });
			const body = await answer.json();
			expect([item, answer.status, body.message]).toEqual([item, 200, undefined]);
			version = body.version;
		}
		// Listed ones are not tried; Claude has no list.
		expect(jsonLines(join(dir, 'model-trials.jsonl'))).toEqual([{ client: 'claude', model: 'claude-opus-9' }]);
	} finally {
		await fixture.cleanup();
		rmSync(dir, { recursive: true, force: true });
	}
}, 60_000);
