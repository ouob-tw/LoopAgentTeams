// The voice assistant's general tool against the pass rules (#1121), which requests are one change,
// and what each route's answer counts as.
import { expect, test } from 'bun:test';
import { STEER_REASON } from '../../src/lib/board/agent-actions.ts';
import { effectOf, OPERATION_FIELDS, operationKind, VOICE_ACTIONS } from '../../src/lib/server/voice-actions.ts';
import { resultOf, ROUTE_RULES, type SourceRecord } from '../../src/lib/server/voice-results.ts';
import { PASS_RULES } from '../../src/lib/server/pass-rules.ts';

const open = Object.keys(PASS_RULES).filter((operation) => !operation.startsWith('GET ') && operationKind(operation) === 'open');
const OWN = ['POST /api/answers', 'POST /api/messages', 'POST /api/agents/send', 'POST /api/wake', 'POST /api/agents/closed/resume', 'POST /api/agents/interrupt', 'POST /api/agents/close', 'POST /api/launches'];

test('what the pass rules keep for the user is the user\'s by voice too, and every change that is open says what it takes', () => {
	for (const [operation, [rule]] of Object.entries(PASS_RULES)) {
		if (rule === 'passkey' || rule === 'login') expect([operation, operationKind(operation)]).toEqual([operation, 'users']);
		if (operation.includes('/voice-call') || operation.endsWith('/events')) expect([operation, operationKind(operation)]).toEqual([operation, null]);
	}
	expect(open.filter((operation) => !OWN.includes(operation) && !Object.hasOwn(OPERATION_FIELDS, operation))).toEqual([]);
	expect(Object.keys(OPERATION_FIELDS).filter((operation) => !open.includes(operation) && !operation.startsWith('GET '))).toEqual([]);
	expect(Object.keys(OPERATION_FIELDS).filter((operation) => !Object.hasOwn(PASS_RULES, operation))).toEqual([]);
});

type State = 'done' | 'partly' | 'failed' | 'unknown';
type Case = [State, number, unknown, object?];
const ACTED: Case[] = [['done', 200, { ok: true, reason: null, logError: null }], ['partly', 200, { ok: true, reason: null, logError: 'disk full' }], ['failed', 409, { ok: false, reason: '沒有執行' }], ['unknown', 502, { ok: false, reason: '指令逾時，結果不明' }]];
const LOGLESS: Case[] = [['done', 200, { ok: true }], ['failed', 409, { ok: false, reason: '沒有執行' }]];
const switchOf = (ok: boolean, state: string) => ({ ok, reason: ok ? null : '沒有換好', entry: { state }, logError: null });
const SWITCH: Case[] = [['done', 200, switchOf(true, 'done')], ['partly', 200, switchOf(true, 'resuming')], ['failed', 409, switchOf(false, 'refused')], ['partly', 409, switchOf(false, 'resume-failed')], ['unknown', 409, switchOf(false, 'stop-unknown')]];
const RUN: Case[] = [['done', 202, { id: 'r', status: 'running' }], ['failed', 202, { id: 'r', status: 'config-error', reason: '找不到工作資料夾' }], ['failed', 409, { message: '這個任務正在跑' }]];
const ASK: Case[] = [['done', 200, { status: 'accepted', reason: null, logError: null }], ['failed', 409, { status: 'taken', reason: '已有人作答' }], ['unknown', 502, { status: 'error', reason: '輸入逾時，文字可能已經打進輸入框' }]];
const MARK: Case[] = [['done', 200, { result: 'marked' }], ['failed', 404, { message: '找不到這筆回報' }]];
const TASK: Case[] = [['done', 200, { id: 't' }], ['partly', 201, { id: 't', folderUntrusted: true }], ['failed', 400, { errors: { name: '要有名稱' } }]];
const resident = (more: object) => ({ residents: [{ id: 'other', status: { paused: true }, serviceActive: true }, { id: 'x', ...more }] });
const demos = (more: object) => ({ demos: [{ name: 'fruit', shared: false, expiresAt: '2027-01-01', ...more }] });

