// Waking an ended controller from the board: the shapes shared by the server and the page, and the
// texts a wake is shown with. While its client is still running the text is typed into its input
// box; once the client is gone, hcom resumes the conversation in a new Herdr tab with the text as
// its first message.
import type { ModelChoice } from './models.ts';
import type { ActingVia } from './answers.ts';

/** How the text was delivered: typed into the running client, or as the first message of a resume. */
export type WakeRoute = 'inject' | 'resume';

/**
 * What became of one wake: `sent` typed into the running client; `started` resumed and reported
 * ready (exit 0); `pending` resumed but still starting, waiting on the user, or out of time (exit 2
 * or a timeout); `failed` tried and failed; `refused` nothing was tried.
 */
export type WakeOutcome = 'sent' | 'started' | 'pending' | 'failed' | 'refused';

/** One wake in the board's sent log. */
export interface SentWake {
	id: string;
	kind: 'wake';
	time: string;
	/** The controller's session ID: the session a resume asks hcom for. */
	controllerId: string;
	hcomName: string;
	/** The text as it was sent: a leading `/lat` is `$lat` for a Codex controller. */
	text: string;
	/** Null when nothing was tried. */
	route: WakeRoute | null;
	herdrWorkspace: string | null;
	herdrWorkspaceLabel: string | null;
	workspaceCreated: boolean;
	/** The name the resume output gave the agent, when it gave one: hcom keeps the controller's
	 *  name when it had one, so this is usually the same. */
	resumedName: string | null;
	/** The Herdr pane the resumed client runs in, when hcom's agent list or Herdr showed one. */
	pane: string | null;
	/** Herdr panes that ran the session before the resume, so none of them is taken for the resumed
	 *  client's. Missing when there were none. */
	earlierPanes?: string[];
	/** Client arguments added after the resume's own flags: the model and effort chosen. */
	extraArgs: string[];
	/** The model and effort chosen for a resume; missing on wakes logged before there was a choice. */
	choice?: ModelChoice;
	/** The resolved effort passed along because the choice changed the model and kept
	 *  the effort; null when it was not known. Missing when nothing was carried. */
	carriedEffort?: string | null;
	/** The settings actually passed to the native client, effective once the resume starts. */
	nativeSettings?: { time: string; pair: ModelChoice };
	/** The model switch this resume carries out; it has no text then. Null or missing for a wake. */
	switchId?: string | null;
	/** The client being resumed, including resumes without a first message. */
	resumeClient?: string;
	/** The pane left in the switched client's old tab that the resume runs it in, so its tab is not
	 *  moved; missing when it opens a new tab. */
	holdPane?: string;
	outcome: WakeOutcome;
	/** Why it failed or was refused, or what hcom said about a resume not known to be ready. */
	error: string | null;
	/** Client requested by the resume, even when it sends no message. */
	client?: string;
	/** The client whose conversation record tells whether a resume's text arrived. Missing without a
	 *  text, for a model switch, and on entries logged before that was looked up. */
	messageClient?: string;
	/** Set when the Morari pass made it for the user (ADR 0017); absent for the user's own. */
	via?: ActingVia;
}

/**
 * How an open resume attempt was closed: `succeeded` its session showed up in hcom's agent list
 * (a model switch's only once Herdr also runs it); `ended` the pane it was recorded in is gone and
 * hcom has no trace of it; `failed` a model switch's resumed client never ran in Herdr; `abandoned`
 * the user chose to give it up.
 */
export type ResumeClose = 'succeeded' | 'ended' | 'failed' | 'abandoned';

/**
 * What became of the text a resume went with: `delivered` only once the conversation's own record has
 * it, however late; `lost` the client is gone without it; `unknown` neither by the end of the wait.
 * A client that started, or that hcom calls ready, proves nothing: it can end before it reads its text.
 */
export type WakeMessage = 'waiting' | 'delivered' | 'lost' | 'unknown';

