// What the LINE agent pass may do (ADR 0018), by `METHOD /route/id`, checked before any route runs
// (line-gate.ts). It is a list of its own, apart from the Morari pass's (pass-rules.ts): every route
// method and page of the board is named here, and a test fails until a new one is
// (tests/server/line-agent-pass.test.ts). A request the list does not name is refused.
//
// - `read`: open. The board's state with its controllers and waiting questions, the agents, the
//   controllers' recent reports, the launches and what was sent. No agent conversation, attachment,
//   terminal screen, password vault or setting.
// - `act`: open, with a request ID the board runs once (line-requests.ts): a message to a
//   controller or an agent, a new controller, waking a controller and answering a question. What a
//   request of each may hold is narrower than the route takes: `lineLimit` below.
// - `no`: refused.

export type LineRule = 'read' | 'act' | 'no';

export const LINE_PASS_RULES: Record<string, LineRule> = {
	'GET /': 'no',
	'GET /api/agents': 'read',
	'POST /api/agents/agy-confirm': 'no',
	'POST /api/agents/close': 'no',
	'POST /api/agents/closed/resume': 'no',
	'POST /api/agents/interrupt': 'no',
	'POST /api/agents/steer': 'no',
	'POST /api/agents/keys': 'no',
	'GET /api/agents/log': 'no',
	'GET /api/agents/model': 'no',
	'POST /api/agents/model': 'no',
	'POST /api/agents/model/abandon': 'no',
	'POST /api/agents/pause': 'no',
	'GET /api/agents/permission': 'no',
	'POST /api/agents/permission': 'no',
	'GET /api/agents/recorded': 'no',
	'POST /api/agents/relink': 'no',
	'GET /api/agents/screen/events': 'no',
	'POST /api/agents/screen/recover': 'no',
	'POST /api/agents/send': 'act',
	'POST /api/agents/tab/move': 'no',
	'POST /api/agents/tab/rename': 'no',
	'GET /api/agents/transcript': 'no',
	'GET /api/agents/transcript/events': 'no',
	'GET /api/agents/transcript/mine': 'no',
	'POST /api/agents/unpause': 'no',
	'GET /api/agents/workspace/close': 'no',
	'POST /api/agents/workspace/close': 'no',
	'POST /api/agents/workspace/move': 'no',
	'GET /api/alerts': 'no',
	'POST /api/alerts/[id]/dismiss': 'no',
	'GET /api/answered': 'no',
	'POST /api/answers': 'act',
	'POST /api/answers/notify': 'no',
	'GET /api/answers/request': 'no',
	'GET /api/archive': 'no',
	'POST /api/ask-user': 'no',
	'POST /api/asks/answer': 'no',
	'POST /api/asks/resend': 'no',
	'GET /api/automation': 'no',
	'POST /api/automation': 'no',
	'DELETE /api/automation/[id]': 'no',
	'PUT /api/automation/[id]': 'no',
	'POST /api/automation/[id]/carried': 'no',
	'POST /api/automation/[id]/dismiss-missed': 'no',
	'POST /api/automation/[id]/pause': 'no',
	'POST /api/automation/[id]/reply': 'no',
	'POST /api/automation/[id]/retry': 'no',
	'POST /api/automation/[id]/run': 'no',
	'GET /api/automation/[id]/runs/[run]': 'no',
	'GET /api/automation/[id]/runs/[run]/output': 'no',
	'POST /api/automation/[id]/stop': 'no',
	'POST /api/automation/[id]/trigger': 'no',
	'GET /api/board': 'read',
	'GET /api/browse': 'no',
	'POST /api/client-error': 'no',
	'POST /api/delegated/seen': 'no',
	'GET /api/demo-share': 'no',
	'PUT /api/demo-share': 'no',
	'DELETE /api/demo-share/requests/[name]': 'no',
	'POST /api/demo-share/requests/[name]/confirm': 'no',
	'POST /api/demo-share/requests/[name]/options': 'no',
	'DELETE /api/device': 'no',
	'GET /api/device': 'no',
	'GET /api/events': 'no',
	'POST /api/folder-trust': 'no',
	'POST /api/inbox/read': 'no',
	'POST /api/inbox/unread': 'no',
	'GET /api/issue-tracker': 'no',
	'GET /api/launches': 'read',
	'POST /api/launches': 'act',
	'GET /api/launches/defaults': 'no',
	'GET /api/ledger/evidence': 'no',
	'GET /api/ledger/rounds': 'no',
	'DELETE /api/line-agent-pass': 'no',
	'GET /api/line-agent-pass': 'no',
	'POST /api/line-agent-pass': 'no',
	'GET /api/line-agent/requests': 'read',
	'POST /api/login': 'no',
	'POST /api/login/enroll': 'no',
	'POST /api/login/enroll/options': 'no',
	'POST /api/login/passkey': 'no',
	'POST /api/login/passkey-error': 'no',
	'POST /api/login/passkey/options': 'no',
	'POST /api/login/passwordless': 'no',
	'POST /api/login/passwordless/options': 'no',
	'POST /api/login/test': 'no',
	'POST /api/login/totp': 'no',
	'GET /api/messages': 'read',
	'POST /api/messages': 'act',
	'GET /api/model': 'no',
	'POST /api/model': 'no',
	'GET /api/model-settings': 'no',
	'POST /api/model-settings': 'no',
	'GET /api/models': 'no',
	'DELETE /api/morari-pass': 'no',
	'GET /api/morari-pass': 'no',
	'POST /api/morari-pass': 'no',
	'GET /api/passkeys': 'no',
	'POST /api/passkeys': 'no',
	'DELETE /api/passkeys/[id]': 'no',
	'POST /api/passkeys/options': 'no',
	'GET /api/pd': 'no',
	'POST /api/pd/approve': 'no',
	'POST /api/pd/challenge': 'no',
	'POST /api/pd/deny': 'no',
	'GET /api/preauth': 'no',
	'PUT /api/preauth': 'no',
	'GET /api/push': 'no',
	'DELETE /api/push/subscription': 'no',
	'PUT /api/push/subscription': 'no',
	'GET /api/quota': 'no',
	'GET /api/quota/codex-login': 'no',
	'POST /api/quota/codex-login': 'no',
	'GET /api/quota/codex-use': 'no',
	'POST /api/quota/codex-use': 'no',
	'POST /api/quota/account': 'no',
	'POST /api/quota/redeem': 'no',
	'POST /api/quota/reserve': 'no',
	'POST /api/refresh': 'no',
	'GET /api/reports': 'read',
	'GET /api/residents': 'no',
	'GET /api/residents/[id]/conversations': 'no',
	'POST /api/residents/[id]/pause': 'no',
	'GET /api/residents/[id]/permissions': 'no',
	'POST /api/residents/[id]/permissions': 'no',
	'POST /api/residents/[id]/restart': 'no',
	'POST /api/residents/[id]/resume': 'no',
	'POST /api/residents/[id]/send': 'no',
	'GET /api/residents/[id]/transcript': 'no',
	'GET /api/residents/[id]/transcript/events': 'no',
	'GET /api/residents/[id]/transcript/mine': 'no',
	'GET /api/resources': 'no',
	'GET /api/review': 'no',
	'GET /api/skills': 'no',
	'GET /api/task-proposals': 'no',
	'GET /api/task-proposals/[id]': 'no',
	'POST /api/task-proposals/[id]/approve': 'no',
	'POST /api/task-proposals/[id]/challenge': 'no',
	'POST /api/task-proposals/[id]/reject': 'no',
	'GET /api/transcript': 'no',
	'GET /api/transcript/events': 'no',
	'GET /api/transcript/mine': 'no',
	'POST /api/translate': 'no',
	'GET /api/translate-mode': 'no',
	'PUT /api/translate-mode': 'no',
	'POST /api/unattended': 'no',
	'GET /api/unattended/settings': 'no',
	'PUT /api/unattended/settings': 'no',
	'POST /api/uploads': 'no',
	'PUT /api/uploads/[id]': 'no',
	'GET /api/uploads/file': 'no',
	'GET /api/usage-style': 'no',
	'PUT /api/usage-style': 'no',
	'POST /api/voice': 'no',
	'POST /api/voice-call': 'no',
	'DELETE /api/voice-call': 'no',
	'POST /api/voice-call/page': 'no',
	'POST /api/wake': 'act',
	'POST /api/wake/abandon': 'no',
	'GET /demo-login': 'no',
	'GET /demo-preview/[...path]': 'no',
	'GET /demo/[...path]': 'no',
	'GET /login': 'no',
	'GET /login/test': 'no',
	'GET /user.css': 'no',
};

