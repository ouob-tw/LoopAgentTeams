// 請使用者處理 (ADR 0017, #875): the Morari pass cannot approve what needs the user's passkey, so it
// (or the voice, #1121) asks the board to push one waiting item to the user's devices instead: a 任務提案, a pd request or
// an agent's request to share a demo. The push says the assistant asks, names no secret (as the
// proposal push names no task), and opens the board at that very item. The board answers whether a
// push service took it; that a phone showed it is beyond what the board can know.
import { json } from '@sveltejs/kit';
import { FOCUS_KINDS, pdFocusId, type FocusKind } from '../board/push-focus.ts';
import { requestLabel } from '../board/pd.ts';
import { proposalPush } from '../board/task-proposals.ts';
import type { AlertPush } from '../board/alerts.ts';
import { ACTING_VIA_TEXT } from '../board/answers.ts';
import { actingVia } from './acting.ts';
import type { Board } from './board.ts';
import { openRequest } from './demo-share-requests.ts';
import { log } from './log.ts';

/** The sentence every such push starts with: who asks. */
const asked = () => `${ACTING_VIA_TEXT[actingVia() ?? 'morari']}請你處理`;

export type AskReply =
	| { status: 200; body: { ok: true; devices: number } }
	| { status: 400 | 404 | 409 | 502; body: { error: 'bad_request' | 'not_waiting' | 'no_devices' | 'push_failed'; reason: string } };

type Refusal = Extract<AskReply, { body: { error: string } }>;
const refuse = (status: Refusal['status'], error: Refusal['body']['error'], reason: string): AskReply => ({ status, body: { error, reason } });

/** The push for one waiting item, or null when it is not waiting now. A pd request the last reading
 *  does not have is read for again: it may have come since. */
async function pushFor(board: Board, kind: FocusKind, id: unknown): Promise<AlertPush | null> {
	if (kind === 'task-proposal') {
		const proposal = typeof id === 'string' ? board.taskProposals.pending().find((each) => each.id === id) : undefined;
		return proposal ? proposalPush(proposal, `${asked()}這筆任務提案`) : null;
	}
	if (kind === 'pd') {
		if (!Number.isInteger(id)) return null;
		const find = () => {
			const pd = board.pd();
			return pd?.ok ? pd.requests.find((request) => request.id === id) : undefined;
		};
		let request = find();
		if (!request) {
			await board.refreshPd();
			request = find();
		}
		if (!request) return null;
		return { title: `pd 請求 #${request.id}（${requestLabel(request)}）等你核准`, body: `${asked()}這筆密碼庫請求`, alert: `pd-${request.id}`, focus: { kind: 'pd', id: pdFocusId(request) } };
	}
	const share = typeof id === 'string' ? openRequest(board.config, id) : null;
	return share ? { title: '示意頁分享申請等你確認', body: `${asked()}「${share.name}」的公開申請`, alert: `share-${share.name}`, focus: { kind: 'demo-share', id: share.name } } : null;
}

/** Push one waiting item to the user's devices: `{ kind, id }`, the kind `task-proposal` (its ID),
 *  `pd` (its number) or `demo-share` (the demo's name). */
export async function askUser(board: Board, input: unknown): Promise<AskReply> {
	const body = (input && typeof input === 'object' ? input : {}) as { kind?: unknown; id?: unknown };
	const kind = body.kind as FocusKind;
	if (!FOCUS_KINDS.includes(kind)) return refuse(400, 'bad_request', `kind 要是 ${FOCUS_KINDS.join('、')}。`);
	const message = await pushFor(board, kind, body.id);
	if (!message) return refuse(404, 'not_waiting', '這一筆不在待處理清單：可能已處理、已過期或編號不對。');
	const devices = board.push.reachable();
	if (!devices) {
		log('INFO', 'board.push', 'ask_user_no_devices', { kind, problem: board.push.problem() !== null });
		return refuse(409, 'no_devices', '沒有可推播的裝置。');
	}
	const sent = await board.push.send(message);
	log(sent ? 'INFO' : 'WARNING', 'board.push', 'ask_user_pushed', { kind, devices, sent });
	if (!sent) return refuse(502, 'push_failed', '推播服務沒有收下，請稍後再試。');
	return { status: 200, body: { ok: true, devices: sent } };
}

export const askReply = (reply: AskReply) => json(reply.body, { status: reply.status });
