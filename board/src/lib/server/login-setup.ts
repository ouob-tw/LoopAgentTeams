// What the board's login settings are, and what the host must run to make logging in work. The
// login page tells a visitor only that the board cannot log in yet: the commands stay on the host,
// in the board's log and in `bun run board start`'s output, since pages served before login must
// not give out host commands, paths or addresses (#876).
import { BOARD_FOLDER, hostCommand } from './host-command.ts';
import { hasPasskeys } from './passkeys.ts';
import { hasPassword } from './password.ts';
import { hasTotp } from './totp.ts';

export type LoginSetting = 'set' | 'unset' | 'unreadable';

export interface LoginSettings {
	password: LoginSetting;
	totp: LoginSetting;
	passkeys: LoginSetting;
}

/** Whether a login setting is there, by reading its file; `file` names it in the log. */
function setting(isSet: () => boolean, file: string): LoginSetting {
	try {
		return isSet() ? 'set' : 'unset';
	} catch (error) {
		console.error(`${file}讀不出來：${(error as Error).message}`);
		return 'unreadable';
	}
}

export function readLoginSettings(stateDir: string): LoginSettings {
	return {
		password: setting(() => hasPassword(stateDir), '看板密碼檔'),
		totp: setting(() => hasTotp(stateDir), '看板 TOTP 金鑰檔'),
		passkeys: setting(() => hasPasskeys(stateDir), '看板 passkey 檔')
	};
}

/** What the host must do before anyone can log in, one line each; empty when logging in works.
 *  `addressSet`: whether the board's address is set, without which a passkey cannot be made. */
export function loginSetupAdvice(settings: LoginSettings, addressSet: boolean): string[] {
	const run = (args: string) => `在${BOARD_FOLDER}執行 ${hostCommand(args)}`;
	if (settings.password === 'unset') return [`看板還沒設定密碼，無法登入：${run('password')}。`];
	if (settings.password === 'unreadable') return [`看板的密碼檔讀不出來，無法登入：${run('password')} 重新設定。`];
	if (settings.totp === 'unreadable') return [`看板的 TOTP 金鑰檔讀不出來，無法登入：${run('totp')} 重新設定。`];
	if (settings.passkeys === 'unreadable') return [`看板的 passkey 檔讀不出來，無法登入：${run('passkey list')}，依它的訊息修好。`];
	if (settings.totp === 'set' || settings.passkeys === 'set') return [];
	return [
		`看板還沒設定第二道驗證，無法登入：${run('totp')}，用手機的驗證器 App 掃描它顯示的 QR code。`,
		addressSet
			? `或改用 passkey：${run('passkey code')}，再到看板登入頁按「改為登記 passkey」，輸入密碼與登記碼。`
			: `要改用 passkey，${NO_ADDRESS}`
	];
}

const NO_ADDRESS = '先設定看板的網址（LAT_BOARD_URL）。';

/** What `bun run board start` says about logging in: the advice, and, whenever the board's address
 *  is not set, the setting passkeys need. Pages only say the address is not set (passkey-here.ts),
 *  as guests can read their code, so the setting is named here, on the host. */
export function startAdvice(settings: LoginSettings, addressSet: boolean): string[] {
	const advice = loginSetupAdvice(settings, addressSet);
	if (addressSet || advice.some((line) => line.includes(NO_ADDRESS))) return advice;
	return [...advice, `看板沒有設定網址，passkey 不能用；要用 passkey，${NO_ADDRESS}`];
}