/** For each route: where it writes down who asked, and what it can answer, taken from the route. */
const ROUTES: Record<string, [SourceRecord, Case[]]> = {
	'POST /api/answers': ['answer', [['done', 200, { status: 'submitted', notified: true, logError: null }], ['partly', 200, { status: 'submitted', notified: true, logError: 'disk full' }], ['partly', 200, { status: 'submitted', notified: false, readOnReturn: true }], ['failed', 409, { status: 'question_changed' }], ['failed', 409, { status: 'error', reason: '無法確認主控是否仍啟用，沒有送出' }], ['unknown', 502, { status: 'error', reason: 'x' }]]],
	'POST /api/answers/notify': ['none', [['done', 200, { status: 'delivered' }], ['failed', 200, { status: 'no_pending' }], ['failed', 409, { status: 'ended', reason: '這個主控已停用' }]]],
	'POST /api/asks/answer': ['sent-log', ASK],
	'POST /api/asks/resend': ['sent-log', ASK],
	'POST /api/inbox/read': ['none', [...MARK, ['done', 200, { result: 'already-read' }]]],
	'POST /api/inbox/unread': ['none', MARK],
	'POST /api/delegated/seen': ['none', MARK],
	'POST /api/messages': ['sent-log', ACTED],
	'POST /api/wake': ['sent-log', [['done', 200, { ok: true, entry: { outcome: 'sent' } }], ['partly', 200, { ok: true, entry: { outcome: 'started', message: null } }], ['partly', 200, { ok: true, entry: { outcome: 'started', message: 'waiting' } }], ['partly', 200, { ok: true, entry: { outcome: 'pending' } }], ['failed', 409, { ok: false, reason: '主控已經在執行' }]]],
	'POST /api/wake/abandon': ['none', LOGLESS],
	'POST /api/model': ['sent-log', SWITCH],
	'POST /api/launches': ['sent-log', [['done', 200, { ok: true, entry: { outcome: 'started', state: 'starting', hcomName: 'x-lat-kilo' } }], ['unknown', 200, { ok: true, entry: { outcome: 'started', state: 'uncertain', hcomName: null } }], ['partly', 200, { ok: true, entry: { outcome: 'pending', hcomName: 'kilo' } }], ['unknown', 200, { ok: true, entry: { outcome: 'pending', hcomName: null } }], ['failed', 409, { ok: false, reason: '資料夾不存在，沒有啟動' }]]],
	'POST /api/agents/send': ['sent-log', ACTED],
	'POST /api/agents/keys': ['sent-log', [['done', 200, { ok: true, results: ['sent', 'sent'], logError: null }], ['partly', 502, { ok: false, reason: '第 2 個沒有送出', results: ['sent', 'failed'] }], ['unknown', 502, { ok: false, reason: '可能已經送進去', results: ['uncertain', 'skipped'] }], ['failed', 409, { ok: false, reason: '沒有送出', results: ['skipped'] }]]],
	'POST /api/agents/interrupt': ['sent-log', ACTED],
	'POST /api/agents/steer': ['sent-log', [...ACTED, ['partly', 502, { ok: false, reason: STEER_REASON.leftInInput }], ['unknown', 502, { ok: false, reason: STEER_REASON.unconfirmed }]]],
	'POST /api/agents/close': ['sent-log', ACTED],
	'POST /api/agents/closed/resume': ['sent-log', [['partly', 200, { ok: true, reason: 'hcom 回報仍在啟動' }], ['partly', 200, { ok: true, reason: null }], ['failed', 409, { ok: false, reason: '已經不在清單上' }]]],
	'POST /api/agents/agy-confirm': ['none', LOGLESS],
	'POST /api/agents/model': ['sent-log', SWITCH],
	'POST /api/agents/model/abandon': ['none', LOGLESS],
	'POST /api/agents/pause': ['sent-log', ACTED],
	'POST /api/agents/unpause': ['sent-log', ACTED],
	'POST /api/agents/permission': ['sent-log', [['done', 200, { ok: true, reason: null, entry: { permission: { outcome: 'reached' } } }], ['failed', 502, { ok: false, reason: 'x', entry: { permission: { outcome: 'back' } } }], ['unknown', 502, { ok: false, reason: '停在別的模式', entry: { permission: { outcome: 'stopped' } } }], ['failed', 409, { ok: false, reason: '沒有按鍵', entry: { permission: { outcome: 'refused' } } }], ...SWITCH]],
	'POST /api/agents/relink': ['sent-log', ACTED],
	'POST /api/agents/screen/recover': ['none', [['partly', 200, { ok: true }], ['failed', 404, { error: 'unknown_agent' }]]],
	'POST /api/agents/tab/move': ['sent-log', ACTED],
	'POST /api/agents/tab/rename': ['sent-log', ACTED],
	'POST /api/agents/workspace/close': ['sent-log', ACTED],
	'POST /api/agents/workspace/move': ['sent-log', ACTED],
	'PUT /api/preauth': ['none', [['done', 200, { layers: { global: {} } }], ['failed', 409, { status: 'conflict', reason: '檔案已經改過' }], ['unknown', 500, { status: 'error', reason: '輔助工具失敗' }]]],
	'POST /api/unattended': ['sent-log', ACTED],
	'PUT /api/unattended/settings': ['none', [['done', 200, { global: {}, projects: [] }], ['partly', 500, { reason: '已寫入，但讀不回設定：x' }], ['failed', 422, { reason: '不接受' }]]],
	'POST /api/automation': ['automation', TASK],
	'PUT /api/automation/[id]': ['automation', TASK],
	'DELETE /api/automation/[id]': ['none', [['done', 204, null], ['failed', 409, { message: '還有一次沒跑完' }]]],
	'POST /api/automation/[id]/pause': ['none', [['done', 200, { paused: true }, { paused: true }], ['unknown', 200, { paused: false }, { paused: true }], ['failed', 404, { message: '這個任務已不存在' }]]],
	'POST /api/automation/[id]/run': ['none', RUN],
	'POST /api/automation/[id]/stop': ['none', [['partly', 202, { ok: true }], ['failed', 409, { message: '這個任務現在沒有在跑' }]]],
	'POST /api/automation/[id]/reply': ['automation-reply', [['done', 200, { id: 'r', asks: [{ question: '?', answer: '好' }] }], ['failed', 502, { message: '回覆沒有送到 Agent：x' }]]],
	'POST /api/automation/[id]/carried': ['none', [['done', 201, { marker: '/work/x' }, { marker: '/work/x' }], ['failed', 400, { message: '請寫出路徑' }]]],
	'POST /api/automation/[id]/dismiss-missed': ['none', [['done', 200, { dismissed: 2 }], ['failed', 200, { dismissed: 0 }]]],
	'POST /api/automation/[id]/trigger': ['none', RUN],
	'POST /api/automation/[id]/retry': ['none', RUN],
	'POST /api/residents/[id]/pause': ['resident', [['done', 200, resident({ status: { paused: true } })], ['unknown', 200, resident({ status: { paused: false } })], ['unknown', 502, { message: '暫停失敗：指令超過 10 秒沒回應' }]]],
	'POST /api/residents/[id]/resume': ['resident', [['done', 200, resident({ status: { paused: false } })], ['failed', 502, { message: '恢復失敗：重新檢查後仍沒有恢復' }]]],
	'POST /api/residents/[id]/restart': ['resident', [['done', 200, resident({ serviceActive: true })], ['failed', 502, { message: '重新啟動失敗：systemd 回報失敗' }]]],
	'POST /api/residents/[id]/send': ['resident', [['done', 200, { ok: true, status: 'accepted', held: null }], ['partly', 200, { ok: true, status: 'accepted', held: 'paused' }], ['failed', 200, { ok: false, unknown: false, reason: '沒有收下' }], ['unknown', 200, { ok: false, unknown: true, reason: 'x' }]]],
	'POST /api/residents/[id]/permissions': ['resident', [['done', 200, { result: 'changed' }], ['done', 200, { result: 'unchanged' }], ['failed', 200, { result: 'conflict', reason: null }], ['failed', 200, { result: 'refused', reason: null }], ['unknown', 200, { result: 'unknown', reason: null }]]],
	'POST /api/alerts/[id]/dismiss': ['none', [['done', 200, { id: 'x', dismissedAt: 1 }], ['failed', 404, { message: '這張紅卡已不存在' }]]],
	'POST /api/ask-user': ['push', [['done', 200, { ok: true, devices: 1 }], ['failed', 409, { error: 'no_devices', reason: '沒有可推播的裝置。' }]]],
	'POST /api/pd/deny': ['none', [['done', 200, { ok: true }], ['failed', 503, { error: '連不上 pd 服務，沒有拒絕' }], ['unknown', 502, { error: 'pd 沒有拒絕（逾時）' }]]],
	'POST /api/task-proposals/[id]/reject': ['proposal', [['done', 200, { ok: true, status: 'rejected' }], ['failed', 409, { error: 'ended', reason: '這個提案已經結束' }]]],
	'PUT /api/demo-share': ['none', [['done', 200, demos({ shared: true }), { name: 'fruit', shared: true }], ['unknown', 200, demos({}), { name: 'fruit', shared: true }], ['done', 200, demos({ expiresAt: null }), { name: 'fruit', keep: true }], ['failed', 409, { reason: '有分享請求在等' }]]],
	'PUT /api/usage-style': ['none', [['done', 200, { style: 'compact' }, { style: 'compact' }], ['unknown', 200, { style: 'detailed' }, { style: 'compact' }], ['failed', 500, { message: '用量列樣式存不進去：x' }]]],
	'PUT /api/translate-mode': ['none', [['done', 200, { mode: 'auto' }, { mode: 'auto' }]]],
	'POST /api/quota/redeem': ['none', [['done', 200, { code: 'reset' }], ...(['nothing_to_reset', 'no_credit', 'already_redeemed', 'busy', 'gone', 'changed'].map((code) => ['failed', 200, { code }]) as Case[]), ['unknown', 200, { code: 'failed' }]]],
	'POST /api/quota/account': ['none', [['done', 200, { code: 'ok', weight: 1, enabled: true }], ['failed', 200, { code: 'last' }], ['failed', 200, { code: 'gone' }], ['failed', 200, { code: 'busy' }], ['failed', 200, { code: 'failed', reason: 'CPA 回錯' }], ['unknown', 200, { code: 'unsure', reason: 'CPA 連不上' }], ['unknown', 200, { code: 'new-code' }]]],
	'POST /api/quota/reserve': ['none', [['done', 200, { code: 'ok', percent: 20 }, { reserve: 20 }], ['unknown', 200, { code: 'ok', percent: null }, { reserve: 20 }], ['failed', 200, { code: 'gone' }], ['failed', 200, { code: 'failed', reason: '看板存不了保留設定' }]]],
	'POST /api/quota/codex-use': ['none', [['done', 200, { worker: false, advisor: true }, { worker: false }], ['unknown', 200, { worker: true, advisor: true }, { worker: false }]]],
	'POST /api/model-settings': ['none', [['done', 200, { models: [], uses: [{ item: 'uses.x', model: 'm', default: 'd' }] }, { item: 'uses.x', model: 'm' }], ['done', 200, { models: [], uses: [{ item: 'uses.x', model: 'd', default: 'd' }] }, { item: 'uses.x', model: null }], ['failed', 409, { code: 'stale', message: '設定檔已經改過' }]]],
	'POST /api/refresh': ['none', [['done', 200, { controllers: [] }]]]
};

