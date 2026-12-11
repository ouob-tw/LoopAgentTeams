// A reply's translation showing sentence by sentence while Codex writes it, in a real browser:
// headless Chrome over its DevTools protocol, on the built board with a fake Codex that sends its
// translation in pieces some time apart. Until the first sentence is complete the English shows
// with 翻譯中; from then on the complete sentences show in its place, never half a sentence or a
// marker, with 翻譯中 kept until the translation is done; another request for the same reply is told
// the same progress. At a computer's and a phone's width nothing overlaps or scrolls sideways.
// With LAT_BOARD_SHOTS set, each stage is saved as a screenshot. Skipped when the host has no Chrome.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { NODE, startFixture, type Fixture } from '../harness.ts';
import { CHROME, launchChrome, shot, type Browser, type Tab } from '../browser.ts';

const ROOT = join(import.meta.dir, '../..');
const codexDir = mkdtempSync(join(tmpdir(), 'lat-board-codex-'));
const SCREEN = `document.querySelector('.detail [data-block="transcript"]')?.innerText ?? ''`;
const FITS = `document.documentElement.scrollWidth <= window.innerWidth`;
/** Two inline codes: Codex sees them as ⟦0⟧ and ⟦1⟧. */
const english = (tag: string) =>
	`I fixed the flicker in the ${tag} list. The cause was in \`ItemContent.svelte\` on every update.\n\n- Kept the text in a store.\n- Ran \`bun test\` and all pass.\n\nTell me if you want a pull request.`;
/** What the fake Codex writes, piece by piece: sentences and markers cut anywhere. */
const DELTAS = [
	'<reply id="1">我修好了清單',
	'閃爍的問題。原因在 ⟦',
	'0⟧，每次更新都會',
	'重畫。\n\n- 把文字存在',
	' store 裡。\n- 執行了 ⟦1⟧，全部',
	'通過。\n\n如果需要 pull request 請告訴我。</reply>'
];
const DELAY_MS = 1200;
/** What shows after each new complete sentence, and at the end. */
const STAGES = [
	'我修好了清單閃爍的問題。',
	'我修好了清單閃爍的問題。原因在 ItemContent.svelte，每次更新都會重畫。',
	'我修好了清單閃爍的問題。原因在 ItemContent.svelte，每次更新都會重畫。\n\n把文字存在 store 裡。'
];
const FINAL = '如果需要 pull request 請告訴我。';

const line = (kind: string, text: string) => JSON.stringify({ kind, time: '2026-10-21T01:00:00Z', text }) + '\n';
/** The reply's item: the newest, listed first. */
const REPLY = `document.querySelector('.detail [data-block="transcript"] li.said')`;
const SWITCH = `document.querySelector('.detail button.translate')`;
/** How the reply looks now: its text, whether 翻譯中 shows, whether the English shows, and whether
 *  its text sits below its header line without overlapping. */
const LOOK = `(() => {
	const li = ${REPLY};
	const texts = [...li.querySelectorAll('.text')];
	const meta = li.querySelector('.meta').getBoundingClientRect();
	return {
		status: li.dataset.translation,
		text: texts.map((text) => text.innerText).join('\\n'),
		translating: li.querySelector('.meta').innerText.includes('翻譯中'),
		english: li.innerText.includes('I fixed the flicker'),
		below: texts.every((text) => text.getBoundingClientRect().top >= meta.bottom - 1),
		fits: ${FITS}
	};
})()`;
type Look = { status: string; text: string; translating: boolean; english: boolean; below: boolean; fits: boolean };

let fixture: Fixture;
let cookie: string;
let browser: Browser | undefined;
let tab: Tab;
let luna: ReturnType<Fixture['bound']>;
let record: string;

beforeAll(async () => {
	if (!CHROME) return;
	writeFileSync(join(codexDir, 'codex.json'), JSON.stringify({ deltas: DELTAS, deltaDelayMs: DELAY_MS }));
	fixture = await startFixture({
		env: { LAT_BOARD_TRANSLATE_COMMAND: JSON.stringify([NODE, join(ROOT, 'tests/fake-codex.mjs'), codexDir]) }
	});
	cookie = await fixture.login('translate-stream-page');
	luna = fixture.bound('alpha', 'luna');
	fixture.list([luna]);
	mkdirSync(join(fixture.dir, 'transcripts'), { recursive: true });
	record = join(fixture.dir, 'transcripts', `${luna.session_id}.jsonl`);
	writeFileSync(record, line('user', 'Please look at why the list flickers.'));
	await fixture.refresh(cookie);
}, 30_000);

