import { request } from './api.ts';
import type { SwitchResponse } from './models.ts';

type SwitchPath = '/api/model' | '/api/agents/model';
type Recovery = { state: 'pending' | 'missing' } | { state: 'finished'; answer: SwitchResponse };

export async function requestAgySwitch(path: SwitchPath, session: string, choice: object) {
	const requestId = crypto.randomUUID();
	const identity: Record<string, string> = path === '/api/model' ? { controllerId: session } : { session };
	const result = await request<SwitchResponse>(path, {
		method: 'POST', headers: { 'content-type': 'application/json' },
		body: JSON.stringify({ ...identity, ...choice, requestId }),
		signal: AbortSignal.timeout(120_000)
	});
	const answer = result.ok ? result.value : result.body as SwitchResponse | undefined;
	if ((!result.ok && result.unpaired) || typeof answer?.ok === 'boolean') return result;

	const query = new URLSearchParams({ ...identity, requestId });
	let missingSince = Date.now();
	for (;;) {
		const status = await request<Recovery>(path + '?' + query, { signal: AbortSignal.timeout(4_000), cache: 'no-store' });
		if (!status.ok && status.unpaired) return status;
		if (status.ok && status.value?.state === 'finished') return { ok: true as const, value: status.value.answer };
		if (status.ok && status.value?.state === 'pending') missingSince = Date.now();
		else if (Date.now() - missingSince >= 12_000) return result;
		await new Promise((resolve) => setTimeout(resolve, 800));
	}
}
