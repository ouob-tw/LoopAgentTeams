// Host commands for the board: start the built server, set the login password, list and revoke
// logged-in devices, print what the inbox holds. Runs under Bun, or under Node 22.18+ (22.17 with --experimental-strip-types).
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { renderUnicodeCompact } from 'uqr';
import { loadConfig } from './lib/server/config.ts';
import {
	expired,
	issueTestLogin,
	listDevices,
	revokeDevice,
	TEST_LOGIN_DEFAULT_HOURS,
	TEST_LOGIN_MAX_HOURS,
	type ListedDevice
} from './lib/server/devices.ts';
import { listHerdrAgents } from './lib/server/herdr.ts';
import type { BoardConfig } from './lib/server/config.ts';
import { formatInboxStatus, readInboxStatus } from './lib/server/inbox-status.ts';
import { readLoginSettings, startAdvice } from './lib/server/login-setup.ts';
import { isFileStale, quotaJson, quotaText, readQuotaFile } from './lib/server/quota-file.ts';
import { addResident, listRegistrations, removeResident } from './lib/server/residents.ts';
import { hasPassword, setPassword } from './lib/server/password.ts';
import { deletePasskey, ENROLL_CODE_MINUTES, issueEnrollCode, listPasskeys } from './lib/server/passkeys.ts';
import { clearTotp, hasTotp, matchingStep, newTotpSecret, otpauthUrl, saveTotp } from './lib/server/totp.ts';

const USAGE = `用法：
  start [--host <位址>] [--port <連接埠>]   啟動看板（需先 build）
  password                                  設定或變更登入密碼（輸入兩次）
  totp                                      設定或更換第二道驗證（TOTP）：顯示 QR code，
                                            輸入一次 App 上的六位數字才生效，舊金鑰隨即失效
  totp clear                                清除 TOTP
  passkey code                              產生登記 passkey 用的一次性登記碼（10 分鐘內、用一次）
  passkey list                              列出已登記的 passkey
  passkey delete <passkey ID>               刪除一把 passkey，它從此不能登入
  resident add <設定檔.json>                登記常駐 Agent（欄位：id、name、service、
                                            statusCommand、pauseCommand、resumeCommand，
                                            選填 conversationsCommand、sendCommand、
                                            permissionsCommand、setPermissionCommand）
  resident remove <id>                      移除常駐 Agent
  resident list                             列出常駐 Agent
  devices                                   列出已登入的裝置（含測試裝置）
  revoke <裝置 ID>                          撤銷一台裝置
  test-login [--hours <時數>] [--label <名稱>] [--url <看板網址>]
                                            發一組測試用登入，印出只能用一次的登入網址
                                            （預設 4 小時、上限 24 小時）
  inbox                                     列出待辦與已處理的現況（只讀，不需登入）
  quota [--json]                            列出各帳號剩餘額度（看板最近一次讀到的；只讀，不需登入）`;

const DEFAULT_PORT = '7100';
/** How many tries `totp` gives to type the app's code before it gives up. */
const TOTP_TRIES = 3;

/** What runs the built server: Node when the host has it (the way it has always run), the runtime
 *  running this command otherwise, which is Bun on a host without Node. */
function serverRuntime(): string {
	return 'Bun' in globalThis ? (Bun.which('node') ?? process.execPath) : process.execPath;
}

function option(args: string[], name: string): string | undefined {
	const index = args.indexOf(name);
	return index >= 0 ? args[index + 1] : undefined;
}

/** Read the passwords to set: typed without echo on a terminal, otherwise one per line of input. */
function passwordReader(): (prompt: string) => Promise<string> {
	const stdin = process.stdin;
	if (stdin.isTTY) {
		return (prompt) =>
			new Promise((resolve, reject) => {
				process.stderr.write(prompt);
				let typed = '';
				stdin.setRawMode(true);
				stdin.resume();
				stdin.setEncoding('utf8');
				const finish = (error?: Error) => {
					stdin.off('data', onData);
					stdin.setRawMode(false);
					stdin.pause();
					process.stderr.write('\n');
					if (error) reject(error);
					else resolve(typed);
				};
				const onData = (chunk: string) => {
					for (const char of chunk) {
						if (char === '\r' || char === '\n') return finish();
						if (char === '\u0003') return finish(new Error('已取消，密碼沒有變更。'));
						if (char === '\u007f' || char === '\b') typed = [...typed].slice(0, -1).join('');
						else if (char >= ' ') typed += char;
					}
				};
				stdin.on('data', onData);
			});
	}
	let lines: Promise<string[]> | undefined;
	let next = 0;
	return async () => {
		lines ??= (async () => {
			let text = '';
			for await (const chunk of stdin) text += chunk;
			return text.split(/\r?\n/);
		})();
		return (await lines)[next++] ?? '';
	};
}

