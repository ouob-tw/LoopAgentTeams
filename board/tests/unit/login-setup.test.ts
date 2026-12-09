// What the host is told to run before anyone can log in (#876): the login page no longer says it.
import { expect, test } from 'bun:test';
import { BOARD_FOLDER, hostCommand } from '#lib/server/host-command.ts';
import { loginSetupAdvice, startAdvice, type LoginSetting, type LoginSettings } from '#lib/server/login-setup.ts';

const settings = (password: LoginSetting, totp: LoginSetting = 'set', passkeys: LoginSetting = 'unset'): LoginSettings => ({ password, totp, passkeys });

test('a host command is the board command alone, run from the board folder the advice names', () => {
	expect(hostCommand('totp')).toBe('bun run board totp');
	expect(BOARD_FOLDER).toBe('主機的看板資料夾（board/）');
});

test('each missing or unreadable login setting gets the command that fixes it', () => {
	expect(loginSetupAdvice(settings('unset'), true)).toEqual(['看板還沒設定密碼，無法登入：在主機的看板資料夾（board/）執行 bun run board password。']);
	expect(loginSetupAdvice(settings('unreadable'), true)[0]).toContain('bun run board password 重新設定');
	expect(loginSetupAdvice(settings('set', 'unreadable'), true)[0]).toContain('bun run board totp 重新設定');
	expect(loginSetupAdvice(settings('set', 'unset', 'unreadable'), true)[0]).toContain('bun run board passkey list');
});

test('with no second step, the advice offers TOTP and, once the address is set, a passkey', () => {
	const none = settings('set', 'unset', 'unset');
	const [totp, passkey] = loginSetupAdvice(none, true);
	expect(totp).toContain('bun run board totp');
	expect(passkey).toContain('bun run board passkey code');
	expect(passkey).toContain('改為登記 passkey');
	expect(loginSetupAdvice(none, false)[1]).toContain('LAT_BOARD_URL');
});

test('a board that can log in needs no advice', () => {
	expect(loginSetupAdvice(settings('set'), true)).toEqual([]);
	expect(loginSetupAdvice(settings('set', 'unset', 'set'), false)).toEqual([]);
});

test('start names the address setting whenever it is unset, once, even when logging in works', () => {
	expect(startAdvice(settings('set'), true)).toEqual([]);
	expect(startAdvice(settings('set'), false)).toEqual(['看板沒有設定網址，passkey 不能用；要用 passkey，先設定看板的網址（LAT_BOARD_URL）。']);
	const none = startAdvice(settings('set', 'unset', 'unset'), false);
	expect(none.filter((line) => line.includes('LAT_BOARD_URL'))).toHaveLength(1);
	expect(startAdvice(settings('unset'), false)).toHaveLength(2);
});