test('every change open to voice has a rule for its source and its answers, and none is done unless its own answer says so', () => {
	expect(Object.keys(ROUTE_RULES).sort()).toEqual(open.toSorted());
	expect(Object.keys(ROUTES).sort()).toEqual(open.toSorted());
	const told = (operation: string, status: number, body: unknown, asked: object = {}) => resultOf({ operation, path: operation.split(' ')[1].replace(/\[\w+\]/, 'x'), body: { ...asked } }, status, body);
	for (const [operation, [source, cases]] of Object.entries(ROUTES)) {
		expect([operation, ROUTE_RULES[operation].source]).toEqual([operation, source]);
		for (const [state, status, body, asked] of cases) {
			const result = told(operation, status, body, asked);
			expect([operation, status, body, result.state]).toEqual([operation, status, body, state]);
			if (state !== 'done') expect(result.reason).toBeTruthy();
		}
		expect(cases.some(([state]) => state === 'done') || operation === 'POST /api/agents/closed/resume' || operation.endsWith('/stop') || operation.endsWith('/recover')).toBe(true);
		// An answer that says nothing the rule knows, a break and a login that is over.
		for (const body of [null, {}, { ok: false }, { code: 'other' }, { result: 'other' }, { status: 'other' }]) expect([operation, body, told(operation, 200, body).state]).toEqual([operation, body, 'unknown']);
		expect([operation, told(operation, 500, { message: 'Internal Error' }).state]).toEqual([operation, 'unknown']);
		expect(told(operation, 401, { error: 'unpaired' })).toEqual({ state: 'failed', reason: '這台裝置已登出' });
	}
	// What only begins with the answer says so, in the words the backend is given too.
	const started = { ok: true, entry: { outcome: 'started', state: 'starting', hcomName: 'x-lat-kilo' } };
	expect(told('POST /api/launches', 200, started, { agent: { tabName: 'Review' } }).reason).toBe('已開始啟動，還沒確認它開好了；看板給它的代號是 kilo，分頁名稱「Review」稍後才套用');
	expect(told('POST /api/launches', 200, { ...started, logError: 'x' }).reason).toContain('還沒確認它開好了');
	expect(told('POST /api/agents/interrupt', 200, { ok: true, reason: null }).reason).toContain('還沒確認它停下來');
	expect(told('POST /api/new-route', 200, { ok: true }).state).toBe('unknown');
});

