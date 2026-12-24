// What the preview board (#1041, Spec 17 of #1036) may change, checked before any route runs. Every
// state-changing route is listed: one that is not is refused, and a test fails until it is listed.
//
// - `shared`: real, on the agents both boards see.
// - `own`: changes the preview board's own data only (its state folder, its upload folder).
// - `refused`: the host's settings, wider permissions, automation; production does those.
import { json } from '@sveltejs/kit';
import { PREVIEW_REFUSED } from '../board/preview.ts';

export type PreviewRule = 'shared' | 'own' | 'refused';

export const PREVIEW_RULES: Record<string, PreviewRule> = {
	'POST /api/launches': 'shared',
	'POST /api/folder-trust': 'shared',
	'POST /api/agents/closed/resume': 'shared',
	'POST /api/messages': 'shared',
	'POST /api/answers': 'shared',
	'POST /api/answers/notify': 'shared',
	'POST /api/asks/answer': 'shared',
	'POST /api/asks/resend': 'shared',
	'POST /api/agents/send': 'shared',
	'POST /api/agents/interrupt': 'shared',
	'POST /api/agents/close': 'shared',
	'POST /api/agents/keys': 'shared',
	'POST /api/agents/screen/recover': 'shared',
	'POST /api/wake': 'shared',
	'POST /api/wake/abandon': 'shared',
	'POST /api/model': 'shared',
	'POST /api/agents/model': 'shared',
	'POST /api/agents/model/abandon': 'shared',
	'POST /api/agents/permission': 'shared',
	'POST /api/agents/relink': 'shared',
	'POST /api/agents/pause': 'shared',
	'POST /api/agents/unpause': 'shared',
	'POST /api/agents/tab/rename': 'shared',
	'POST /api/agents/tab/move': 'shared',
	'POST /api/agents/workspace/close': 'shared',
	'POST /api/agents/workspace/move': 'shared',
	'POST /api/inbox/read': 'own',
	'POST /api/inbox/unread': 'own',
	'POST /api/delegated/seen': 'own',
	'POST /api/alerts/[id]/dismiss': 'own',
	'POST /api/refresh': 'own',
	'POST /api/translate': 'own',
	'POST /api/voice': 'own',
	'POST /api/uploads': 'own',
	'PUT /api/uploads/[id]': 'own',
	'PUT /api/usage-style': 'own',
	'PUT /api/translate-mode': 'own',
	'POST /api/client-error': 'own',
	'DELETE /api/device': 'own',
	'POST /api/passkeys': 'own',
	'POST /api/passkeys/options': 'own',
	'DELETE /api/passkeys/[id]': 'own',
	'POST /api/login': 'own',
	'POST /api/login/test': 'own',
	'POST /api/login/totp': 'own',
	'POST /api/login/passkey': 'own',
	'POST /api/login/passkey/options': 'own',
	'POST /api/login/enroll': 'own',
	'POST /api/login/enroll/options': 'own',
	'POST /api/login/passwordless': 'own',
	'POST /api/login/passwordless/options': 'own',
	'POST /api/login/passkey-error': 'own',
	'POST /api/pd/approve': 'refused',
	'POST /api/pd/challenge': 'refused',
	'POST /api/pd/deny': 'refused',
	'POST /api/ask-user': 'refused',
	'POST /api/quota/redeem': 'refused',
	'POST /api/quota/account': 'refused',
	'POST /api/quota/reserve': 'refused',
	'POST /api/quota/codex-use': 'refused',
	'POST /api/task-proposals/[id]/challenge': 'refused',
	'POST /api/task-proposals/[id]/approve': 'refused',
	'POST /api/task-proposals/[id]/reject': 'refused',
	'PUT /api/preauth': 'refused',
	'PUT /api/unattended/settings': 'refused',
	'POST /api/unattended': 'refused',
	'PUT /api/demo-share': 'refused',
	'POST /api/demo-share/requests/[name]/options': 'refused',
	'POST /api/demo-share/requests/[name]/confirm': 'refused',
	'DELETE /api/demo-share/requests/[name]': 'refused',
	'POST /api/automation': 'refused',
	'PUT /api/automation/[id]': 'refused',
	'DELETE /api/automation/[id]': 'refused',
	'POST /api/automation/[id]/pause': 'refused',
	'POST /api/automation/[id]/run': 'refused',
	'POST /api/automation/[id]/stop': 'refused',
	'POST /api/automation/[id]/reply': 'refused',
	'POST /api/automation/[id]/carried': 'refused',
	'POST /api/automation/[id]/dismiss-missed': 'refused',
	'POST /api/automation/[id]/trigger': 'refused',
	'POST /api/automation/[id]/retry': 'refused',
	'PUT /api/push/subscription': 'refused',
	'DELETE /api/push/subscription': 'refused',
	'POST /api/morari-pass': 'refused',
	'DELETE /api/morari-pass': 'refused',
	'POST /api/line-agent-pass': 'refused',
	'DELETE /api/line-agent-pass': 'refused',
	'POST /api/residents/[id]/pause': 'refused',
	'POST /api/residents/[id]/resume': 'refused',
	'POST /api/residents/[id]/restart': 'refused',
	'POST /api/residents/[id]/send': 'refused',
	'POST /api/residents/[id]/permissions': 'refused',
};

const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/** The refusal for a request on the preview board, or null when it may go on. */
export function previewRefusal(method: string, routeId: string | null): Response | null {
	if (READ_METHODS.has(method)) return null;
	const rule = routeId === null ? undefined : PREVIEW_RULES[`${method} ${routeId}`];
	return rule === 'shared' || rule === 'own' ? null : json({ ok: false, error: 'preview', reason: PREVIEW_REFUSED }, { status: 403 });
}