afterAll(async () => {
	await browser?.close();
	await fixture?.cleanup();
	rmSync(codexDir, { recursive: true, force: true });
});

/** The ndjson lines another request for the same text gets, as they come. */
async function otherRequest(text: string): Promise<object[]> {
	const response = await fixture.fetch('/api/translate', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ texts: [text] }), cookie });
	return (await response.text()).trim().split('\n').map((line) => JSON.parse(line));
}

for (const [width, name] of [[1280, 'desktop'], [390, 'phone']] as const) {
	test.skipIf(!CHROME)(`at ${width} wide the translation shows sentence by sentence in place of the English, with 翻譯中 until done; another request gets the same progress`, async () => {
		await browser?.close();
		browser = await launchChrome({ screen: SCREEN });
		tab = browser.tab;
		const [cookieName, value] = cookie.split('=');
		await tab.send('Network.setCookie', { name: cookieName, value, url: fixture.url });
		await tab.send('Emulation.setDeviceMetricsOverride', { width, height: 844, deviceScaleFactor: 1, mobile: width < 761 });
		// A new reply for each width, so neither is already translated.
		const text = english(name);
		appendFileSync(record, line('assistant', text));
		await tab.navigate(`${fixture.url}/?controller=${luna.session_id}`);
		await tab.until(`${REPLY}?.innerText.includes('${name} list')`, "the controller's conversation");
		await tab.eval(`${SWITCH}.click()`);

		await tab.until(`${REPLY}?.dataset.translation === 'pending'`, 'the reply being translated');
		const looks: Look[] = [await tab.eval<Look>(LOOK)];
		await shot(tab, `${name}-0-english`, { box: '.detail li.said' });
		let other: Promise<object[]> | undefined;
		for (const [index, stage] of STAGES.entries()) {
			await tab.until(`${REPLY}.querySelector('[data-partial]')?.innerText === ${JSON.stringify(stage)}`, `stage ${index + 1}`, 10_000);
			looks.push(await tab.eval<Look>(LOOK));
			await shot(tab, `${name}-${index + 1}-partial`, { box: '.detail li.said' });
			// Another page asking for it now is told where it stands, then the rest.
			if (index === 0) other = otherRequest(text);
		}
		await tab.until(`${REPLY}.dataset.translation === 'done'`, 'the translation done', 10_000);
		looks.push(await tab.eval<Look>(LOOK));
		await shot(tab, `${name}-4-done`, { box: '.detail li.said' });

		// The English until the first sentence; then only Chinese, 翻譯中 until done.
		expect(looks[0]).toMatchObject({ status: 'pending', translating: true, english: true });
		for (const look of looks.slice(1, -1)) expect(look).toMatchObject({ status: 'pending', translating: true, english: false });
		expect(looks.at(-1)).toMatchObject({ status: 'done', translating: false, english: false });
		expect(looks.at(-1)!.text).toContain(FINAL);
		for (const look of looks) {
			expect(look.text).not.toContain('⟦');
			expect(look).toMatchObject({ below: true, fits: true });
		}
		// The code shows as written.
		expect(await tab.eval<string[]>(`[...${REPLY}.querySelectorAll('.text code')].map((code) => code.textContent)`)).toEqual(['ItemContent.svelte', 'bun test']);
		// 看原文 as before.
		await tab.eval(`[...${REPLY}.querySelectorAll('button')].find((b) => b.innerText === '看原文').click()`);
		await tab.until(`${REPLY}.querySelector('.original')?.innerText.includes('I fixed the flicker')`, 'the original under the translation');

		const got = (await other!) as { partial?: string; text?: string }[];
		expect(got[0].partial).toBe('我修好了清單閃爍的問題。');
		expect(got.filter((line) => line.partial).length).toBeGreaterThanOrEqual(2);
		expect(got.at(-1)!.text).toContain(FINAL);
	}, 60_000);
}
