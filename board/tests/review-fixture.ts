// The delegated decision records of a controller's round, written the way the ask tool writes
// them. The tests run the real helper over them, so the review's order is its own.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const OPINIONS = '## 參謀意見\n\n- puma（claude opus）：agree；只改命名，不動驗收\n- kiwi（codex gpt-6-astra）：agree；屬固定清單\n';

/** A decision record of this session; `at` must lie inside the grant version it cites. */
function record(decisions: string, session: string, id: string, title: string, lines: string[], tail = OPINIONS): void {
	writeFileSync(join(decisions, `${id}.md`), [`# ${id} ${title}`, '', ...lines, `- session: ${session}`, '- version: r1', '', tail].join('\n'));
}

/** Write one round's delegated records for the controller; the grant must already be in effect. */
export function writeRound(workspace: string, session: string): void {
	const decisions = join(workspace, '.lat', 'decisions');
	mkdirSync(decisions, { recursive: true });
	const at = new Date().toISOString();
	record(decisions, session, 'LAT-AU', '備份預設留 30 天', ['- status: assumed', '- advisor: proxy assume-defaults', '- grant: r1 v1', `- decided-at: ${at}`, '- assume-class: setting-default', '- revert: 改成 7 天或 90 天', '- decision: 照 30 天做', '- question: 備份留幾天']);
	record(decisions, session, 'LAT-AN', '元件叫 LoginPanel', ['- status: assumed', '- advisor: proxy assume-defaults', '- grant: r1 v1', `- decided-at: ${at}`, '- assume-class: naming', '- revert: 改成別的名字', '- decision: 叫 LoginPanel', '- question: 元件要叫什麼名字']);
	record(
		decisions,
		session,
		'LAT-PC',
		'#577 按鈕字改成「儲存」',
		['- status: proxy-confirmed', '- advisor: proxy ticket-confirmation', '- grant: r1 v1', `- decided-at: ${at}`, '- question: 這張票可以開工嗎'],
		`${OPINIONS}\n## 驗收對照\n\n- 按鈕叫儲存 ← 「按鈕字改成儲存」 session s-1 第 2 則\n`
	);
}

/** One delegated record of this session under grant version `version` of round 1, with the lines its kind has; returns its path. */
export function writeDelegated(workspace: string, session: string, id: string, kind: 'assumed' | 'proxy-confirmed' | 'prototype-decided', version: number, title = '登入元件的名字'): string {
	const decisions = join(workspace, '.lat', 'decisions');
	mkdirSync(decisions, { recursive: true });
	const advisor = { assumed: 'assume-defaults', 'proxy-confirmed': 'ticket-confirmation', 'prototype-decided': 'prototype' }[kind];
	const lines = [`- status: ${kind}`, `- advisor: proxy ${advisor}`, `- grant: r1 v${version}`, `- decided-at: ${new Date().toISOString()}`, '- question: 元件要叫什麼名字'];
	if (kind === 'assumed') lines.push('- assume-class: naming', '- revert: 改成 SignIn', '- decision: 叫 LoginPanel');
	if (kind === 'prototype-decided') lines.push('- sample: .lat/runs/issue-1/proto/index.html', '- decision: 用卡片版');
	const tail = kind === 'proxy-confirmed' ? `${OPINIONS}\n## 驗收對照\n\n- 登入後回首頁 ← 「登入後要回首頁」 session s-1 第 2 則\n` : OPINIONS;
	record(decisions, session, id, title, lines, tail);
	return join(decisions, `${id}.md`);
}
