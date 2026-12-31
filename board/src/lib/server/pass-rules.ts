// What the Morari pass may do (ADR 0017), by `METHOD /route/id`, checked before any route runs.
// Every route method and page of the board is listed here in one of these classes, and a test fails
// until a new one is (tests/server/morari-pass.test.ts). A request the table does not list is refused.
//
// - `pass`: 通行證可用, open now.
// - `later`: 通行證可用, not open yet: refused until its ticket opens it by changing the word to `pass`.
// Each entry also names the action in a few words: what the settings show of a use, with no address.
// - `passkey`: 需要 passkey: the user's own passkey approves it; the pass can only ask the user.
// - `device`: 只限登入裝置: other people's chats with a resident agent, speaking to it as the owner, what each person may use of it, the Codex switches, and logging a Codex account in.
// - `login`: 登入管理: logins, devices, passkeys, TOTP and password, and the pass itself.
//
// Reads are open; the streams and the page are left `later`: a stream outlives a disabled pass, and
// the page is for a browser, whose data is the same reads. A route whose uses differ (a demo with an
// agent's share request waiting may not be published directly) is `pass` here and refuses that use
// itself.

export type PassClass = 'pass' | 'later' | 'passkey' | 'device' | 'login';

/** Each route's class, then what it does in a few words, as the settings show a use of the pass. */
export const PASS_RULES: Record<string, [PassClass, string]> = {
	// --- Reads -----------------------------------------------------------------------------------
	'GET /api/agents': ['pass', '讀 Agent 清單'],
	'GET /api/agents/log': ['pass', '讀 Agent 紀錄'],
	'GET /api/agents/model': ['pass', '讀 Agent 模型'],
	'GET /api/agents/permission': ['pass', '讀 Agent 權限模式'],
	'GET /api/agents/recorded': ['pass', '讀 Agent 已記下的題'],
	'GET /api/agents/transcript': ['pass', '讀 Agent 對話'],
	'GET /api/agents/transcript/mine': ['pass', '讀 Agent 對話中我的訊息'],
	'GET /api/agents/workspace/close': ['pass', '讀工作區內容'],
	'GET /api/alerts': ['pass', '讀紅卡'],
	'GET /api/answered': ['pass', '讀已答的題'],
	'GET /api/archive': ['pass', '讀已封存回報'],
	'GET /api/automation': ['pass', '讀週期任務'],
	'GET /api/automation/[id]/runs/[run]': ['pass', '讀任務執行紀錄'],
	'GET /api/automation/[id]/runs/[run]/output': ['pass', '讀任務執行輸出'],
	'GET /api/board': ['pass', '讀看板狀態'],
	'GET /api/browse': ['pass', '讀資料夾'],
	'GET /api/demo-share': ['pass', '讀示意頁分享'],
	'GET /api/issue-tracker': ['pass', '讀票號連結設定'],
	'GET /api/launches': ['pass', '讀新建紀錄'],
	'GET /api/launches/defaults': ['pass', '讀新建預設'],
	'GET /api/ledger/evidence': ['pass', '讀任務總表證據'],
	'GET /api/ledger/rounds': ['pass', '讀任務總表'],
	'GET /api/messages': ['pass', '讀傳話紀錄'],
	'GET /api/model': ['pass', '讀主控模型'],
	'GET /api/model-settings': ['pass', '讀模型設定'],
	'GET /api/models': ['pass', '讀可選的模型'],
	'GET /api/pd': ['pass', '讀密碼庫請求'],
	'GET /api/preauth': ['pass', '讀預先授權'],
	'GET /api/quota': ['pass', '讀額度與可兌換的重置'],
	'GET /api/quota/codex-use': ['pass', '讀 Codex 開關'],
	'GET /api/reports': ['pass', '讀主控最近回報'],
	'GET /api/residents': ['pass', '讀常駐 Agent'],
	'GET /api/resources': ['pass', '讀資源'],
	'GET /api/review': ['pass', '讀審查'],
	'GET /api/skills': ['pass', '讀技能'],
	'GET /api/task-proposals': ['pass', '讀任務提案'],
	'GET /api/task-proposals/[id]': ['pass', '讀一筆任務提案'],
	'GET /api/transcript': ['pass', '讀主控對話'],
	'GET /api/transcript/mine': ['pass', '讀主控對話中我的訊息'],
	'GET /api/translate-mode': ['pass', '讀翻譯設定'],
	'GET /api/unattended/settings': ['pass', '讀無人模式設定'],
	'GET /api/uploads/file': ['pass', '讀附件'],
	'GET /api/usage-style': ['pass', '讀用量列設定'],
	'GET /demo/[...path]': ['pass', '讀示意頁'],
	'GET /demo-preview/[...path]': ['later', '預覽示意頁'],
	'GET /user.css': ['pass', '讀自訂樣式'],
	'GET /': ['later', '開看板頁面'],
	// Carries the voice conversation (#1119), which no pass may read: leave that out before opening it.
	'GET /api/events': ['later', '看板即時更新'],
	'GET /api/agents/screen/events': ['later', 'Agent 終端即時畫面'],
	'GET /api/agents/transcript/events': ['later', 'Agent 對話即時更新'],
	'GET /api/transcript/events': ['later', '主控對話即時更新'],

	// --- Answers (#873) --------------------------------------------------------------------------
	// An answer through the pass is the user's own, recorded with the source Morari 助理 and the
	// assistant's request ID, which the lookup finds it by. An agent's ask or tool-permission request
	// answered through the pass is marked Morari 助理 in that agent's operation record (#874).
	'POST /api/answers': ['pass', '回答待答題'],
	'GET /api/answers/request': ['pass', '依請求編號查答覆'],
	// What became of a request the LINE agent pass sent (line-requests.ts): a read like the logs.
	'GET /api/line-agent/requests': ['pass', '依請求編號查 LINE agent 的請求'],
	'POST /api/answers/notify': ['pass', '重新通知主控答覆'],
	'POST /api/asks/answer': ['pass', '回答 Agent 提問或權限請求'],
	'POST /api/asks/resend': ['pass', '重送 Agent 提問'],
	'POST /api/inbox/read': ['pass', '標已讀'],
	'POST /api/inbox/unread': ['pass', '標未讀'],

	// --- Agents (#874) ---------------------------------------------------------------------------
	// Done as the user does them on the board; the sent log marks each one the pass made Morari 助理.
	'POST /api/agents/agy-confirm': ['device', '確認接回的 agy 權限模式'],
	'POST /api/agents/send': ['pass', '傳話給 Agent'],
	'POST /api/agents/keys': ['pass', '對 Agent 按鍵'],
	'POST /api/agents/interrupt': ['pass', '中斷 Agent'],
	'POST /api/agents/steer': ['pass', '插隊 Agent 的列隊訊息'],
	'POST /api/agents/close': ['pass', '關閉 Agent'],
	'POST /api/agents/closed/resume': ['pass', '接回已關閉的 Agent'],
	'POST /api/agents/model': ['pass', '換 Agent 模型'],
	'POST /api/agents/model/abandon': ['pass', '放棄換模型'],
	'POST /api/agents/pause': ['pass', '暫停 Agent 通訊'],
	'POST /api/agents/unpause': ['pass', '恢復 Agent 通訊'],
	'POST /api/agents/permission': ['pass', '切換 Agent 權限模式'],
	'POST /api/agents/relink': ['pass', '重新連結 Agent'],
	'POST /api/agents/screen/recover': ['pass', '修復終端畫面'],
	'POST /api/agents/tab/move': ['pass', '搬移分頁'],
	'POST /api/agents/tab/rename': ['pass', '改分頁名稱'],
	'POST /api/agents/workspace/close': ['pass', '關閉工作區'],
	'POST /api/agents/workspace/move': ['pass', '搬移工作區'],
	'POST /api/launches': ['pass', '新建主控或 Agent'],
	'POST /api/messages': ['pass', '傳話給主控'],
	'POST /api/model': ['pass', '換主控模型'],
	'POST /api/wake': ['pass', '喚醒主控'],
	'POST /api/wake/abandon': ['pass', '放棄喚醒'],
	// Answering trusts a folder for real: the user's own device only, not the Morari pass.
	'POST /api/folder-trust': ['passkey', '回答資料夾信任確認'],
	'POST /api/delegated/seen': ['pass', '標委派已看'],

	// --- Settings and other actions (#880) -------------------------------------------------------
	// Done as the user does them on the board. Pre-authorization and unattended settings go through
	// the same helper, whose branch, version and test-evidence checks a later push or deploy still
	// meets. Each rejection, automation save and unattended grant change the pass makes says so
	// where it is written down. A demo with an agent's share request waiting, or whose request
	// cannot be read, is not published directly (routes/api/demo-share).
	'PUT /api/preauth': ['pass', '改預先授權'],
	'POST /api/unattended': ['pass', '開關無人模式'],
	'PUT /api/unattended/settings': ['pass', '改無人模式設定'],
	'POST /api/automation': ['pass', '新增週期任務'],
	'PUT /api/automation/[id]': ['pass', '改週期任務'],
	'DELETE /api/automation/[id]': ['pass', '刪除週期任務'],
	'POST /api/automation/[id]/pause': ['pass', '暫停或恢復週期任務'],
	'POST /api/automation/[id]/run': ['pass', '立即執行週期任務'],
	'POST /api/automation/[id]/stop': ['pass', '停止週期任務'],
	'POST /api/automation/[id]/reply': ['pass', '回覆週期任務'],
	'POST /api/automation/[id]/carried': ['pass', '標週期任務已接手'],
	'POST /api/automation/[id]/dismiss-missed': ['pass', '略過錯過的執行'],
	'POST /api/automation/[id]/trigger': ['pass', '觸發事件任務'],
	'POST /api/automation/[id]/retry': ['pass', '重試週期任務'],
	'POST /api/residents/[id]/pause': ['pass', '暫停常駐 Agent'],
	'POST /api/residents/[id]/resume': ['pass', '恢復常駐 Agent'],
	'POST /api/residents/[id]/restart': ['pass', '啟動或重新啟動常駐 Agent'],
	'POST /api/alerts/[id]/dismiss': ['pass', '關掉紅卡'],
	'POST /api/pd/deny': ['pass', '拒絕密碼庫請求'],
	'POST /api/task-proposals/[id]/reject': ['pass', '拒絕任務提案'],
	'PUT /api/demo-share': ['pass', '公開或收回示意頁'],
	'DELETE /api/demo-share/requests/[name]': ['pass', '拒絕示意頁分享請求'],
	'PUT /api/usage-style': ['pass', '改用量列設定'],
	'PUT /api/translate-mode': ['pass', '改翻譯設定'],
	'POST /api/quota/redeem': ['pass', '兌換額度'],
	'POST /api/quota/account': ['pass', '改 Codex 帳號權重或啟用'],
	'POST /api/quota/reserve': ['pass', '改 Codex 帳號保留額度'],
	'POST /api/refresh': ['pass', '重新整理看板'],
	'POST /api/translate': ['pass', '翻譯'],
	'POST /api/voice': ['pass', '語音轉文字'],
	'POST /api/uploads': ['pass', '上傳附件'],
	'PUT /api/uploads/[id]': ['pass', '上傳附件內容'],
	'POST /api/client-error': ['pass', '回報頁面錯誤'],

	// --- 請使用者處理 (#875) ----------------------------------------------------------------------
	// What needs a passkey below, the pass can only push to the user's devices, opening that item.
	'POST /api/ask-user': ['pass', '請使用者處理'],

	// --- 需要 passkey ------------------------------------------------------------------------------
	'POST /api/pd/challenge': ['passkey', '核准密碼庫請求'],
	'POST /api/pd/approve': ['passkey', '核准密碼庫請求'],
	'POST /api/task-proposals/[id]/challenge': ['passkey', '核准任務提案'],
	'POST /api/task-proposals/[id]/approve': ['passkey', '核准任務提案'],
	'POST /api/demo-share/requests/[name]/options': ['passkey', '核准示意頁分享'],
	'POST /api/demo-share/requests/[name]/confirm': ['passkey', '核准示意頁分享'],

	// --- 只限登入裝置 (#1034) -----------------------------------------------------------------------
	'GET /api/residents/[id]/conversations': ['device', '讀常駐 Agent 的對話清單'],
	'GET /api/residents/[id]/transcript': ['device', '讀常駐 Agent 對話'],
	'GET /api/residents/[id]/transcript/events': ['device', '常駐 Agent 對話即時更新'],
	'GET /api/residents/[id]/transcript/mine': ['device', '讀常駐 Agent 對話中我的訊息'],
	'POST /api/residents/[id]/send': ['device', '傳話給常駐 Agent'],
	'GET /api/residents/[id]/permissions': ['device', '讀常駐 Agent 的權限'],
	'POST /api/residents/[id]/permissions': ['device', '變更常駐 Agent 的權限'],
	// Logging a Codex account in to CPA; the read has OpenAI's login address (#1109).
	'GET /api/quota/codex-login': ['device', '讀 Codex 登入進度'],
	'POST /api/quota/codex-login': ['device', '登入 Codex 帳號'],
	// Whether new agents and advisor votes may use Codex (#1073).
	'POST /api/quota/codex-use': ['device', '改 Codex 開關'],
	// Which model each alias and fixed use is; a trial spends quota (#1079).
	'POST /api/model-settings': ['device', '改模型設定'],

	// The voice assistant's call (#1119): only a logged-in device speaks with it or controls it.
	'POST /api/voice-call': ['device', '開始語音通話'],
	'POST /api/voice-call/page': ['device', '語音通話的頁面回報'],
	'DELETE /api/voice-call': ['device', '結束語音通話'],

	// --- 登入管理 ----------------------------------------------------------------------------------
	'GET /login': ['login', '登入'],
	'GET /login/test': ['login', '測試用登入'],
	'POST /api/login': ['login', '登入'],
	'POST /api/login/test': ['login', '測試用登入'],
	'POST /api/login/totp': ['login', '登入'],
	'POST /api/login/passkey': ['login', '登入'],
	'POST /api/login/passkey/options': ['login', '登入'],
	'POST /api/login/passkey-error': ['login', '登入'],
	'POST /api/login/enroll': ['login', '登記 passkey'],
	'POST /api/login/enroll/options': ['login', '登記 passkey'],
	'POST /api/login/passwordless': ['login', '登入'],
	'POST /api/login/passwordless/options': ['login', '登入'],
	'GET /api/device': ['login', '讀登入裝置'],
	'DELETE /api/device': ['login', '登出'],
	'GET /api/passkeys': ['login', '讀 passkey'],
	'POST /api/passkeys': ['login', '登記 passkey'],
	'POST /api/passkeys/options': ['login', '登記 passkey'],
	'DELETE /api/passkeys/[id]': ['login', '刪除 passkey'],
	// A login device's own notifications.
	'GET /api/push': ['login', '讀推播設定'],
	'PUT /api/push/subscription': ['login', '開啟推播'],
	'DELETE /api/push/subscription': ['login', '關閉推播'],
	// The demo address's login, handed over from a logged-in device.
	'GET /demo-login': ['login', '登入示意頁網址'],
	'GET /api/morari-pass': ['login', '讀通行證'],
	'POST /api/morari-pass': ['login', '產生通行證'],
	'DELETE /api/morari-pass': ['login', '停用通行證'],
	// The LINE agent pass (ADR 0018) is managed by a logged-in device alone, as this one is.
	'GET /api/line-agent-pass': ['login', '讀 LINE agent 通行證'],
	'POST /api/line-agent-pass': ['login', '產生 LINE agent 通行證'],
	'DELETE /api/line-agent-pass': ['login', '停用 LINE agent 通行證'],
};

