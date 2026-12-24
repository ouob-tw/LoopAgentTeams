// Runs the real board (the build-test/ build) on made-up data and, with --css, applies that file as
// the board's user.css, so a style change can be looked at in a browser before anyone installs it.
// Everything lives in a temporary folder and a port of its own: the live board (7100), its state and
// its login are not touched. See "看板示意" in README.md.
//
//   bun run build:test && bun run demo --css ./proposed.css [--port 7110] [--host 0.0.0.0]
//
// Keeps running until Ctrl-C or SIGTERM, then deletes the temporary folder.
//
// dev-site.sh also starts it, inside a sandbox, with `--dev-site <commit> --login-hosts <host,…>` (#1042):
// the site is then reached by its own login link only, and the 資源 tab reads a made-up host.
import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { tmpdir } from 'node:os';
import { mkdtempSync, rmSync } from 'node:fs';
import { renderUnicodeCompact } from 'uqr';
import { otpauthUrl } from '../src/lib/server/totp.ts';
import { DAY, PASSWORD, question, startFixture, TOTP_SECRET } from '../tests/harness.ts';
import { FAKE_CPA_KEY, startFakeCpa, usageBody } from '../tests/fake-cpa.ts';
import { withOwner } from '../tests/with-owner.ts';

const ROOT = join(import.meta.dir, '..');

export const DEMO_PORT = 7110;
/** The live board's port. The demo never takes it. */
export const LIVE_PORT = 7100;
/** The demo's login cookie; the live board's is `lat_board_device`, so opening both on one host name keeps both logins. */
export const DEMO_COOKIE = 'lat_board_demo';
const MIN = 60_000;

export interface DemoArgs {
	css: string | null;
	port: number;
	host: string;
	/** The commit a `dev` test site shows, and the host names its address is printed with. */
	devSite?: string;
	loginHosts?: string[];
}

/** Reads `--css <file>`, `--port <n>` (0 lets the system pick) and `--host <address>`; throws a message fit to print. */
export function parseDemoArgs(argv: string[], cwd = process.cwd()): DemoArgs {
	const args: DemoArgs = { css: null, port: DEMO_PORT, host: '0.0.0.0' };
	for (let i = 0; i < argv.length; i += 2) {
		const flag = argv[i];
		const value = argv[i + 1];
		if (flag !== '--css' && flag !== '--port' && flag !== '--host' && flag !== '--dev-site' && flag !== '--login-hosts') throw new Error(`unknown argument: ${flag}`);
		if (value === undefined || value.startsWith('--')) throw new Error(`${flag} needs a value`);
		if (flag === '--css') args.css = resolve(cwd, value);
		else if (flag === '--host') args.host = value;
		else if (flag === '--dev-site') args.devSite = value;
		else if (flag === '--login-hosts') args.loginHosts = value.split(',').filter(Boolean);
		else {
			if (!/^\d+$/.test(value) || Number(value) > 65535) throw new Error(`--port must be 0-65535, got ${value}`);
			args.port = Number(value);
		}
	}
	if (args.port === LIVE_PORT) throw new Error(`port ${LIVE_PORT} is the live board's; pick another with --port`);
	if (args.css && !(existsSync(args.css) && statSync(args.css).isFile())) throw new Error(`--css file not found: ${args.css}`);
	return args;
}

