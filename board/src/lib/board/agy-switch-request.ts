import { SvelteMap } from 'svelte/reactivity';
import { request, type ApiResult } from './api.ts';
import type { ModelChoice, SwitchRecovery, SwitchResponse } from './models.ts';
import { newId } from './new-id.ts';

type SwitchPath = '/api/model' | '/api/agents/model';
const shown = new Map<string, number>();
type LocalPress = { session: string; finish: (answer: ApiResult<SwitchResponse>) => void };
const localRequests = new SvelteMap<string, LocalPress>();
export const hasPendingAgySwitch = (session: string) => [...localRequests.values()].some((press) => press.session === session);
const completions = new EventTarget();
const disconnected = new SvelteMap<string, string>();
export const AGY_SWITCH_RECONNECT_TEXT = '連線中斷，恢復後會查詢結果';
export const waitingForSwitchConnection = (session: string) => [...disconnected.values()].includes(session);
const READ_INTERVAL_MS = 800;
const MISSING_READ_LIMIT = 16;
const RECOVERY_LIMIT_MS = 15 * 60_000;

function waitForRead(ms: number, signal: AbortSignal) {
	if (signal.aborted) return Promise.resolve();
	return new Promise<void>((resolve) => {
		const timer = setTimeout(done, ms);
		function done() {
			clearTimeout(timer);
			window.removeEventListener('online', done);
			window.removeEventListener('pageshow', done);
			signal.removeEventListener('abort', done);
			resolve();
		}
		window.addEventListener('online', done);
		window.addEventListener('pageshow', done);
		signal.addEventListener('abort', done, { once: true });
	});
}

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
	const onPageHide = (event: PageTransitionEvent) => { if (!event.persisted) stop.abort(); };
	window.addEventListener('pagehide', onPageHide);
	const received = new Promise<ApiResult<SwitchResponse>>((finish) => localRequests.set(requestId, { session, finish }));
	try {
		const result = await Promise.race([received, sendAndRecover(path, session, requestId, choice, stop.signal)]);
		const answer = result.ok ? result.value : result.body as SwitchResponse | undefined;
		note(answer);
		return result;
	} finally {
		stop.abort();
		window.removeEventListener('pagehide', onPageHide);
		disconnected.delete(requestId);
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

	// Timeout signals count active time, allowing a suspended phone tab to resume its lookup.
	const recovery = AbortSignal.any([signal, AbortSignal.timeout(RECOVERY_LIMIT_MS)]);
	let misses = 0;
	while (!recovery.aborted) {
		const status = await read(path, session, requestId, recovery);
		if (!status.ok && status.unpaired) return status;
		if (status.ok) {
			disconnected.delete(requestId);
			if (status.value?.state === 'finished') return { ok: true as const, value: status.value.answer };
			if (status.value?.state === 'pending') misses = 0;
			if (status.value?.state === 'missing' && ++misses >= MISSING_READ_LIMIT) break;
		} else if (!recovery.aborted) {
			// No reply is no evidence about whether the switch ran.
			disconnected.set(requestId, session);
		}
		await waitForRead(status.ok ? READ_INTERVAL_MS : 2_500, recovery);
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
		}
		await waitForRead(active ? READ_INTERVAL_MS : 2_500, signal);
	}
}
