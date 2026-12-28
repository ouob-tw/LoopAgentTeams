import { request } from './api.ts';
import type { ModelChoice, SwitchRecovery, SwitchResponse } from './models.ts';
import { newId } from './new-id.ts';

type SwitchPath = '/api/model' | '/api/agents/model';
const shown = new Map<string, number>();
const localRequests = new Map<string, number>();
const completions = new EventTarget();
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function read(path: SwitchPath, session: string, requestId?: string, signal?: AbortSignal) {
	const identity = path === '/api/model' ? 'controller' : 'session';
	const query = new URLSearchParams({ [identity]: session, ...(requestId ? { requestId } : { recovery: '1' }) });
	const timeout = AbortSignal.timeout(4_000);
	return request<SwitchRecovery>(path + '?' + query, { signal: signal ? AbortSignal.any([signal, timeout]) : timeout, cache: 'no-store' });
}

function note(answer: SwitchResponse | undefined) {
	const now = Date.now();
	for (const [id, time] of shown) if (time <= now - 60_000) shown.delete(id);
	if (!answer?.operationId) return;
	shown.set(answer.operationId, now);
	completions.dispatchEvent(new Event(answer.operationId));
}

export function clearAppliedAgyChoice(staged: Partial<Record<'model' | 'effort', string>>, applied: ModelChoice) {
	const next = { ...staged };
	if (next.model === applied.model) delete next.model;
	if (next.effort === applied.effort) delete next.effort;
	return next;
}

export async function requestAgySwitch(path: SwitchPath, session: string, choice: object) {
	const requestId = newId();
	localRequests.set(session, (localRequests.get(session) ?? 0) + 1);
	try {
		const identity = path === '/api/model' ? { controllerId: session } : { session };
		const result = await request<SwitchResponse>(path, {
			method: 'POST', headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ ...identity, ...choice, requestId }),
			signal: AbortSignal.timeout(120_000)
		});
		const answer = result.ok ? result.value : result.body as SwitchResponse | undefined;
		if ((!result.ok && result.unpaired) || typeof answer?.ok === 'boolean') {
			note(answer);
			return result;
		}

		let missingSince = Date.now();
		for (;;) {
			const status = await read(path, session, requestId);
			if (!status.ok && status.unpaired) return status;
			if (status.ok && status.value?.state === 'finished') {
				note(status.value.answer);
				return { ok: true as const, value: status.value.answer };
			}
			if (status.ok && status.value?.state === 'pending') missingSince = Date.now();
			else if (Date.now() - missingSince >= 12_000) return result;
			await pause(800);
		}
	} finally {
		const remaining = (localRequests.get(session) ?? 1) - 1;
		if (remaining) localRequests.set(session, remaining);
		else localRequests.delete(session);
	}
}

/** The mounted view follows the latest server record, including presses made in another tab. */
export async function watchAgySwitch(
	path: SwitchPath,
	session: string,
	signal: AbortSignal,
	pending: (active: boolean) => void,
	settled: (answer: SwitchResponse) => void
) {
	let active: string | null = null;
	let listening: AbortController | null = null;
	let lastRead = Date.now();
	function show(id: string | null) {
		if (id === active) return;
		listening?.abort();
		active = id;
		pending(id !== null);
		if (!id) return;
		listening = new AbortController();
		completions.addEventListener(id, () => show(null), { once: true, signal: AbortSignal.any([signal, listening.signal]) });
	}
	while (!signal.aborted) {
		const status = await read(path, session, undefined, signal);
		if (signal.aborted || (!status.ok && status.unpaired)) return;
		if (status.ok) {
			lastRead = Date.now();
			const result = status.value;
			show(result.state === 'pending' && !shown.has(result.operationId) ? result.operationId : null);
			if (result.state === 'finished' && result.answer.operationId && !shown.has(result.answer.operationId)) {
				note(result.answer);
				// An explicit press reports only its own answer. Do not announce the prior record after it.
				if (!localRequests.has(session)) settled(result.answer);
			}
		} else if (active && Date.now() - lastRead >= 12_000) {
			show(null);
		}
		await pause(active ? 800 : 2_500);
	}
}
