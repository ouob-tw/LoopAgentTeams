// What the user does to an agent on the Herdr 分頁: the shared shapes of its operation record.
import type { Agent, Controller } from './types.ts';
import type { KeyCounts } from './screen.ts';
import type { ActingVia } from './answers.ts';

/** What was done: text typed into the agent's input box, its turn interrupted, it closed, its
 *  Herdr tab moved or renamed, it brought back from the 已關閉 section, its HCOM link paused or
 *  resumed, it restarted to link it to HCOM, its board ask answered, its Claude permission mode switched with Shift+Tab,
 *  a whole Herdr workspace closed from its heading, or its queued messages sent at once (插隊). */
export type AgentActionKind = 'send' | 'interrupt' | 'close' | 'move' | 'rename' | 'resume' | 'pause' | 'unpause' | 'relink' | 'board-ask' | 'permission' | 'close-workspace' | 'keys' | 'unattended' | 'steer';

/** A Claude permission switch: the mode its screen showed first (null when it could not be read),
 *  the one asked for, the one it was left in (null when not known), how many times Shift+Tab was
 *  pressed, every mode the screen showed on the way, and how it ended (`back`: a whole round went
 *  by without the target). */
export interface PermissionSwitch {
	from: string | null;
	to: string;
	mode: string | null;
	presses: number;
	seen: string[];
	outcome: 'reached' | 'back' | 'stopped' | 'already' | 'refused';
}

/** One line of the board's sent log: one attempt at an action on an agent, made or refused. */
export interface AgentAction {
	id: string;
	kind: 'agent-action';
	action: AgentActionKind;
	time: string;
	/** The agent's session ID; empty for a tab moved or renamed from a card Herdr gave no session yet. */
	agentId: string;
	/** The name the tab listed it under then; empty when it was not listed. */
	name: string;
	/** Which command carried it: hcom's (input, kill or stop) or Herdr's; null when it was refused first. */
	route: 'hcom' | 'herdr' | null;
	/** The Herdr pane it was in then; null when it was not listed. */
	pane: string | null;
	/** The text sent, or what a tab move, a rename, a resume or a pause's resume typed, or a board
	 *  ask's questions with their answers; null for an interrupt, a close or a pause. */
	text: string | null;
	/** On a send: when typing it began; `time` is when it was over. Missing in lines from before #1091. */
	typedAt?: string;
	ok: boolean;
	/** The user removed this LAT controller's binding after its pane was gone. */
	controllerClosed?: true;
	/** Why it was not done; null when it was. */
	error: string | null;
	/** Set on a permission switch. */
	permission?: PermissionSwitch;
	/** The test device that did it (`board test-login`); absent for a password device. */
	testDevice?: { id: string; label: string };
	/** Set on a 插隊 that found nothing waiting any more: no key was pressed. */
	alreadyDelivered?: true;
	/** Set on key presses from the 終端分頁 and on a 插隊: the kinds typed in and how many, never the text. */
	keys?: KeyCounts;
	/** Set on an unattended-mode change: the form's request line it answers, none for 關掉. */
	request?: string;
	/** Set when the Morari pass made it for the user (ADR 0017); absent for the user's own. */
	via?: ActingVia;
}

/** What the agent endpoints answer for every attempt they made or refused. */
export interface AgentActionResponse {
	ok: boolean;
	reason: string | null;
	entry: AgentAction;
	/** Set when the attempt could not be written to the sent log. */
	logError: string | null;
	/** An unattended grant change only: the revision of the last snapshot sent to the pages once the
	 *  new mode is in it; null when the write failed or nothing more will be pushed for it. */
	revision?: number | null;
}

export const AGENT_ACTION_LABEL: Record<AgentActionKind, string> = {
	send: '傳話',
	interrupt: '中斷',
	close: '關閉',
	move: '調整分頁順序',
	rename: '改分頁名稱',
	resume: '接回',
	pause: '暫停通訊',
	unpause: '恢復通訊',
	relink: '重新啟動並接回 HCOM',
	'board-ask': '看板提問',
	permission: '切換權限模式',
	'close-workspace': '關閉工作區',
	keys: '終端按鍵',
	unattended: '無人模式',
	steer: '插隊'
};

/** Whether the controller's turn can be interrupted from its page: its own agent entry (same session
 *  ID) is in a Herdr pane and its client is in a turn, whatever its LAT status or binding. hcom tells
 *  the turn (active or blocked); for one hcom does not list, Herdr does, as for any agent. */
export function controllerInterruptible(controller: Pick<Controller, 'id'>, agents: Agent[]): boolean {
	const agent = agents.find((candidate) => candidate.id === controller.id);
	if (!agent?.inHerdr || agent.switch) return false;
	if (agent.statusSource === 'hcom') return agent.status === 'working' || agent.status === 'blocked';
	return agent.status !== 'idle' && agent.status !== 'done';
}

export const AGENT_HCOM_UNKNOWN_REASON =
	'HCOM 連線無法確認：hcom 的清單讀不到，不知道這個 Agent 有沒有接 HCOM，沒有送出；讀到清單後就能傳話與關閉，中斷不受影響。';

export const AGENT_HCOM_UNKNOWN_CLOSE_REASON =
	'HCOM 連線無法確認：hcom 的清單讀不到，不知道該用 hcom 還是 Herdr 關閉這個 Agent，沒有關閉；讀到清單後就能關閉。';

export const AGENT_OWN_PANE_REASON = '這個 Agent 所在的 Herdr 窗格就是看板自己所在的窗格，關閉會連看板一起關掉，沒有關閉。';

export const AGENT_OWN_PANE_KEYS_REASON = '這個 Agent 所在的 Herdr 窗格就是看板自己所在的窗格，不從終端分頁送按鍵。';

