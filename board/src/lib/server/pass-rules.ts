// What the Morari pass may do (ADR 0017), by `METHOD /route/id`, checked before any route runs.
// Every route method and page of the board is listed here in one of these classes, and a test fails
// until a new one is (tests/server/morari-pass.test.ts). A request the table does not list is refused.
//
// - `pass`: 通行證可用, open now.
// - `later`: 通行證可用, not open yet: refused until its ticket opens it by changing the word to `pass`.
// - `passkey`: 需要 passkey: the user's own passkey approves it; the pass can only ask the user.
// - `login`: 登入管理: logins, devices, passkeys, TOTP and password, and the pass itself.
//
// Reads are open; the streams and the page are left `later`: a stream outlives a disabled pass, and
// the page is for a browser, whose data is the same reads. A route whose uses differ (a demo with an
// agent's share request waiting may not be published directly) is `pass` here and refuses that use
// itself.

export type PassClass = 'pass' | 'later' | 'passkey' | 'login';

export const PASS_RULES: Record<string, PassClass> = {
	// --- Reads -----------------------------------------------------------------------------------
	'GET /api/agents': 'pass',
	'GET /api/agents/log': 'pass',
	'GET /api/agents/model': 'pass',
	'GET /api/agents/permission': 'pass',
	'GET /api/agents/recorded': 'pass',
	'GET /api/agents/transcript': 'pass',
	'GET /api/agents/transcript/mine': 'pass',
	'GET /api/agents/workspace/close': 'pass',
	'GET /api/alerts': 'pass',
	'GET /api/answered': 'pass',
	'GET /api/archive': 'pass',
	'GET /api/automation': 'pass',
	'GET /api/automation/[id]/runs/[run]': 'pass',
	'GET /api/automation/[id]/runs/[run]/output': 'pass',
	'GET /api/board': 'pass',
	'GET /api/browse': 'pass',
	'GET /api/demo-share': 'pass',
	'GET /api/launches': 'pass',
	'GET /api/launches/defaults': 'pass',
	'GET /api/ledger/evidence': 'pass',
	'GET /api/ledger/rounds': 'pass',
	'GET /api/messages': 'pass',
	'GET /api/model': 'pass',
	'GET /api/preauth': 'pass',
	'GET /api/resources': 'pass',
	'GET /api/review': 'pass',
	'GET /api/review/file': 'pass',
	'GET /api/skills': 'pass',
	'GET /api/task-proposals': 'pass',
	'GET /api/task-proposals/[id]': 'pass',
	'GET /api/transcript': 'pass',
	'GET /api/transcript/mine': 'pass',
	'GET /api/translate-mode': 'pass',
	'GET /api/unattended/settings': 'pass',
	'GET /api/uploads/file': 'pass',
	'GET /api/usage-style': 'pass',
	'GET /demo/[...path]': 'pass',
	'GET /user.css': 'pass',
	'GET /': 'later',
	'GET /api/events': 'later',
	'GET /api/agents/screen/events': 'later',
	'GET /api/agents/transcript/events': 'later',
	'GET /api/transcript/events': 'later',

	// --- Answers (#873) --------------------------------------------------------------------------
	'POST /api/answers': 'later',
	'POST /api/answers/notify': 'later',
	'POST /api/asks/answer': 'later',
	'POST /api/asks/resend': 'later',
	'POST /api/inbox/read': 'later',
	'POST /api/inbox/unread': 'later',

	// --- Agents (#874) ---------------------------------------------------------------------------
	'POST /api/agents/send': 'later',
	'POST /api/agents/keys': 'later',
	'POST /api/agents/interrupt': 'later',
	'POST /api/agents/close': 'later',
	'POST /api/agents/closed/resume': 'later',
	'POST /api/agents/model': 'later',
	'POST /api/agents/model/abandon': 'later',
	'POST /api/agents/pause': 'later',
	'POST /api/agents/unpause': 'later',
	'POST /api/agents/permission': 'later',
	'POST /api/agents/relink': 'later',
	'POST /api/agents/screen/recover': 'later',
	'POST /api/agents/tab/move': 'later',
	'POST /api/agents/tab/rename': 'later',
	'POST /api/agents/workspace/close': 'later',
	'POST /api/agents/workspace/move': 'later',
	'POST /api/launches': 'later',
	'POST /api/messages': 'later',
	'POST /api/model': 'later',
	'POST /api/wake': 'later',
	'POST /api/wake/abandon': 'later',
	'POST /api/delegated/seen': 'later',

	// --- Settings and other actions (#880) -------------------------------------------------------
	'PUT /api/preauth': 'later',
	'POST /api/unattended': 'later',
	'PUT /api/unattended/settings': 'later',
	'POST /api/automation': 'later',
	'PUT /api/automation/[id]': 'later',
	'DELETE /api/automation/[id]': 'later',
	'POST /api/automation/[id]/pause': 'later',
	'POST /api/automation/[id]/run': 'later',
	'POST /api/automation/[id]/stop': 'later',
	'POST /api/automation/[id]/reply': 'later',
	'POST /api/automation/[id]/carried': 'later',
	'POST /api/automation/[id]/dismiss-missed': 'later',
	'POST /api/automation/[id]/trigger': 'later',
	'POST /api/automation/[id]/retry': 'later',
	'POST /api/alerts/[id]/dismiss': 'later',
	'POST /api/pd/deny': 'later',
	// Reads `locals.device!`: give it a way without a device before opening it.
	'POST /api/task-proposals/[id]/reject': 'later',
	'PUT /api/demo-share': 'later',
	'DELETE /api/demo-share/requests/[name]': 'later',
	'PUT /api/usage-style': 'later',
	'PUT /api/translate-mode': 'later',
	'POST /api/quota/redeem': 'later',
	'POST /api/refresh': 'later',
	'POST /api/translate': 'later',
	'POST /api/voice': 'later',
	'POST /api/uploads': 'later',
	'PUT /api/uploads/[id]': 'later',
	// Reads `locals.device!` too.
	'POST /api/client-error': 'later',

	// --- 需要 passkey ------------------------------------------------------------------------------
	'POST /api/pd/challenge': 'passkey',
	'POST /api/pd/approve': 'passkey',
	'POST /api/task-proposals/[id]/challenge': 'passkey',
	'POST /api/task-proposals/[id]/approve': 'passkey',
	'POST /api/demo-share/requests/[name]/options': 'passkey',
	'POST /api/demo-share/requests/[name]/confirm': 'passkey',

	// --- 登入管理 ----------------------------------------------------------------------------------
	'GET /login': 'login',
	'GET /login/test': 'login',
	'POST /api/login': 'login',
	'POST /api/login/test': 'login',
	'POST /api/login/totp': 'login',
	'POST /api/login/passkey': 'login',
	'POST /api/login/passkey/options': 'login',
	'POST /api/login/passkey-error': 'login',
	'POST /api/login/enroll': 'login',
	'POST /api/login/enroll/options': 'login',
	'POST /api/login/passwordless': 'login',
	'POST /api/login/passwordless/options': 'login',
	'GET /api/device': 'login',
	'DELETE /api/device': 'login',
	'GET /api/passkeys': 'login',
	'POST /api/passkeys': 'login',
	'POST /api/passkeys/options': 'login',
	'DELETE /api/passkeys/[id]': 'login',
	// A login device's own notifications.
	'GET /api/push': 'login',
	'PUT /api/push/subscription': 'login',
	'DELETE /api/push/subscription': 'login',
	// The demo address's login, handed over from a logged-in device.
	'GET /demo-login': 'login',
	'GET /api/morari-pass': 'login',
	'POST /api/morari-pass': 'login',
	'DELETE /api/morari-pass': 'login'
};

/** What the refusal says, by why: no host path, account, address or command in any of them. */
export const PASS_REFUSALS = {
	invalid: '通行證無效或已停用。',
	later: '通行證還不能做這個動作。',
	passkey: '這個動作要使用者本人在看板用 passkey 完成。',
	login: '通行證不能管理登入、裝置、passkey 或通行證本身。',
	unlisted: '通行證不能使用這個接口。'
} as const;

/** The rule's key for a request: HEAD is a GET; null for an address no route answers. */
export const passAction = (method: string, routeId: string | null): string | null =>
	routeId === null ? null : `${method === 'HEAD' ? 'GET' : method} ${routeId}`;

/** Why the pass may not make this request, or null when it may. */
export function passRefusal(action: string | null): Exclude<keyof typeof PASS_REFUSALS, 'invalid'> | null {
	const rule = action === null ? undefined : PASS_RULES[action];
	if (rule === 'pass') return null;
	return rule ?? 'unlisted';
}