/** What the refusal says, by why: no host path, account, address or command in any of them. */
export const PASS_REFUSALS = {
	invalid: '通行證無效或已停用。',
	unreadable: '看板讀不出通行證設定。',
	later: '通行證還不能做這個動作。',
	passkey: '這個動作要使用者本人在看板用 passkey 完成。',
	device: '這個動作只能用已登入的裝置，通行證不能做。',
	login: '通行證不能管理登入、裝置、passkey 或通行證本身。',
	unlisted: '通行證不能使用這個接口。'
} as const;

/** The rule's key for a request: HEAD is a GET; null for an address no route answers. */
export const passAction = (method: string, routeId: string | null): string | null =>
	routeId === null ? null : `${method === 'HEAD' ? 'GET' : method} ${routeId}`;

/** Why the pass may not make this request, or null when it may. */
export function passRefusal(action: string | null): Exclude<keyof typeof PASS_REFUSALS, 'invalid' | 'unreadable'> | null {
	const rule = action === null ? undefined : PASS_RULES[action]?.[0];
	if (rule === 'pass') return null;
	return rule ?? 'unlisted';
}

/** The request's action as the settings show it: a few words, never the address. */
export const passActionName = (action: string | null): string => (action === null ? '' : PASS_RULES[action]?.[1]) || '不在清單的請求';
