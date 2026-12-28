import { SvelteMap } from 'svelte/reactivity';
import { request, type ApiResult } from './api.ts';
import { effortShort, modelShort, type ModelChoice, type SwitchRecovery, type SwitchResponse } from './models.ts';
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
const RESTORED_SWITCH_UNCONFIRMED = '無法確認上次切換結果，請查看目前設定。';
type StoredPress = { id: string; session: string; at: number };

function storedPresses(): StoredPress[] {
	try {
		const parsed: unknown = JSON.parse(sessionStorage.getItem(PRESS_STORAGE) ?? '[]');
		if (!Array.isArray(parsed)) return [];
		const now = Date.now();
		const valid = parsed.filter((press): press is StoredPress => press && typeof press.session === 'string' &&
			typeof press.id === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(press.id) &&
			Number.isFinite(press.at) && press.at <= now && press.at > now - PRESS_AGE_MS);
		const latest = new Map<string, StoredPress>();
		for (const press of valid) {
			latest.delete(press.session);
			latest.set(press.session, press);
		}
		const kept = [...latest.values()].slice(-PRESS_LIMIT);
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

function restoredPress(session: string) {
	const press = storedPresses().find((item) => item.session === session);
	return press && !localRequests.has(press.id) ? press : undefined;
}

function forgetPress(id: string) {
	const presses = storedPresses();
	if (presses.some((press) => press.id === id)) savePresses(presses.filter((press) => press.id !== id));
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

export function watchedAgySwitchText(answer: SwitchResponse): string {
	if (answer.reason) return answer.reason;
	if (!answer.ok) return '切換失敗';
	const choice = appliedAgyChoice(answer);
	const effort = choice?.effort ?? answer.entry?.carriedEffort;
	const settings = [choice?.model && modelShort(choice.model), effort && effortShort(effort)].filter(Boolean).join(' ');
	return settings ? `已切換為 ${settings}` : '已切換';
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
	savePresses([...storedPresses().filter((press) => press.session !== session), { id: requestId, session, at: Date.now() }]);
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
				forgetPress(requestId);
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
	settled: (answer: SwitchResponse, announce: boolean) => void
) {
	let active: string | null = null;
	let restoredPending: string | null = null;
	let latestPending: string | null = null;
	let listening: AbortController | null = null;
	let restoringId: string | undefined;
	let misses = 0;

	function show() {
		const id = restoredPending ?? latestPending;
		if (id === active) return;
		listening?.abort();
		active = id;
		pending(id !== null);
		if (!id) return;
		listening = new AbortController();
		completions.addEventListener(id, () => {
			if (restoredPending === id) restoredPending = null;
			if (latestPending === id) latestPending = null;
			show();
		}, { once: true, signal: AbortSignal.any([signal, listening.signal]) });
	}

	function done(result: Extract<SwitchRecovery, { state: 'finished' }>) {
		const matches = (result.requestIds ?? []).flatMap((id) => {
			const local = localRequests.get(id);
			return local?.session === session ? [local] : [];
		});
		for (const local of matches) local.finish({ ok: true, value: result.answer });
		const restored = restoredPress(session);
		const matchesStored = restored && result.requestIds?.includes(restored.id);
		if (matchesStored) forgetPress(restored.id);
		if (!matches.length && !alreadyShown(result.answer)) {
			note(result.answer);
			settled(result.answer, !hasPendingAgySwitch(session) && (!restored || !!matchesStored));
		}
	}

	while (!signal.aborted) {
		const id = restoredPress(session)?.id;
		if (id !== restoringId) {
			restoringId = id;
			restoredPending = null;
			misses = 0;
			show();
		}
		if (id) {
			const exact = await read(path, session, id, signal);
			if (signal.aborted || (!exact.ok && exact.unpaired)) return;
			// A new press may have replaced this one while its read was on the way.
			if (restoredPress(session)?.id !== id) restoredPending = null;
			else if (exact.ok) {
				const value = exact.value;
				restoredPending = value.state === 'pending' ? value.operationId : null;
				if (value.state === 'pending') misses = 0;
				else if (value.state === 'finished') {
					forgetPress(id);
					done(value);
				} else if (++misses >= MISSING_READ_LIMIT) {
					forgetPress(id);
					toasts.show('info', RESTORED_SWITCH_UNCONFIRMED);
				}
			}
			show();
		}
		const status = await read(path, session, undefined, signal);
		if (signal.aborted || (!status.ok && status.unpaired)) return;
		if (status.ok) {
			const result = status.value;
			latestPending = result.state === 'pending' &&
				![...shown.keys()].some((key) => key.startsWith('agy-switch-notice:' + result.operationId + ':')) ? result.operationId : null;
			show();
			if (result.state === 'finished' && result.answer.operationId) done(result);
		}
		await waitForRead(active || restoredPress(session) ? READ_INTERVAL_MS : 2_500, signal);
	}
}