async function main() {
	let args: DemoArgs;
	try {
		args = parseDemoArgs(process.argv.slice(2));
	} catch (error) {
		console.error(`demo: ${(error as Error).message}\nusage: bun run demo [--css <file>] [--port ${DEMO_PORT}] [--host 0.0.0.0]`);
		process.exit(1);
	}

	// 額度's Codex group: a fake CPA pool, one account in each state, one whose usage cannot be read.
	const start = Date.now();
	const plusUsage = usageBody('plus', { used: 12, seconds: 18_000, resetAt: start + 4 * 60 * MIN }, { used: 18, seconds: 604_800, resetAt: start + 6 * DAY });
	const cpa = await startFakeCpa([
		{ authIndex: 'a', email: 'pool-plus@example.com', plan: 'plus', status: 'active', disabled: false, unavailable: false, usage: { body: plusUsage } },
		{ authIndex: 'b', email: 'pool-prolite@example.com', plan: 'prolite', status: 'active', disabled: false, unavailable: false, usage: { body: usageBody('prolite', { used: 76, seconds: 604_800, resetAt: start + DAY }) } },
		{ authIndex: 'c', email: 'cooling@example.com', plan: 'plus', status: 'active', disabled: false, unavailable: true, quotaBlocked: true, usage: { body: usageBody('plus', { used: 100, seconds: 18_000, resetAt: start + 90 * MIN }, { used: 64, seconds: 604_800, resetAt: start + 3 * DAY }) } },
		{ authIndex: 'd', email: 'disabled@example.com', plan: 'pro', status: 'disabled', disabled: true, unavailable: false, usage: { status: 401, body: {} } },
		{ authIndex: 'e', email: 'unreadable@example.com', plan: 'plus', usage: { status: 500, body: {} } }
	]);

	// A test site's 資源 tab must not list the host's real processes and disks.
	const proc = args.devSite ? mkdtempSync(join(tmpdir(), 'lat-board-demo-proc-')) : null;
	if (proc) {
		writeFileSync(join(proc, 'stat'), 'cpu  100 0 0 900 0 0 0 0\ncpu0 100 0 0 900 0 0 0 0\n');
		writeFileSync(join(proc, 'loadavg'), '0.10 0.10 0.10 1/1 1\n');
		writeFileSync(join(proc, 'meminfo'), 'MemTotal: 8388608 kB\nMemAvailable: 6291456 kB\n');
		mkdirSync(join(proc, 'self'));
		writeFileSync(join(proc, 'self/mounts'), '');
		writeFileSync(join(proc, 'statfs.json'), '{}');
	}

	const loginKey = randomBytes(32).toString('base64url');

	// Made-up data only, opened from other machines: any address may connect, unlike the real board.
	const fixture = await startFixture({
		port: args.port,
		cpa: { url: cpa.url, key: FAKE_CPA_KEY },
		// A test site is reached from the user's devices: the password the demo and the tests share
		// (this repository is public) must not open it.
		...(args.devSite ? { password: randomUUID() } : {}),
		env: {
			HOST: args.host, LAT_BOARD_QUOTA_SECONDS: '30', LAT_BOARD_COOKIE_NAME: DEMO_COOKIE, LAT_BOARD_ALLOWED_SOURCES: '0.0.0.0/0, ::/0',
			...(proc
				? {
						LAT_BOARD_PROC_ROOT: proc,
						LAT_BOARD_STATFS_FILE: join(proc, 'statfs.json'),
						LAT_BOARD_DEV_SITE_KEY: loginKey,
						NODE_OPTIONS: `--import=${pathToFileURL(join(ROOT, 'scripts/dev-site-login.mjs'))}`
					}
				: {})
		}
	});
	const dir = fixture.dir;
	let asking: ReturnType<typeof Bun.spawn> | undefined;
	let stopping = false;
	const stop = async () => {
		if (stopping) return;
		stopping = true;
		asking?.kill();
		await fixture.cleanup();
		await cpa.close();
		if (proc) rmSync(proc, { recursive: true, force: true });
		process.exit(0);
	};
	process.on('SIGTERM', stop);
	process.on('SIGINT', stop);

	try {
		if (args.css) fixture.userStyle(readFileSync(args.css, 'utf8'));
		const cookie = await fixture.login('demo');
		const now = Date.now();
		const iso = (time: number) => new Date(time).toISOString();

		// Controllers with pending questions and reports.
		const options = (labels: string[]) => labels.map((label, index) => ({ letter: 'ABCD'[index]!, label, impact: index === 0 ? '影響最小，之後容易改回' : '', recommended: index === 0 }));
		const luna = fixture.bound('lat', 'luna', {
			session_id: 's-luna',
			questions: [
				question({ id: 'Q-1', title: '看板按鈕要改成什麼形狀', kind: 'single', options: options(['圓形與膠囊形', '維持小圓角', '只改手機版，桌面版維持現狀；這個選項的文字刻意寫得很長，用來看多行選項在圓角下會不會被切掉']), recommendation: '建議選 A，手機上比較好按。', asked_at: iso(now - 20 * MIN) }),
				question({ id: 'Q-2', title: '要不要順便改設定面板', kind: 'text', context: '設定面板裡有字體大小、主題等控制項。', asked_at: iso(now - 20 * MIN), section_sha256: 'b'.repeat(64) })
			]
		});
		const rana = fixture.bound('shop', 'rana', { session_id: 's-rana', client: 'codex' });
		fixture.list([luna, rana]);
		fixture.setHcom({ agents: [{ name: 'luna', session_id: 's-luna', status: 'active' }, { name: 'rana', session_id: 's-rana', status: 'active' }] });
		const DECIDE = '請決定兩件事。\n\nDECIDE: Q-1 r1 · 看板按鈕要改成什麼形狀；Q-2 r1 · 要不要順便改設定面板';
		fixture.report('s-luna', { tag: 'DECIDE', summary: '等你決定按鈕形狀', message: DECIDE, hcom_name: 'luna', workspace: luna.workspace, time: iso(now - 20 * MIN) });
		fixture.report('s-luna', { tag: 'DONE', summary: '交付 #303 下拉選單樣式', message: '已合併到 dev，測試全過。', hcom_name: 'luna', workspace: luna.workspace, time: iso(now - 3 * 60 * MIN), final: true });
		fixture.report('s-rana', { tag: 'HELP', summary: '登入被風控擋下，需要你處理', message: '網站要求簡訊驗證，我沒辦法自己完成。', hcom_name: 'rana', workspace: rana.workspace, time: iso(now - 50 * MIN) });
		fixture.report('s-rana', { tag: 'DONE', summary: '商品頁改版完成', message: '改好了，請看預覽。', hcom_name: 'rana', workspace: rana.workspace, time: iso(now - DAY), final: true });

		// Herdr agents, their tabs and conversations.
		const herdrAgent = (session: string, workspace: string, client: string, status: string, cwd: string) => ({
			agent: client, agent_session: { kind: 'id', value: session }, agent_status: status, cwd, pane_id: `${workspace}:p-${session}`, tab_id: `${workspace}:t-${session}`, workspace_id: workspace
		});
		const agents = [
			herdrAgent('s-luna', 'wA', 'claude', 'done', luna.workspace),
			herdrAgent('s-plain', 'wA', 'codex', 'working', '/home/someone/projects/board'),
			herdrAgent('s-ask', 'wA', 'claude', 'blocked', '/home/someone/projects/board'),
			herdrAgent('s-rana', 'wB', 'codex', 'blocked', rana.workspace),
			herdrAgent('s-idle', 'wB', 'claude', 'idle', '/home/someone/projects/shop')
		];
		const labels: Record<string, string> = { 's-luna': 'luna 主控', 's-plain': '實作 #304', 's-ask': '問問題的 Agent', 's-rana': 'rana 商店', 's-idle': '閒置中' };
		const herdrFile = join(dir, 'herdr.json');
		const herdr = {
			agents,
			workspaces: [{ workspace_id: 'wA', number: 1, label: 'LoopAgentTeams' }, { workspace_id: 'wB', number: 2, label: '商店' }],
			panes: agents.map((agent) => ({ pane_id: agent.pane_id, workspace_id: agent.workspace_id, cwd: agent.cwd, tab_id: agent.tab_id })),
			tabs: agents.map((agent) => ({ tab_id: agent.tab_id, workspace_id: agent.workspace_id, label: labels[agent.agent_session.value] }))
		};
		writeFileSync(herdrFile, JSON.stringify(herdr));
		mkdirSync(join(dir, 'transcripts'), { recursive: true });
		const talk = (session: string, lines: [string, string][]) =>
			writeFileSync(join(dir, 'transcripts', `${session}.jsonl`), lines.map(([kind, text], index) => JSON.stringify({ kind, text, time: iso(now - (lines.length - index) * 2 * MIN) }) + '\n').join(''));
		talk('s-luna', [['user', '看一下 #305 的進度'], ['assistant', '#305 還在等 #304 合併。'], ['assistant', DECIDE]]);
		talk('s-plain', [['user', '幫我看一下測試'], ['assistant', '測試都過了。\n\n```\nbun test  1203 pass  0 fail\n```\n\n改動的檔案：`board/src/app.css`、`board/src/lib/components/CommandLine.svelte`。'], ['user', '好，繼續']]);
		talk('s-ask', [['user', '問我幾個問題']]);
		talk('s-rana', [['user', '登入商店後台'], ['assistant', '網站要求簡訊驗證，我沒辦法自己完成。']]);
		talk('s-idle', [['user', '先停在這裡']]);
		for (const session of ['s-old1', 's-old2']) talk(session, [['user', '做完這張票'], ['assistant', '做完了。']]);

		// pd: requests waiting for approval, from luna (pd vouched for it), rana (it did not) and one
		// that only names itself, the first two made by a `pd run` in their conversations, so 查看對話
		// has a step to find; their clocks run on as pd's do.
		const step = (session: string, ago: number, name: string, detail: string) =>
			appendFileSync(join(dir, 'transcripts', `${session}.jsonl`), JSON.stringify({ kind: 'tool', time: iso(now - ago), name, label: '執行指令', detail, error: false }) + '\n');
		step('s-luna', 100_000, 'Bash', 'ls /tmp/scratch');
		step('s-luna', 90_000, 'Bash', 'pd run --item npm-s1 -- python3 /tmp/scratch/npm_login.py');
		step('s-rana', 60_000, 'exec', 'pd …');
		const caller = (name: string, client: string, verified: boolean) => ({
			name, client, group: null, orchestrator: true, source: 'auto', pid: verified ? 4242 : null, start_time: verified ? 98765 : null, program: verified ? client : null, verified, notice: '程序樹查證，非防竄改'
		});
		const pdRequest = (id: number, waiting: number, item: string, argv: string[], extra: Record<string, unknown>) => ({
			id, waiting, remaining: 900 - waiting, item, item_id: `demo-${id}`, fields: ['username', 'password'], argv, cwd: '/home/someone/projects/board', ...extra
		});
		const pdFile = join(dir, 'pd.json');
		writeFileSync(pdFile, JSON.stringify({ pending: [
			pdRequest(3, 90, 'npm s1', ['python3', '/tmp/scratch/npm_login.py'], { caller: 'luna', caller_info: caller('luna', 'claude', true) }),
			pdRequest(4, 60, 'GitHub token', ['gh', 'api', 'user', '--jq', '.login'], { caller: 'rana', caller_info: caller('rana', 'codex', false) }),
			pdRequest(5, 10, 'Cloudflare API key', ['curl', '-H', 'Authorization'], { caller: 'codex' })
		] }));
		setInterval(() => {
			try {
				const state = JSON.parse(readFileSync(pdFile, 'utf8'));
				for (const request of state.pending ?? []) {
					request.waiting += 5;
					if (typeof request.remaining === 'number') request.remaining = Math.max(0, request.remaining - 5);
				}
				writeFileSync(pdFile, JSON.stringify(state));
			} catch {
				// Removed or being rewritten: the next tick tries again.
			}
		}, 5_000);

		// 額度: claude-swap; Codex's from the fake CPA above.
		const usageWindow = (pct: number, resetsAt: number) => ({ pct, resetsAt: iso(resetsAt).replace('Z', '+00:00') });
		writeFileSync(join(dir, 'cswap.json'), JSON.stringify({ output: {
			schemaVersion: 1, activeAccountNumber: 2, cachedOnly: true, generatedAt: iso(now),
			accounts: [
				{ number: 1, email: 'spare@example.com', active: false, usageStatus: 'unavailable', usage: null, lastGoodUsage: { fiveHour: usageWindow(70, now - MIN), sevenDay: usageWindow(30, now + 2 * DAY) }, lastGoodFetchedAt: iso(now - 20 * MIN), plan: { id: 'pro', label: 'Pro', multiplier: 1, observedAt: iso(now - 3 * DAY) } },
				{ number: 2, email: 'main-account@example.com', active: true, usageStatus: 'ok', usage: { fiveHour: usageWindow(40, now + 60 * MIN), sevenDay: usageWindow(85, now + 3 * DAY), scoped: [{ name: 'Fable', ...usageWindow(96, now + 2 * DAY) }] }, usageFetchedAt: iso(now - MIN), plan: { id: 'max_5x', label: 'Max 5x', multiplier: 5, observedAt: iso(now - 10 * MIN) } }
			]
		} }));

		await fixture.refresh(cookie);

		// A board ask from s-ask, waiting a day: the real hook, in the background.
		// It waits a day for an answer: it must not outlive a killed demo. TERM, which uv passes on.
		const [command, commandArgs] = withOwner(['uv', 'run', '--no-project', 'python', join(ROOT, 'hooks/board-ask.py'), 'hook'], 'TERM');
		asking = Bun.spawn([command, ...commandArgs], {
			stdin: new TextEncoder().encode(JSON.stringify({ session_id: 's-ask', cwd: '/home/someone/projects/board', hook_event_name: 'PreToolUse', tool_name: 'AskUserQuestion', tool_use_id: 'toolu_1', tool_input: { questions: [
				{ question: '輸入框要不要也改成膠囊形？', header: '輸入框', multiSelect: false, options: [{ label: '維持小圓角', description: '多行文字不會被切到。' }, { label: '改成膠囊形', description: '單行時比較一致，但多行時兩端會很圓。' }] },
				{ question: '哪些畫面要先改？', header: '範圍', multiSelect: true, options: [{ label: '總覽', description: '' }, { label: '設定', description: '' }, { label: '額度', description: '' }] }
			] } })),
			stdout: 'ignore', stderr: 'ignore',
			// The server's environment (temporary HOME and Herdr config) so the hook never reaches the host's bindings; `false` as the helper means "s-ask is no controller" without asking anyone.
			env: { ...fixture.serverEnv(), LAT_BOARD_HELPER_COMMAND: JSON.stringify(['false']), LAT_BOARD_ASKS_DIR: join(dir, 'board-asks'), HERDR_PANE_ID: 'wA:p-s-ask', LAT_BOARD_ASK_WAIT_SECONDS: '86400' }
		});

		// Closed agents: known to Herdr first, then stopped.
		const old = ['s-old1', 's-old2'].map((session) => herdrAgent(session, 'wA', 'claude', 'idle', '/home/someone/projects/board'));
		const oldLabels = ['舊票 #290', '舊票 #288'];
		writeFileSync(herdrFile, JSON.stringify({
			...herdr,
			agents: [...herdr.agents, ...old],
			panes: [...herdr.panes, ...old.map((agent) => ({ pane_id: agent.pane_id, workspace_id: 'wA', cwd: agent.cwd, tab_id: agent.tab_id }))],
			tabs: [...herdr.tabs, ...old.map((agent, index) => ({ tab_id: agent.tab_id, workspace_id: 'wA', label: oldLabels[index] }))]
		}));
		await fixture.refresh(cookie);
		writeFileSync(herdrFile, JSON.stringify(herdr));
		let id = 100;
		for (const [session, name, ago] of [['s-old1', 'kato', 60 * MIN], ['s-old2', 'mira', 26 * 60 * MIN]] as const)
			appendFileSync(join(dir, 'hcom-events.jsonl'), JSON.stringify({ data: { action: 'stopped', by: 'cli', reason: 'killed', snapshot: { name, session_id: session, tool: 'claude', directory: '/home/someone/projects/board' } }, id: ++id, instance: name, ts: iso(now - ago), type: 'life' }) + '\n');
		await fixture.refresh(cookie);
	} catch (error) {
		asking?.kill();
		await fixture.cleanup();
		await cpa.close();
		throw error;
	}

	const port = new URL(fixture.url).port;
	if (args.devSite) {
		const hosts = args.loginHosts?.length ? args.loginHosts : ['127.0.0.1'];
		console.log(`DEV SITE READY  ${args.devSite.slice(0, 8)}（測試資料與假的 Agent）`);
		console.log(`看板網址：${hosts.map((host) => `http://${host}:${port}/`).join('  ')}`);
		console.log(`登入連結（本次開站可重複使用，手機和電腦都能用；關站即失效）：http://${hosts[0]}:${port}/dev-login?k=${loginKey}`);
		console.log('關閉：Ctrl-C 或 bash board/scripts/dev-site.sh stop');
		// A site whose server died would keep its port and look open: close it instead.
		let unanswered = 0;
		setInterval(async () => {
			unanswered = await fetch(`${fixture.url}/login`, { signal: AbortSignal.timeout(5_000) }).then(() => 0, () => unanswered + 1);
			if (unanswered < 3 || stopping) return;
			console.error('dev-site: the board server no longer answers; closing the site');
			await stop();
		}, 1_000);
		return;
	}
	// A fixed test secret: an authenticator app that added it once logs in to every demo.
	const totp = otpauthUrl(TOTP_SECRET, 'demo');
	console.log(renderUnicodeCompact(totp, { border: 2 }));
	console.log(`TOTP (test secret, the same for every demo): ${totp}`);
	console.log(`DEMO READY  http://<this host>:${port}/   password: ${PASSWORD}   TOTP secret: ${TOTP_SECRET}`);
	console.log(args.css ? `user.css: ${args.css}` : 'user.css: none (default look)');
	console.log('Open it under a host name you do not use for the live board, or the two logins replace each other (README: 看板示意). Ctrl-C stops it.');
	setInterval(() => {}, 1 << 30);
}

if (import.meta.main) await main();
