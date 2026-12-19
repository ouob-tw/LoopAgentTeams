// The last quota reading kept as a file in the state folder, so an agent on this host can ask for
// every account's quota (`lat-quota`) without a board login, a key, or a request of its own. Only
// what is listed here is written: no redeem key, credit or anything a token could be read from.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { agoText, clockText, remaining, STATE_TEXT, UNREADABLE_TEXT, waiting, type QuotaGroup, type QuotaSnapshot } from '../board/quota.ts';
import { writeJson } from './state-file.ts';

/** Past this age the board is not reading any more (it reads every 30 seconds by default). */
export const FILE_STALE_MS = 5 * 60_000;

export const quotaFile = (stateDir: string) => join(stateDir, 'quota.json');

const CLIENTS = [['claude', 'Claude'], ['codex', 'Codex'], ['agy', 'Antigravity']] as const;

function keptGroup(group: QuotaGroup): QuotaGroup {
	const accounts = group.accounts?.map(({ email, current, plan, windows, observedAt, note, state, unreadable }) => ({
		email, current, plan, windows, observedAt, ...(note ? { note } : {}), ...(state ? { state } : {}), ...(unreadable ? { unreadable } : {})
	}));
	return group.ok ? { ok: true, accounts: accounts ?? [] } : { ok: false, reason: group.reason, ...(accounts ? { accounts } : {}) };
}

export function writeQuotaFile(stateDir: string, { readAt, claude, codex, agy }: QuotaSnapshot): void {
	writeJson(quotaFile(stateDir), { readAt, claude: keptGroup(claude), codex: keptGroup(codex), ...(agy ? { agy: keptGroup(agy) } : {}) });
}

/** The kept reading; null when there is none or it cannot be read. */
export function readQuotaFile(stateDir: string): QuotaSnapshot | null {
	try {
		const value = JSON.parse(readFileSync(quotaFile(stateDir), 'utf8')) as QuotaSnapshot;
		return typeof value?.readAt === 'number' && value.claude && value.codex ? value : null;
	} catch {
		return null;
	}
}

export const isFileStale = (quota: QuotaSnapshot, now: number) => now - quota.readAt > FILE_STALE_MS;

/** The reading for a program: percents left, times in UTC. `waitingReset`: the window's reset has
 *  passed, so its number is the one before. */
export function quotaJson(quota: QuotaSnapshot, now: number): unknown {
	const iso = (time: number | null) => (time === null ? null : new Date(time).toISOString());
	const group = (value: QuotaGroup) => ({
		ok: value.ok,
		...(value.ok ? {} : { reason: value.reason }),
		accounts: (value.accounts ?? []).map((account) => ({
			email: account.email,
			current: account.current,
			plan: account.plan?.label ?? null,
			...(account.state ? { state: account.state.kind, ...(account.state.note ? { stateNote: account.state.note } : {}) } : {}),
			...(account.note ? { note: account.note } : {}),
			unreadable: account.unreadable === true,
			observedAt: iso(account.observedAt),
			windows: account.windows.map((window) => ({
				label: window.label,
				remainingPercent: window.used === null ? null : remaining(window.used),
				resetsAt: iso(window.resetsAt),
				waitingReset: waiting(window, now)
			}))
		}))
	});
	return {
		readAt: iso(quota.readAt),
		stale: isFileStale(quota, now),
		claude: group(quota.claude),
		codex: group(quota.codex),
		...(quota.agy ? { agy: group(quota.agy) } : {})
	};
}

/** The reading for a person or an agent to read: a line per account, then one per window. */
export function quotaText(quota: QuotaSnapshot, now: number): string {
	const lines: string[] = [];
	for (const [client, title] of CLIENTS) {
		const group = quota[client];
		if (!group) continue;
		lines.push(title);
		if (!group.ok) lines.push(`  讀不出額度：${group.reason}${group.accounts?.length ? '，以下是上次讀到的資料' : ''}`);
		else if (!group.accounts.length) lines.push('  沒有帳號');
		for (const account of group.accounts ?? []) {
			const facts = [
				account.current ? '使用中' : null,
				account.plan?.label,
				account.state ? `${STATE_TEXT[account.state.kind]}${account.state.note ? `・${account.state.note}` : ''}` : null,
				account.unreadable ? UNREADABLE_TEXT : null,
				account.observedAt === null ? null : `${agoText(account.observedAt, now)}更新`
			].filter(Boolean);
			lines.push(`  ${account.email}${facts.length ? `（${facts.join('，')}）` : ''}`);
			if (!account.windows.length) lines.push(`    ${account.note ?? '沒有紀錄'}`);
			for (const window of account.windows) {
				const reset = waiting(window, now) ? '，已過重置時間，等待新資料' : window.resetsAt === null ? '' : `，${clockText(window.resetsAt, now)} 重置（台灣時間）`;
				lines.push(`    ${window.label}：${window.used === null ? '沒有紀錄' : `剩 ${remaining(window.used)}%${reset}`}`);
			}
		}
	}
	return lines.join('\n');
}
