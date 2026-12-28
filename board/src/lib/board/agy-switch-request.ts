import { request } from './api.ts';
import type { SwitchResponse } from './models.ts';

type SwitchPath = '/api/model' | '/api/agents/model';
type Recovery = { state: 'pending' | 'missing' } | { state: 'finished'; answer: SwitchResponse };
type Attempt = { choice: string; id: string };
const attempts = new Map<string, Attempt>();

function remember(key: string, attempt: Attempt | null) {
	if (attempt) attempts.set(key, attempt);
	else attempts.delete(key);
	try {
		if (attempt) sessionStorage.setItem(key, JSON.stringify(attempt));
		else sessionStorage.removeItem(key);
	} catch { /* The current page can still recover its request without session storage. */ }
}

export async function requestAgySwitch(path: SwitchPath, session: string, choice: object) {
	const key = `agy-model-switch:${path}:${session}`;
	const selected = JSON.stringify(choice);
	let previous = attempts.get(key);
	if (!previous) {
		try { previous = JSON.parse(sessionStorage.getItem(key) ?? 'null') ?? undefined; } catch { /* New request. */ }
	}
	const attempt = previous?.choice === selected && typeof previous.id === 'string' ? previous : { choice: selected, id: crypto.randomUUID() };
	remember(key, attempt);
	const requestId = attempt.id;
	const resolved = () => { if (attempts.get(key) === attempt) remember(key, null); };
	const identity: Record<string, string> = path === '/api/model' ? { controllerId: session } : { session };
	const result = await request<SwitchResponse>(path, {
		method: 'POST', headers: { 'content-type': 'application/json' },
		body: JSON.stringify({ ...identity, ...choice, requestId }),
		signal: AbortSignal.timeout(120_000)
	});
	const answer = result.ok ? result.value : result.body as SwitchResponse | undefined;
	if ((!result.ok && result.unpaired) || typeof answer?.ok === 'boolean') {
		resolved();
		return result;
	}

	const query = new URLSearchParams({ ...identity, requestId });
	let missingSince = Date.now();
	for (;;) {
		const status = await request<Recovery>(path + '?' + query, { signal: AbortSignal.timeout(4_000), cache: 'no-store' });
		if (!status.ok && status.unpaired) return status;
		if (status.ok && status.value?.state === 'finished') {
			resolved();
			return { ok: true as const, value: status.value.answer };
		}
		if (status.ok && status.value?.state === 'pending') missingSince = Date.now();
		else if (Date.now() - missingSince >= 12_000) return result;
		await new Promise((resolve) => setTimeout(resolve, 800));
	}
}