test('voice distinguishes a pending in-place switch from a confirmed one', () => {
	for (const operation of ['POST /api/model', 'POST /api/agents/model']) {
		const request = { operation, path: operation.split(' ')[1] };
		const reply = (state: 'sent' | 'done') => ({ ...switchOf(true, state), entry: { route: 'in-place', state } });
		expect(resultOf(request, 200, reply('sent'))).toEqual({ state: 'partly', reason: '待確認' });
		expect(resultOf(request, 200, reply('done'))).toEqual({ state: 'done', reason: '已套用' });
		expect(resultOf(request, 200, switchOf(true, 'done'))).toEqual({ state: 'done' });
	}
});

test('two requests are one change exactly when they do the same', () => {
	const of = (operation: string, body: Record<string, unknown>, path = operation.split(' ')[1]) => effectOf({ operation, path, body });
	const say = of('POST /api/agents/send', { session: 's', text: '先整理，再繼續' });
	for (const other of [of('POST /api/agents/closed/resume', { session: 's', text: '先整理, 再繼續。' }), of('POST /api/wake', { controllerId: 's', text: '先整理，再繼續' }), of('POST /api/messages', { text: ' 先整理，再繼續 ', controllerId: 's' })]) expect(other).toBe(say);
	for (const text of ['先整理再繼續', '先整理…再繼續？', '「先整理」 再 繼續']) expect(of('POST /api/agents/send', { session: 's', text })).toBe(say);
	for (const text of ['先整理，不繼續', '先整理']) expect(of('POST /api/agents/send', { session: 's', text })).not.toBe(say);
	expect(of('POST /api/agents/send', { session: 't', text: '先整理，再繼續' })).not.toBe(say);
	expect(of('POST /api/messages', { controllerId: 's', text: '？' })).not.toBe(of('POST /api/messages', { controllerId: 's', text: '！' }));

	const launch = { client: 'claude', folder: '/p', text: '檢查', gitInit: false, agent: { tabName: '' }, workspace: { kind: 'auto' } };
	const effects = [{}, { client: 'codex' }, { folder: '/q' }, { workspace: { kind: 'existing', id: 'w' } }, { agent: { tabName: 'x' } }].map((more) => of('POST /api/launches', { ...launch, ...more }));
	expect(new Set(effects).size).toBe(5);
	expect(of('POST /api/model', { controllerId: 's', model: 'm', effort: null })).toBe(of('POST /api/agents/model', { effort: null, model: 'm', session: 's' }));
	// The IDs a route wants for each request say nothing of what it does.
	expect(of('POST /api/agents/keys', { session: 's', keys: [{ key: 'enter' }], recovery: 'a' })).toBe(of('POST /api/agents/keys', { session: 's', keys: [{ key: 'enter' }], recovery: 'b' }));
	expect(of('POST /api/residents/[id]/pause', { requestId: 'a' }, '/api/residents/x/pause')).toBe(of('POST /api/residents/[id]/pause', {}, '/api/residents/x/pause'));
	expect(of('POST /api/residents/[id]/pause', {}, '/api/residents/x/pause')).not.toBe(of('POST /api/residents/[id]/pause', {}, '/api/residents/y/pause'));
});

test('a change to a Codex account names it as its card does, and one the list does not have is not tried', async () => {
	const operate = VOICE_ACTIONS.find((tool) => tool.name === 'board_operate')!;
	const context = {
		seen: new Map(),
		snapshot: async () => ({ ok: false as const, reason: 'x' }),
		board: async (_method: string, path: string) => ({ status: 200, body: path === '/api/quota' ? { codex: { ok: true, accounts: [{ email: 'one@example.test', resetKey: 'k1' }, { email: 'two@example.test', resetKey: 'k2' }] } } : null })
	};
	const change = (resetKey: string) => operate.prepare({ operation: 'POST /api/quota/account', body: { resetKey, enabled: false } }, context);
	expect(await change('k2')).toMatchObject({ content: '帳號：two@example.test，啟用：否', request: { operation: 'POST /api/quota/account', body: { resetKey: 'k2', enabled: false } } });
	expect(await change('k3')).toMatchObject({ ask: expect.stringContaining('找不到這個帳號') });
});