export const WORKSPACE_OWN_REASON = '看板自己所在的窗格就在這個工作區裡，關閉會連看板一起關掉，不提供關閉。';
export const WORKSPACE_GONE_REASON = '工作區已不在 Herdr 的清單上';

/** What 插隊 (`POST /api/agents/steer`) answers: `alreadyDelivered` when nothing was waiting any more
 *  and no key was pressed. `entry` is null only when the time ran out before the attempt was over;
 *  it is logged once it is. */
export interface SteerResponse extends Omit<AgentActionResponse, 'entry'> {
	entry: AgentAction | null;
	alreadyDelivered?: true;
}

/** What the operation record says of a 插隊 with nothing left waiting. */
export const STEER_DELIVERED_TEXT = '訊息已送達，無須插隊，請查看對話紀錄。';

/** Every reason 插隊 itself gives, in one place. */
export const STEER_REASON = {
	unsupported: '此客戶端不支援插隊，請至終端分頁操作。',
	ownPane: '此為看板所在窗格，無法執行插隊。',
	paneReadFailed: '無法讀取窗格畫面，未執行插隊，請至終端分頁確認後再試。',
	/** Its queue shows on the screen, but none of its messages can be read off it. */
	unreadable: '無法讀取列隊訊息，未執行插隊，請至終端分頁確認後再試。',
	/** Codex: the latest queued message is not the one the page showed. */
	targetChanged: '列隊內容已變更，未執行插隊，請確認最新訊息後再試。',
	draft: '終端輸入框尚有草稿，未執行插隊，請先清空後再試。',
	inputUnreadable: '無法確認輸入框狀態，未執行插隊，請至終端分頁查看後再試。',
	/** Time ran out before any key was pressed. */
	timedOut: '請求逾時，未送出插隊按鍵，請稍後再試。',
	keyFailed: '插隊按鍵送出失敗，請至終端分頁確認後再試。',
	/** Codex: taken back into the input box, but not sent from there. */
	leftInInput: '訊息已移回輸入框但尚未送出，請至終端分頁確認並按 Enter。',
	/** The keys were or may have been pressed; what became of the message was not seen. */
	unconfirmed: '已送出插隊但尚未確認生效，重試前請先查看終端分頁。',
	/** The page's: no answer from the board, so not even whether a key was pressed is known. */
	transportUncertain: '無法確認插隊結果，重試前請先查看終端分頁。'
} as const;

/** What closing a workspace takes with it, as the user confirms it. */
export interface WorkspaceContents {
	label: string;
	agents: number;
	tabs: number;
	/** The board's own pane is in it, so it is not closed. */
	own: boolean;
}

export function workspaceCloseConfirmText(contents: Pick<WorkspaceContents, 'label' | 'agents' | 'tabs'>): string {
	return `關閉工作區「${contents.label}」？裡面的 ${contents.agents} 個 Agent 和 ${contents.tabs} 個分頁（含終端機分頁）會一起關掉。`;
}

export const AGENT_OWN_PANE_PAUSE_REASON = '這個 Agent 所在的 Herdr 窗格就是看板自己所在的窗格，沒有暫停通訊。';

export const AGENT_OWN_PANE_RELINK_REASON = '這個 Agent 所在的 Herdr 窗格就是看板自己所在的窗格，沒有重新啟動。';

/** On the page of an agent whose process has no hcom hooks. */
export const AGENT_NO_HOOKS_TEXT = '它沒有經 hcom 啟動，要重新啟動才能接回 HCOM。對話、HCOM 名稱和所在分頁都會保留。';
export const RELINKING_TEXT = '正在重新啟動並接回 HCOM，舊程序結束後它會暫時不在 Herdr 的清單上⋯';
export const AGENT_NO_HOOKS_PAUSE_REASON = '它沒有經 hcom 啟動，暫停後接不回來，沒有暫停通訊；要接 HCOM 請按「重新啟動並接回 HCOM」。';
export const AGENT_NO_HOOKS_WAKE_REASON = '它還在執行，只是沒有經 hcom 啟動，接回會多開一個程序，沒有接回；請按「重新啟動並接回 HCOM」。';
export const AGENT_RUNNING_WAKE_REASON = 'Herdr 上它還在執行，接回會多開一個程序，沒有接回。';
export const AGENT_NO_HOOKS_UNPAUSE_REASON = '它沒有經 hcom 啟動，打接回指令也連不上，沒有送出；請按「重新啟動並接回 HCOM」。';

/** What pausing the HCOM link does, in the info beside the pause and resume. */
export const AGENT_PAUSE_POINTS = [
	'暫停後其他 Agent 傳來的訊息會直接失敗、不會排隊。',
	'你在看板上親手傳的話照常送得進去。',
	'LAT 監控暫停期間不會催促它。',
	'恢復時用原名稱接回，它會跑一個很短的回合。'
];

/** What closing the agent does, and whether the board can bring its conversation back after. */
export function agentCloseConfirmText(agent: Pick<Agent, 'hcom' | 'hcomName' | 'controller'>): string {
	const what = agent.hcom === 'linked' ? `關閉這個 Agent（hcom kill @${agent.hcomName}，連同它的 Herdr 分頁）？` : '關閉這個 Agent 和它的 Herdr 分頁？';
	if (agent.controller) return `${what}它是 LAT 主控，關閉後可以從主控資訊頁喚醒接回。`;
	if (agent.hcom === 'linked' || agent.hcom === 'paused') return `${what}有對話紀錄的話，關閉後 7 天內可以從清單底部的「已關閉」接回。`;
	return `${what}它沒有接 HCOM，關閉後看板沒辦法把這段對話接回來，要接回只能你自己在終端機操作。`;
}
