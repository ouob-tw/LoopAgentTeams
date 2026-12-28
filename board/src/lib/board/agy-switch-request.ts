import { request, type ApiResult } from './api.ts';
import type { ModelChoice, SwitchRecovery, SwitchResponse } from './models.ts';
import { newId } from './new-id.ts';

type SwitchPath = '/api/model' | '/api/agents/model';
const shown = new Map<string, number>();
type LocalPress = { session: string; finish: (answer: ApiResult<SwitchResponse>) => void };
const localRequests = new Map<string, LocalPress>();
const completions = new EventTarget();
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function read(path: SwitchPath, session: string, requestId?: string, signal?: AbortSignal) {
	const identity = path === '/api/model' ? 'controller' : 'session';
	const query = new URLSearchParams({ [identity]: session, ...(requestId ? { requestId } : { recovery: '1' }) });
	const timeout = AbortSignal.timeout(4_000);
	return request<SwitchRecovery>(path + '?' + query, { signal: signal ? AbortSignal.any([signal, timeout]) : timeout, cache: 'no-store' });
}

function noticeKey(answer: SwitchResponse) {
	return 'agy-switch-notice:' + answer.operationId + ':' + (answer.entry?.state ?? 'result');
}

function alreadyShown(answer: SwitchResponse): boolean {
	if (!answer.operationId) return false;
	const key = noticeKey(answer);
	let at = shown.get(key) ?? 0;
	try { at = Math.max(at, Number(sessionStorage.getItem(key) ?? 0)); } catch { /* Storage can be unavailable. */ }
	return Date.now() - at < 60_000;
}

function note(answer: SwitchResponse | undefined) {
	if (!answer?.operationId) return;
	const now = Date.now();
	for (const [key, time] of shown) if (time <= now - 60_000) shown.delete(key);
	const key = noticeKey(answer);
	shown.set(key, now);
	try {
		for (let i = sessionStorage.length - 1; i >= 0; i--) {
			const old = sessionStorage.key(i);
			if (old?.startsWith('agy-switch-notice:') && Number(sessionStorage.getItem(old)) <= now - 60_000) sessionStorage.removeItem(old);
		}
		sessionStorage.setItem(key, String(now));
	} catch { /* This document can still avoid duplicate notices. */ }
	completions.dispatchEvent(new Event(answer.operationId));
}

export function appliedAgyChoice(answer: { ok: boolean; alreadySet?: ModelChoice; entry?: SwitchResponse['entry'] }): ModelChoice | undefined {
	return answer.ok ? answer.alreadySet ?? (answer.entry?.state === 'done' ? answer.entry.to : undefined) : undefined;
}

export function clearAppliedAgyChoice(staged: Partial<Record<'model' | 'effort', string>>, applied: ModelChoice) {
	const next = { ...staged };
	if (next.model === applied.model) delete next.model;
	if (next.effort === applied.effort) delete next.effort;
	return next;
}

export async function requestAgySwitch(path: SwitchPath, session: string, choice: object) {
	const requestId = newId();
	const stop = new AbortController();
	const received = new Promise<ApiResult<SwitchResponse>>((finish) => localRequests.set(requestId, { session, finish }));
	try {
		const result = await Promise.race([received, sendAndRecover(path, session, requestId, choice, stop.signal)]);
		const answer = result.ok ? result.value : result.body as SwitchResponse | undefined;
		note(answer);
		return result;
	} finally {
		stop.abort();
		localRequests.delete(requestId);
	}
}

async function sendAndRecover(path: SwitchPath, session: string, requestId: string, choice: object, signal: AbortSignal) {
	const identity = path === '/api/model' ? { controllerId: session } : { session };
	const result = await request<SwitchResponse>(path, {
		method: 'POST', headers: { 'content-type': 'application/json' },
		body: JSON.stringify({ ...identity, ...choice, requestId }),
		signal: AbortSignal.any([signal, AbortSignal.timeout(120_000)])
	});
	const answer = result.ok ? result.value : result.body as SwitchResponse | undefined;
	if ((!result.ok && result.unpaired) || typeof answer?.ok === 'boolean') return result;

	let missingSince = Date.now();
	while (!signal.aborted) {
		const status = await read(path, session, requestId, signal);
		if (!status.ok && status.unpaired) return status;
		if (status.ok && status.value?.state === 'finished') return { ok: true as const, value: status.value.answer };
		if (status.ok && status.value?.state === 'pending') missingSince = Date.now();
		else if (Date.now() - missingSince >= 12_000) break;
		await pause(800);
	}
	return result;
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
			show(result.state === 'pending' && ![...shown.keys()].some((key) => key.startsWith('agy-switch-notice:' + result.operationId + ':')) ? result.operationId : null);
			if (result.state === 'finished' && result.answer.operationId) {
				const matches = (result.requestIds ?? []).flatMap((id) => {
					const local = localRequests.get(id);
					return local?.session === session ? [local] : [];
				});
				for (const local of matches) local.finish({ ok: true, value: result.answer });
				if (!matches.length && !alreadyShown(result.answer)) {
					note(result.answer);
					if (![...localRequests.values()].some((local) => local.session === session)) settled(result.answer);
				}
			}
		} else if (active && Date.now() - lastRead >= 12_000) {
			show(null);
		}
		await pause(active ? 800 : 2_500);
	}
}
