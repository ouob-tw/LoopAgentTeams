// The board's copy of the host's model settings (model-config.ts), read by the real `model_config.py`
// on a home of its own: read again only when a file changed, the last good one kept when a read
// fails, and the models of the host's file added to every menu. A wrapper counts the reads and can
// make them fail. No server, no real client.
import { afterAll, afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_MODEL_OPTIONS } from '../../src/lib/board/models.ts';
import { loadConfig } from '../../src/lib/server/config.ts';
import { changeModel, modelFor, modelOptionsNow, modelSettingsNow, reviewModels } from '../../src/lib/server/model-config.ts';
import { tidy } from '../../src/lib/server/voice.ts';
import { modelConfigEnv, NODE } from '../harness.ts';

const homes: string[] = [];
let spy: ReturnType<typeof spyOn>;
beforeEach(() => void (spy = spyOn(console, 'error').mockImplementation(() => {})));
afterEach(() => spy.mockRestore());
afterAll(() => homes.forEach((home) => rmSync(home, { recursive: true, force: true })));

function setUp(extra: Record<string, string> = {}) {
	const home = mkdtempSync(join(tmpdir(), 'lat-board-model-config-'));
	homes.push(home);
	mkdirSync(join(home, '.config/lat'), { recursive: true });
	const file = join(home, '.config/lat/models.toml');
	const real = JSON.parse(modelConfigEnv(home).LAT_BOARD_MODEL_CONFIG_COMMAND) as string[];
	const wrapper = join(home, 'read.sh');
	writeFileSync(wrapper, `#!/bin/sh\necho x >> "${home}/reads"\n[ -e "${home}/broken" ] && { echo 'no python here' >&2; exit 1; }\nexec "$@"\n`, { mode: 0o755 });
	const clock = { now: Date.parse('2026-12-25T00:00:00Z') };
	const config = { ...loadConfig({ LAT_BOARD_STATE_DIR: home, LAT_BOARD_MODEL_CONFIG_COMMAND: JSON.stringify([wrapper, ...real]), ...extra }), now: () => clock.now };
	return {
		home,
		config,
		clock,
		write: (text: string) => writeFileSync(file, text),
		remove: () => rmSync(file),
		fail: (on: boolean) => (on ? writeFileSync(join(home, 'broken'), '') : rmSync(join(home, 'broken'))),
		reads: () => (existsSync(join(home, 'reads')) ? readFileSync(join(home, 'reads'), 'utf8').length / 2 : 0)
	};
}

test('without a settings file every use has the model it had before, and the menus are the built-in ones', async () => {
	const { config } = setUp();
	expect(await modelFor(config, 'voice-tidy')).toEqual({ ok: true, model: 'gpt-6-luna' });
	expect(await modelFor(config, 'translate')).toEqual({ ok: true, model: 'gpt-6-luna' });
	expect(await modelFor(config, 'claude-fallback')).toEqual({ ok: true, model: 'claude-haiku-5-5' });
	expect(await reviewModels(config)).toEqual({ claude: 'claude-opus-5-6', codex: 'gpt-6.1-sol' });
	expect(await modelOptionsNow(config)).toEqual({ options: DEFAULT_MODEL_OPTIONS, notice: null });
});

test('a changed file counts from the next use, and an unchanged one is not read again', async () => {
	const { config, write, remove, reads } = setUp();
	await modelFor(config, 'translate');
	const before = reads();
	for (let i = 0; i < 3; i++) await modelFor(config, 'translate');
	expect(reads()).toBe(before);
	write('[uses]\ntranslate = "gpt-9-luna"\nreview-claude = "claude-opus-9"\n');
	expect(await Promise.all([modelFor(config, 'translate'), modelFor(config, 'translate')])).toEqual([
		{ ok: true, model: 'gpt-9-luna' },
		{ ok: true, model: 'gpt-9-luna' }
	]);
	expect(reads()).toBe(before + 1);
	expect(await reviewModels(config)).toEqual({ claude: 'claude-opus-9', codex: 'gpt-6.1-sol' });
	remove();
	expect(await modelFor(config, 'translate')).toEqual({ ok: true, model: 'gpt-6-luna' });
});

test('a failed read keeps the last good settings with a notice, and is tried again after 30 seconds', async () => {
	const { config, clock, write, fail, reads } = setUp();
	write('[models]\nopus = "claude-opus-9"\n[uses]\ntranslate = "gpt-9-luna"\n');
	await modelFor(config, 'translate');
	fail(true);
	write('[uses]\ntranslate = "gpt-10-luna"\n');
	expect(await modelFor(config, 'translate')).toEqual({ ok: true, model: 'gpt-9-luna' });
	const { options, notice } = await modelOptionsNow(config);
	expect(options.claude.models).toContain('claude-opus-9');
	expect(notice).toBe('無法讀取模型設定，沿用上次的結果（no python here）');
	const before = reads();
	fail(false);
	clock.now += 29_000;
	expect(await modelFor(config, 'translate')).toEqual({ ok: true, model: 'gpt-9-luna' });
	expect(reads()).toBe(before);
	clock.now += 1_000;
	expect(await modelFor(config, 'translate')).toEqual({ ok: true, model: 'gpt-10-luna' });
	expect((await modelOptionsNow(config)).notice).toBeNull();
});