/** Read lines typed at the terminal, shown as typed; one per line of input otherwise. */
function lineReader(): { read: (prompt: string) => Promise<string>; close: () => void } {
	if (!process.stdin.isTTY) return { read: passwordReader(), close: () => {} };
	const lines = createInterface({ input: process.stdin, output: process.stderr });
	return { read: (prompt) => lines.question(prompt), close: () => lines.close() };
}

/** Set a new TOTP secret: shown as a QR code and an otpauth:// link, it replaces the old one only
 *  once a code from the app proves the app has it. */
async function setTotp(config: BoardConfig): Promise<number> {
	let replacing = false;
	try {
		replacing = hasTotp(config.stateDir);
	} catch (error) {
		// A damaged secret file is replaced; this command is the way to repair it.
		console.error(`現有的 TOTP 金鑰檔讀不出來（${(error as Error).message}），這次設定會取代它。`);
	}
	const secret = newTotpSecret();
	const url = otpauthUrl(secret, hostname());
	console.log('用手機的驗證器 App（Google Authenticator、Microsoft Authenticator、1Password 等）掃描：\n');
	console.log(renderUnicodeCompact(url, { border: 2 }));
	console.log(`\n不能掃描時，在 App 手動輸入這個網址或金鑰：\n${url}\n金鑰：${secret}`);
	console.log('QR code 與金鑰等同登入的第二道驗證，不要截圖或傳給別人。\n');
	const input = lineReader();
	try {
		for (let tries = 1; tries <= TOTP_TRIES; tries++) {
			const code = await input.read('輸入 App 上現在顯示的六位數字：');
			const now = config.now();
			const step = matchingStep(secret, code, now);
			if (step !== null) {
				saveTotp(config.stateDir, secret, now, step);
				console.log(
					replacing
						? '已更換 TOTP，舊金鑰產生的數字不能再登入；App 裡舊的那一筆可以刪掉。已登入的裝置維持登入。'
						: '已設定 TOTP。登入看板時，輸入密碼後再輸入 App 上的六位數字。'
				);
				return 0;
			}
			console.error(tries < TOTP_TRIES ? '數字不對，請確認 App 裡是剛剛掃描的那一筆，等下一組數字出現再輸入。' : `${TOTP_TRIES} 次都不對，TOTP 沒有變更。`);
		}
		return 1;
	} finally {
		input.close();
	}
}

/** A test device's column in `devices`: its label, when it ends, and whether it is used or over. */
function testColumn(device: ListedDevice, now: number): string {
	const test = device.test!;
	const state = expired(device, now) ? '（已到期）' : device.unused ? '（網址尚未使用）' : '';
	return `測試裝置「${test.label}」到期 ${test.expiresAt}${state}`;
}

/** The agents a test device started that Herdr still runs, one line each, for the host to decide
 *  whether to close them; the board never closes them itself. */
async function runningOwned(config: BoardConfig, device: ListedDevice): Promise<string[]> {
	const owned = device.test?.owned ?? [];
	if (!owned.length) return [];
	const listed = await listHerdrAgents(config);
	if (!listed.ok) return [`  讀不到 Herdr 的清單，無法確認它建立的 ${owned.length} 個 Agent 是否還在執行：${listed.reason}`];
	const running = listed.agents.filter((agent) => agent.sessionId !== null && owned.includes(agent.sessionId));
	if (!running.length) return [];
	return [
		`  它建立的 Agent 仍在執行 ${running.length} 個，看板不會自動關閉，請自行決定是否關閉：`,
		...running.map((agent) => `  ${agent.sessionId}\t${agent.client}\t${agent.workspaceLabel ?? agent.workspace}／${agent.tabPlace?.label ?? agent.title ?? agent.tab}\t${agent.cwd}`)
	];
}

