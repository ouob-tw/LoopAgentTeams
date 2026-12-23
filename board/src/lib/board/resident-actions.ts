// The 常駐 Agent tab's requests (#1012). The answer is the list checked after the action.
import type { ResidentAction, ResidentsSnapshot } from './residents.ts';

export async function residentAct(id: string, action: ResidentAction): Promise<{ ok: true; residents: ResidentsSnapshot } | { ok: false; reason: string }> {
	try {
		const response = await fetch(`/api/residents/${encodeURIComponent(id)}/${action}`, { method: 'POST', headers: { 'content-type': 'application/json' } });
		const body = await response.json();
		return response.ok ? { ok: true, residents: body } : { ok: false, reason: body.reason ?? body.message ?? '操作失敗。' };
	} catch {
		return { ok: false, reason: '沒有收到看板的回應，請看目前狀態再決定要不要重按。' };
	}
}