export interface WakeView extends SentWake {
	/** Null where there is no text to follow (`messageClient`). */
	message?: WakeMessage | null;
	/** Why it was `lost`. */
	messageReason?: string | null;
	/** A resume whose result is not settled yet: another resume is checked against it first. */
	open: boolean;
	closed: ResumeClose | null;
	closedAt: string | null;
	/** Why it was closed as `failed`; null otherwise. */
	closedReason?: string | null;
	/** When hcom's run for it ended; null while it has not. */
	resultAt?: string | null;
	/** Why the resumed client's tab did not get its old name back; null when it did or was not asked to. */
	tabError?: string | null;
	/** Open longer than the wait without its session showing up. */
	overdue: boolean;
}

/** A started resume can supply settings while it is open or after it was confirmed. */
export function wakeSettingsApplied(wake: Pick<WakeView, 'outcome' | 'closed'>, pending = false): boolean {
	return wake.closed === 'succeeded' || (wake.closed == null && (wake.outcome === 'started' || (pending && wake.outcome === 'pending')));
}

/** What `POST /api/wake` takes. */
export interface WakeRequest {
	controllerId: string;
	/** The user's text, as typed. */
	text: string;
	/** Used only when the conversation is resumed; null keeps what the controller had. */
	model: string | null;
	effort: string | null;
	/** The ID its sent-log entry gets, when the page chose one to find it by (`bringing.ts`). */
	id?: string;
}

/** What `POST /api/wake` answers. */
export interface WakeResponse {
	ok: boolean;
	reason: string | null;
	entry: WakeView | null;
	/** The open resume attempt the user may give up, when it is what stopped this wake. */
	abandon: string | null;
	/** Set when the wake could not be written to the sent log. */
	logError: string | null;
}

/** What `POST /api/wake/abandon` answers. */
export interface AbandonResponse {
	ok: boolean;
	reason: string | null;
	logError: string | null;
}

/** Resuming might open the conversation a second time. */
export const RUNNING_UNSURE_REASON = '無法確定它是不是還在執行，沒有送出，請先到 Herdr 查看';
export const WAKE_UNKNOWN_REASON = '無法確認主控是否還在，沒有送出';
export const RESUME_BUSY_REASON = '前一次接回還沒結束，請到 Herdr 分頁查看';
export const RESUME_UNCONFIRMED_REASON = '無法確認前一次接回是否已結束，沒有送出；確定 Herdr 裡沒有前一次的分頁後，可以按「放棄前一次接回」';
export const ABANDON_CONFIRM_TEXT = '請先到 Herdr 關掉前一次的分頁；這個按鈕不會幫你關，沒關就再接回可能出現兩份對話';
export const RESUME_PENDING_TEXT = '已開始接回，結果尚未確定，請到 Herdr 分頁查看';
export const RESUME_OVERDUE_TEXT = '接回後仍未出現，請到 Herdr 分頁查看';

export const RESUME_CLOSE_TEXT: Record<ResumeClose, string> = {
	succeeded: '接回成功',
	ended: '前一次接回已結束',
	failed: '接回後沒有在 Herdr 執行',
	abandoned: '使用者放棄'
};

/** Said with every text not known to have arrived: sending it again may make it two. */
export const CHECK_FIRST_TEXT = '重送前請先看對話裡有沒有這則訊息';
export const MESSAGE_TEXT: Record<Exclude<WakeMessage, 'lost'>, string> = {
	waiting: '已接回，等它收到訊息…',
	delivered: '已喚醒，訊息已送達',
	unknown: `已接回，但無法確定它有沒有收到訊息，${CHECK_FIRST_TEXT}`
};

/** What the sent log shows for a wake that went through. */
export function wakeText(wake: Pick<WakeView, 'outcome' | 'message'>): string {
	if (wake.message === 'delivered' || (wake.message && wake.message !== 'lost' && wake.outcome !== 'pending')) return MESSAGE_TEXT[wake.message];
	return wake.outcome === 'pending' ? RESUME_PENDING_TEXT : '已喚醒';
}