async function main(argv: string[]): Promise<number> {
	const [command, ...args] = argv;
	const config = loadConfig();

	if (command === 'start') {
		// The login page only says the board cannot log in yet; what to run is said here and in the log.
		for (const line of startAdvice(readLoginSettings(config.stateDir), config.passkeySite !== null)) console.log(line);
		// LAT_BOARD_BUILD_DIR names another build, relative to the board directory (the tests run `build-test/`).
		const build = process.env.LAT_BOARD_BUILD_DIR ?? 'build';
		const entry = join(fileURLToPath(new URL('..', import.meta.url)), build, 'index.js');
		if (!existsSync(entry)) {
			console.error(`找不到 ${build}/，請先在 board 目錄執行 build。`);
			return 1;
		}
		const env = {
			...process.env,
			HOST: option(args, '--host') ?? process.env.HOST ?? '0.0.0.0',
			PORT: option(args, '--port') ?? process.env.PORT ?? DEFAULT_PORT
		};
		console.log(`LAT 看板啟動於 http://${env.HOST}:${env.PORT}（只應在內網或私人網路使用）`);
		const server = spawn(serverRuntime(), [entry], { env, stdio: 'inherit' });
		for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => server.kill(signal));
		server.on('exit', (code) => process.exit(code ?? 1));
		return 0;
	}

	if (command === 'password') {
		let changing = true;
		try {
			changing = hasPassword(config.stateDir);
		} catch (error) {
			// A damaged password file is replaced; this command is the way to repair it.
			console.error(`現有的密碼檔讀不出來（${(error as Error).message}），這次設定會取代它。`);
		}
		const read = passwordReader();
		const first = await read(changing ? '新密碼：' : '密碼：');
		if (!first) {
			console.error('密碼不能是空的，密碼沒有變更。');
			return 1;
		}
		if ((await read('再輸入一次：')) !== first) {
			console.error('兩次輸入不一致，密碼沒有變更。');
			return 1;
		}
		setPassword(config.stateDir, first);
		console.log(
			changing
				? '已變更密碼，舊密碼不能再登入。已登入的裝置維持登入；要讓某台登出，用 devices 查 ID 再 revoke。'
				: '已設定密碼。在瀏覽器打開看板、輸入密碼即可登入。'
		);
		return 0;
	}

	if (command === 'totp' && !args.length) return setTotp(config);

	if (command === 'totp' && args[0] === 'clear' && args.length === 1) {
		console.log(
			clearTotp(config.stateDir)
				? '已清除 TOTP。沒有第二道驗證時無法用密碼登入；重新設定：bun run board totp。已登入的裝置維持登入。'
				: '沒有設定 TOTP，沒有變更。'
		);
		return 0;
	}

	if (command === 'passkey' && args[0] === 'code' && args.length === 1) {
		const { code } = issueEnrollCode(config.stateDir, config.now());
		console.log(`登記碼：${code}`);
		console.log(`${ENROLL_CODE_MINUTES} 分鐘內在看板登入頁按「登記 passkey」，輸入密碼與這組登記碼；用過一次或產生新的登記碼後就失效。`);
		if (!config.passkeySite) console.error('注意：看板沒有設定 LAT_BOARD_URL，passkey 目前不能用。');
		return 0;
	}

	if (command === 'passkey' && args[0] === 'list' && args.length === 1) {
		const passkeys = listPasskeys(config.stateDir);
		if (!passkeys.length) console.log('沒有已登記的 passkey。');
		for (const passkey of passkeys) console.log([passkey.id, passkey.createdAt, passkey.lastUsedAt ?? '（還沒用過）', passkey.label].join('\t'));
		return 0;
	}

	if (command === 'passkey' && args[0] === 'delete' && args[1] && args.length === 2) {
		if (!deletePasskey(config.stateDir, args[1])) {
			console.error(`找不到 passkey ${args[1]}。`);
			return 1;
		}
		console.log(`已刪除 passkey ${args[1]}，它不能再登入。用它登入的裝置維持登入；要讓它登出，用 devices 查 ID 再 revoke。`);
		return 0;
	}

	if (command === 'devices') {
		const devices = listDevices(config.stateDir);
		const now = config.now();
		if (!devices.length) console.log('沒有已登入的裝置。');
		for (const device of devices) {
			const state = device.test ? [testColumn(device, now)] : expired(device, now) ? ['（登入已失效，須重新登入）'] : [];
			console.log([device.id, device.pairedAt, device.label, ...state].join('\t'));
			if (device.test && expired(device, now)) for (const line of await runningOwned(config, device)) console.log(line);
		}
		return 0;
	}

	if (command === 'revoke' && args[0]) {
		const device = listDevices(config.stateDir).find((candidate) => candidate.id === args[0]);
		if (!device || !revokeDevice(config.stateDir, args[0])) {
			console.error(`找不到裝置 ${args[0]}。`);
			return 1;
		}
		console.log(`已撤銷裝置 ${args[0]}。`);
		for (const line of await runningOwned(config, device)) console.log(line);
		return 0;
	}

	if (command === 'test-login') {
		const hours = Number(option(args, '--hours') ?? TEST_LOGIN_DEFAULT_HOURS);
		if (!(hours > 0 && hours <= TEST_LOGIN_MAX_HOURS)) {
			console.error(`--hours 要大於 0、最多 ${TEST_LOGIN_MAX_HOURS}。`);
			return 2;
		}
		const label = (option(args, '--label') ?? '').trim() || '測試';
		const base = (option(args, '--url') ?? `http://${hostname()}:${process.env.PORT ?? DEFAULT_PORT}`).replace(/\/+$/, '');
		const issued = issueTestLogin(config.stateDir, { label, hours, now: config.now() });
		console.log(`已發出測試登入「${label}」（裝置 ${issued.id}），到期 ${issued.expiresAt}。`);
		console.log('用瀏覽器打開下面的網址登入；網址只能用一次，到期後自動登出。');
		console.log(`${base}/login/test#${issued.code}`);
		console.log(`提早收回：bun run board revoke ${issued.id}`);
		return 0;
	}

	if (command === 'inbox') {
		const status = await readInboxStatus(config);
		console.log(formatInboxStatus(status));
		return status.problems.length ? 1 : 0;
	}

	if (command === 'quota' && (!args.length || (args.length === 1 && args[0] === '--json'))) {
		const quota = readQuotaFile(config.stateDir);
		if (!quota) {
			console.error('沒有額度資料：看板沒有在執行，或還沒讀到第一次。');
			return 1;
		}
		const now = config.now();
		console.log(args.length ? JSON.stringify(quotaJson(quota, now), null, 2) : quotaText(quota, now));
		// Old numbers are still printed, but never pass for current ones.
		if (!isFileStale(quota, now)) return 0;
		console.error('注意：看板已超過 5 分鐘沒有更新額度，以上可能過舊。');
		return 1;
	}

	if (command === 'resident' && args[0] === 'add' && args[1] && args.length === 2) {
		const entry = await addResident(config.stateDir, config.systemctlCommand, JSON.parse(readFileSync(args[1], 'utf8')));
		console.log(`已登記常駐 Agent ${entry.id}（${entry.name}）。`);
		return 0;
	}

	if (command === 'resident' && args[0] === 'remove' && args[1] && args.length === 2) {
		if (!removeResident(config.stateDir, args[1])) {
			console.error(`找不到常駐 Agent ${args[1]}。`);
			return 1;
		}
		console.log(`已移除常駐 Agent ${args[1]}。`);
		return 0;
	}

	if (command === 'resident' && args[0] === 'list' && args.length === 1) {
		const listed = listRegistrations(config.stateDir);
		if (!listed.length) console.log('沒有登記的常駐 Agent。');
		for (const { id, entry, broken } of listed) console.log([id, entry ? entry.name : `登記檔有問題：${broken}`, entry?.service ?? ''].join('\t'));
		return 0;
	}

	console.error(USAGE);
	return 2;
}

try {
	process.exitCode = await main(process.argv.slice(2));
} catch (error) {
	console.error(`看板指令失敗：${(error as Error).message}`);
	process.exitCode = 1;
}
