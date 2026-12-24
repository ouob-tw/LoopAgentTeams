// The 常駐 Agent tab (#1012): what a resident agent's card and page show, from its registration, its
// service's state and the last status it reported (format version 1). No message text, names, chat
// IDs or paths are part of it.

export type ResidentAction = 'pause' | 'resume' | 'restart';

export const RESIDENT_RESULTS = {
	replied: '已回覆',
	draft_pending: '草稿待同意',
	draft_sent: '草稿已送出',
	draft_dropped: '草稿已作廢',
	failed: '失敗',
	unknown: '結果不確定'
} as const;
export type ResidentResult = keyof typeof RESIDENT_RESULTS;

export interface ResidentStatus {
	activity: 'idle' | 'working' | 'blocked';
	since: string | null;
	reason: 'quota' | 'login' | null;
	retryAt: string | null;
	paused: boolean;
	/** Null when the agent cannot know it, as while it cannot be reached. */
	waiting: number | null;
	needsYou: { drafts: number[]; gaveUp: number };
	connections: { name: string; ok: boolean; since: string | null }[];
	model: string | null;
	lastDoneAt: string | null;
	recent: { at: string; result: ResidentResult; draft: number | null; ms: number | null; failure: string | null }[];
}

export interface ResidentView {
	id: string;
	name: string;
	/** The registration file cannot be used: why. Nothing else is known of this one. */
	broken: string | null;
	/** Whether systemd says the service runs; null before the first check. */
	serviceActive: boolean | null;
	/** Why the last check's status could not be read; `status` is then the last one read. */
	readError: string | null;
	status: ResidentStatus | null;
	/** When the status shown was read, and when the last check ended (ISO). */
	statusAt: string | null;
	checkedAt: string | null;
	/** The action running now. */
	busy: ResidentAction | null;
	/** Whether it lists its conversations, and whether it takes what the user says (#1034). */
	chats: boolean;
	sends: boolean;
	/** Whether it lists permissions that can be changed here (#1068). */
	permissions: boolean;
}

export interface ResidentsSnapshot {
	revision: number;
	residents: ResidentView[];
}

export const EMPTY_RESIDENTS: ResidentsSnapshot = { revision: 0, residents: [] };

/** Past this age the page says when the shown data was checked. */
export const STALE_MS = 30_000;

export type ResidentKind = 'broken' | 'checking' | 'down' | 'unreadable' | 'paused' | 'blocked' | 'working' | 'needs' | 'idle';
export type ResidentTone = 'ok' | 'info' | 'warn' | 'bad' | 'muted';

export interface ResidentState {
	kind: ResidentKind;
	icon: string;
	label: string;
	tone: ResidentTone;
}

export const needsCount = (view: ResidentView) => (view.status ? view.status.needsYou.drafts.length + view.status.needsYou.gaveUp : 0);

/** What is waiting for the user, as words: empty when nothing is. */
export function needsText(view: ResidentView): string {
	const needs = view.status?.needsYou;
	if (!needs) return '';
	return [needs.drafts.length ? `${needs.drafts.length} 則草稿` : '', needs.gaveUp ? `${needs.gaveUp} 次放棄重試` : ''].filter(Boolean).join('、');
}

/** The one state a card shows: the first that holds, in the Spec's order (#1009). */
export function residentState(view: ResidentView): ResidentState {
	const state = (kind: ResidentKind, icon: string, tone: ResidentTone, label: string): ResidentState => ({ kind, icon, tone, label });
	if (view.broken) return state('broken', '✕', 'bad', '登記檔有問題');
	if (view.serviceActive === null) return state('checking', '…', 'muted', '讀取中');
	const status = view.status;
	// A connection is known only from a status just read; an old one says nothing about now.
	const lost = view.readError ? undefined : status?.connections.find((connection) => !connection.ok);
	if (!view.serviceActive) return state('down', '✕', 'bad', '異常：Agent 服務沒在跑');
	if (lost) return state('down', '✕', 'bad', `異常：${lost.name}中斷`);
	if (view.readError || !status) return state('unreadable', '?', 'bad', '無法讀取');
	if (status.paused) {
		if (status.activity === 'working') return state('paused', '‖', 'muted', '暫停中，正在完成這一批');
		return state('paused', '‖', 'muted', status.waiting === null ? '已暫停・等候數不明' : status.waiting ? `已暫停・${status.waiting} 則訊息等候` : '已暫停');
	}
	if (status.activity === 'blocked') return state('blocked', '!', 'warn', status.reason === 'login' ? '登入失效' : '額度用完');
	if (status.activity === 'working') return state('working', '▶', 'info', '處理中');
	if (needsCount(view)) return state('needs', '!', 'warn', `需要你・${needsText(view)}`);
	return state('idle', '○', 'ok', '待命');
}

/** Whether the tab's number counts this agent: something of it waits for the user. */
export const wantsYou = (view: ResidentView) => needsCount(view) > 0;

/** The card's second line. */
export function residentLine(view: ResidentView, time: (iso: string) => string, now: number): string {
	if (view.broken) return view.broken;
	const status = view.status;
	const { kind } = residentState(view);
	if (kind === 'unreadable') return view.statusAt ? `最後成功檢查 ${time(view.statusAt)}` : '還沒有成功檢查過';
	if (!status) return '';
	if (kind === 'down') {
		const lost = status.connections.find((connection) => !connection.ok);
		if (lost) return lost.since ? `${time(lost.since)} 起中斷` : '中斷時間不明';
		return view.statusAt ? `最後成功檢查 ${time(view.statusAt)}` : '';
	}
	if (kind === 'paused') return '恢復後處理';
	if (kind === 'blocked') return status.retryAt ? `${time(status.retryAt)} 再試` : '';
	if (kind === 'working') return status.since ? `已 ${duration(now - Date.parse(status.since))}` : '開始時間不明';
	return status.lastDoneAt ? `${time(status.lastDoneAt)} 處理` : '上次處理時間不明';
}

export function duration(ms: number): string {
	const seconds = Math.max(0, Math.round(ms / 1000));
	if (seconds < 60) return `${seconds} 秒`;
	if (seconds < 3600) return `${Math.floor(seconds / 60)} 分鐘`;
	return `${Math.floor(seconds / 3600)} 小時`;
}

/** A Taiwan time: the clock alone today, with the date on another day. */
export function residentTime(iso: string, timeZone: string, now: number): string {
	const day = (value: number) => new Date(value).toLocaleDateString('zh-TW', { timeZone, month: 'numeric', day: 'numeric' });
	const at = Date.parse(iso);
	const clock = new Date(at).toLocaleTimeString('zh-TW', { timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
	return day(at) === day(now) ? clock : `${day(at)} ${clock}`;
}
