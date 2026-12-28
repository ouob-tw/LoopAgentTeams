import { SvelteMap } from 'svelte/reactivity';
import { request, type ApiResult } from './api.ts';
import type { ModelChoice, SwitchRecovery, SwitchResponse } from './models.ts';
import { newId } from './new-id.ts';
import { toasts } from './toasts.svelte.ts';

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
const PRESS_STORAGE = 'agy-unresolved-switches';
const PRESS_AGE_MS = 24 * 60 * 60_000;
const PRESS_LIMIT = 24;
const PRESS_LIMIT_PER_SESSION = 4;
const missedHere = new Set<string>();
type StoredPress = { id: string; session: string; at: number };

function storedPresses(): StoredPress[] {
	try {
		const parsed: unknown = JSON.parse(sessionStorage.getItem(PRESS_STORAGE) ?? '[]');
		if (!Array.isArray(parsed)) return [];
		const now = Date.now();
		const kept = parsed.filter((press): press is StoredPress => press && typeof press.session === 'string' &&
			typeof press.id === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(press.id) &&
			Number.isFinite(press.at) && press.at <= now && press.at > now - PRESS_AGE_MS).slice(-PRESS_LIMIT);
		if (kept.length !== parsed.length) savePresses(kept);
		return kept;
	} catch {
		return [];
	}
}

function savePresses(presses: StoredPress[]) {
	try {
		if (presses.length) sessionStorage.setItem(PRESS_STORAGE, JSON.stringify(presses.slice(-PRESS_LIMIT)));
		else sessionStorage.removeItem(PRESS_STORAGE);
	} catch { /* The current document can still track its press in memory. */ }
}

function restorePresses(session: string) {
	return storedPresses().filter((press) => press.session === session && !localRequests.has(press.id) && !missedHere.has(press.id));
}

function forgetPress(id: string) {
	missedHere.delete(id);
	const presses = storedPresses();
	if (presses.some((press) => press.id === id)) savePresses(presses.filter((press) => press.id !== id));
}

function pauseMissingPress(id: string) {
	// The user can act again now. Keep the ID for an exact check if this page is opened again.
	missedHere.add(id);
	if (missedHere.size > PRESS_LIMIT) missedHere.delete(missedHere.values().next().value!);
}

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

function clearAppliedAgyChoice(staged: Partial<Record<'model' | 'effort', string>>, applied: ModelChoice) {
	const next = { ...staged };
	if (next.model === applied.model) delete next.model;
	if (next.effort === applied.effort) delete next.effort;
	return next;
}

/** Share completion effects across both pickers and every way a result can arrive. */
export function completeAgySwitch(
	session: string,
	staged: Partial<Record<'model' | 'effort', string>> | undefined,
	result: { ok: boolean; applied?: ModelChoice },
	message: string
) {
	toasts.stand('agy-model-switch:' + session, 'failed', result.ok ? null : message);
	if (result.ok) toasts.show('ok', message);
	return result.applied && staged ? clearAppliedAgyChoice(staged, result.applied) : staged;
}

export async function requestAgySwitch(path: SwitchPath, session: string, choice: object) {
	const requestId = newId();
	const presses = storedPresses();
	const sameSession = presses.filter((press) => press.session === session).slice(-(PRESS_LIMIT_PER_SESSION - 1));
	savePresses([...presses.filter((press) => press.session !== session || sameSession.includes(press)), { id: requestId, session, at: Date.now() }]);
	const stop = new AbortController();
	const onPageHide = (event: PageTransitionEvent) => { if (!event.persisted) stop.abort(); };
	window.addEventListener('pagehide', onPageHide);
	const received = new Promise<ApiResult<SwitchResponse>>((finish) => localRequests.set(requestId, { session, finish }));
	try {
		const result = await Promise.race([received, sendAndRecover(path, session, requestId, choice, stop.signal)]);
		const answer = result.ok ? result.value : result.body as SwitchResponse | undefined;
		if (typeof answer?.ok === 'boolean') forgetPress(requestId);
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
			if (status.value?.state === 'missing' && ++misses >= MISSING_READ_LIMIT) {
				pauseMissingPress(requestId);
				break;
			}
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
	const missed = new Map<string, number>();
	let restoring = false;
	const update = () => pending(active !== null || restoring);

	function show(id: string | null) {
		if (id === active) return;
		listening?.abort();
		active = id;
		update();
		if (!id) return;
		listening = new AbortController();
		completions.addEventListener(id, () => show(null), { once: true, signal: AbortSignal.any([signal, listening.signal]) });
	}

	function done(result: Extract<SwitchRecovery, { state: 'finished' }>) {
		const matches = (result.requestIds ?? []).flatMap((id) => {
			const local = localRequests.get(id);
			return local?.session === session ? [local] : [];
		});
		for (const local of matches) local.finish({ ok: true, value: result.answer });
		if (!matches.length && !alreadyShown(result.answer)) {
			note(result.answer);
			if (!hasPendingAgySwitch(session)) settled(result.answer);
		}
	}

	while (!signal.aborted) {
		const stored = restorePresses(session);
		restoring = stored.length > 0;
		update();
		for (const { id } of stored) {
			const exact = await read(path, session, id, signal);
			if (signal.aborted || (!exact.ok && exact.unpaired)) return;
			if (!exact.ok) continue;
			if (exact.value.state === 'pending') missed.delete(id);
			if (exact.value.state === 'missing') {
				const count = (missed.get(id) ?? 0) + 1;
				if (count < MISSING_READ_LIMIT) missed.set(id, count);
				else {
					missed.delete(id);
					pauseMissingPress(id);
				}
			} else if (exact.value.state === 'finished') {
				forgetPress(id);
				done(exact.value);
			}
		}
		restoring = restorePresses(session).length > 0;
		update();
		const status = await read(path, session, undefined, signal);
		if (signal.aborted || (!status.ok && status.unpaired)) return;
		if (status.ok) {
			const result = status.value;
			show(result.state === 'pending' && ![...shown.keys()].some((key) => key.startsWith('agy-switch-notice:' + result.operationId + ':')) ? result.operationId : null);
			if (result.state === 'finished' && result.answer.operationId) done(result);
		}
		await waitForRead(active || restoring ? READ_INTERVAL_MS : 2_500, signal);
	}
}