/** What a refusal says: no host path, account, address or command in any of them. */
export const LINE_PASS_REFUSALS = {
	invalid: '通行證無效或已停用。',
	unreadable: '看板讀不出通行證設定。',
	refused: 'LINE agent 通行證不能使用這個接口。',
	consent: '這個動作要先經擁有者同意。'
} as const;

/** The pass's rule for a request's action (`passAction`); `no` for one the list does not name. */
export const lineRule = (action: string | null): LineRule => (action === null ? undefined : LINE_PASS_RULES[action]) ?? 'no';

type Body = Record<string, unknown>;
const given = (value: unknown) => value !== undefined && value !== null;

/** Why the pass may not send this body to an `act` route, whatever the route itself takes; null
 *  when it may. The pass starts controllers only, where the board would put them, in a folder
 *  that is already there: no plain agent, no `git init`, no chosen or new workspace, and no model
 *  or effort of its own, for a launch or a wake. */
const LIMITS: Record<string, (body: Body) => string | null> = {
	'POST /api/launches': (body) =>
		given(body.agent)
			? 'LINE agent 通行證只能新建主控，不能開一般 Agent。'
			: body.gitInit !== false
				? 'LINE agent 通行證不能在資料夾執行 git init。'
				: given(body.workspace)
					? 'LINE agent 通行證不能指定或新建工作區。'
					: given(body.model) || given(body.effort)
						? 'LINE agent 通行證不能指定模型或 effort。'
						: null,
	'POST /api/wake': (body) => (given(body.model) || given(body.effort) ? 'LINE agent 通行證不能指定模型或 effort。' : null)
};
export const lineLimit = (action: string, body: Body): string | null => LIMITS[action]?.(body) ?? null;

/** The most a text of the pass may be, in UTF-8 bytes. The board types a text into a client, or
 *  hands it to the helper, as one command argument, of which the system takes 131072 bytes; past
 *  that the command cannot start. A device's text has no limit of the board's and fails there. */
export const LINE_TEXT_MAX_BYTES = 100_000;

/** Whether a text of this body (`text`, an answer's `note`) is longer than the pass may send. */
export const lineTextTooLong = (body: Body): boolean =>
	[body.text, body.note].some((value) => typeof value === 'string' && Buffer.byteLength(value, 'utf8') > LINE_TEXT_MAX_BYTES);

/** Whether this body asks for something only the owner's consent opens, as far as the request
 *  itself tells: a controller started unattended. A question's class is read with the answer
 *  (answer.ts): one that needs consent or cannot be classed takes it too. */
export const needsConsent = (action: string, body: Body): boolean => action === 'POST /api/launches' && body.mode === 'unattended';