test('never read: a fixed use says why instead of guessing, and no client runs; the menus keep the built-in list', async () => {
	const { home, config, fail } = setUp({ LAT_BOARD_HAIKU_COMMAND: JSON.stringify([NODE, '-e', 'process.exit(1)']) });
	fail(true);
	const reason = '無法讀取模型設定：no python here';
	expect(await modelFor(config, 'translate')).toEqual({ ok: false, reason });
	expect(await reviewModels(config)).toEqual({ failure: reason });
	config.tidyCommand = ['touch', join(home, 'codex-ran')];
	expect(await tidy(config, '整理這段')).toEqual({ ok: false, reason, by: 'Codex' });
	expect(existsSync(join(home, 'codex-ran'))).toBe(false);
	expect(await modelOptionsNow(config)).toEqual({ options: DEFAULT_MODEL_OPTIONS, notice: '無法讀取模型設定，選單可能缺少自訂的模型（no python here）' });
});

test("the host's models join their own client's menu once, agy's without the effort; a broken file is said", async () => {
	const { config, write } = setUp({ LAT_BOARD_MODEL_OPTIONS: '{"codex":{"models":["gpt-only"]}}' });
	write('[models]\nopus = "claude-opus-9"\nsonnet = "claude-opus-9"\nfable = "claude-fable-5-2"\nsol = "gpt-9-sol"\n[uses]\nui-copy = "gemini-9-high"\nagy-advisor = "gemini-9-low"\ndecision-model = "liquid/d9"\n');
	const { options, notice } = await modelOptionsNow(config);
	expect(options.claude.models).toEqual([...DEFAULT_MODEL_OPTIONS.claude.models, 'claude-opus-9']);
	expect(options.codex.models).toEqual(['gpt-only', 'gpt-9-sol']);
	expect(options.agy.models).toEqual([...DEFAULT_MODEL_OPTIONS.agy.models, 'gemini-9']);
	expect(notice).toBeNull();
	write('[models]\nopus = \n');
	const broken = await modelOptionsNow(config);
	expect(broken.notice).toContain('第 2 行語法錯誤');
	expect(broken.options).toEqual(options);
});

test('the settings page: each item with its default, and a model the environment gives the fallback is said', async () => {
	const { config, write, fail } = setUp({ LAT_BOARD_HAIKU_COMMAND: '["claude","--model=claude-haiku-7"]' });
	fail(true);
	expect(await modelSettingsNow(config)).toEqual({ ok: false, reason: 'no python here' });
	expect(await changeModel(config, { item: 'models.opus', model: null, version: 'absent' })).toEqual({ ok: false, refusal: { code: 'failed', message: 'no python here' } });
	fail(false);
	write('[models]\nopus = "claude-opus-9"\n[uses]\nclaude-fallback = "claude-haiku-9"\n');
	const fresh = { ...config };
	const answer = await modelSettingsNow(fresh);
	if (!answer.ok) throw new Error(answer.reason);
	const { settings } = answer;
	expect(settings.models.find(({ item }) => item === 'models.opus')).toEqual({ item: 'models.opus', label: 'opus', client: 'claude', model: 'claude-opus-9', default: 'claude-opus-5-6', overridden: true, fixedBy: null });
	expect(settings.uses).toHaveLength(8);
	expect(settings.uses.filter(({ fixedBy }) => fixedBy).map(({ item, fixedBy }) => [item, fixedBy])).toEqual([['uses.claude-fallback', { name: 'LAT_BOARD_HAIKU_COMMAND', model: 'claude-haiku-7' }]]);
	// Every item's own model and default are in its client's menu.
	for (const { client, model, default: usual } of [...settings.models, ...settings.uses]) expect(settings.options[client]).toEqual(expect.arrayContaining([model, usual]));
	// A read that fails later keeps what was read, and says so.
	fail(true);
	write('[models]\n');
	const kept = await modelSettingsNow(fresh);
	expect(kept.ok && [kept.settings.models[1].model, kept.settings.notices]).toEqual(['claude-opus-9', ['無法讀取模型設定，沿用上次的結果（no python here）']]);
});

test('saved but not read again: said so, instead of showing the settings from before as the saved ones', async () => {
	const { home, config } = setUp();
	await modelSettingsNow(config);
	// Saves, then can no longer be read.
	const wrapper = join(home, 'save.sh');
	writeFileSync(wrapper, `#!/bin/sh\n[ "$1" = show ] && { echo 'no python here' >&2; exit 1; }\necho '[uses]' > "${home}/.config/lat/models.toml"\necho '{"ok": true}'\n`, { mode: 0o755 });
	config.modelConfigCommand = [wrapper];
	expect(await changeModel(config, { item: 'models.opus', model: 'claude-opus-9', version: 'absent' })).toEqual({ ok: false, refusal: { code: 'unread', message: 'no python here' } });
});
