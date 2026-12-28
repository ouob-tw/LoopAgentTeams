import { expect, test } from 'bun:test';

// The Bun unit runner does not compile the toast singleton's Svelte state declarations.
const hadState = Reflect.has(globalThis, '$state');
if (!hadState) Object.defineProperty(globalThis, '$state', { configurable: true, value: <T>(value: T) => value });
const { requestAgySwitch, watchAgySwitch } = await import('../../src/lib/board/agy-switch-request.ts');
const { toasts } = await import('../../src/lib/board/toasts.svelte.ts');
if (!hadState) Reflect.deleteProperty(globalThis, '$state');

const KEY = 'agy-unresolved-switches';
const PATH = '/api/agents/model';
const UNCONFIRMED = '無法確認上次切換結果，請查看目前設定。';
const cases = (['done', 'failed', 'missing', 'pending'] as const).flatMap((state) =>
	[false, true].flatMap((delivered) => [false, true].flatMap((reload) =>
		[false, true].map((newer) => ({ state, delivered, reload, newer }))
	)));

test.each(cases)('agy press storage and status %o', async ({ state, delivered, reload, newer }) => {
	const keys = new Map<string, string>();
	const originalFetch = globalThis.fetch;
	const originalTimeout = globalThis.setTimeout;
	const originalStorage = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage');
	const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
	const page = new EventTarget();
	const session = crypto.randomUUID();
	const other = { session: 'another session', id: crypto.randomUUID(), at: Date.now() };
	const prior = { session, id: crypto.randomUUID(), at: Date.now() };
	const finishing = state === 'done' || state === 'failed';
	const recoverFromLatest = reload && !delivered && !newer && state === 'done';
	const answer = { ok: state === 'done', operationId: crypto.randomUUID(), entry: { state } };
	const result = finishing ? { state: 'finished', answer } : { state, operationId: answer.operationId };
	const stop = new AbortController();
	const oldStop = new AbortController();
	const oldProgress: boolean[] = [];
	const oldResults: unknown[] = [];
	const progress: boolean[] = [];
	const settled: unknown[] = [];
	const requests: string[] = [];
	const stored = () => JSON.parse(keys.get(KEY) ?? '[]') as Array<{ session: string; id: string; at: number }>;
	let pressId = '';
	let sending: ReturnType<typeof requestAgySwitch> | undefined;
	const hide = () => page.dispatchEvent(new Event('pagehide'));
	const waitForPageHide = (signal: AbortSignal) => new Promise<Response>((_resolve, reject) =>
		signal.addEventListener('abort', () => reject(signal.reason), { once: true })
	);
	const exactReads = reload && state === 'missing' ? 16 : state === 'pending' ? 3 : 2;

	Object.defineProperty(globalThis, 'window', { configurable: true, value: page });
	Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: {
		get length() { return keys.size; },
		key(index: number) { return [...keys.keys()][index] ?? null; },
		getItem(key: string) { return keys.get(key) ?? null; },
		setItem(key: string, value: string) { keys.set(key, value); },
		removeItem(key: string) { keys.delete(key); }
	} });
	globalThis.setTimeout = ((callback: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) =>
		originalTimeout(callback, ms === 800 || ms === 2_500 ? 0 : ms, ...args)) as typeof setTimeout;
	keys.set(KEY, JSON.stringify(newer ? [other, prior] : [other]));
	const readProgress = () => watchAgySwitch(PATH, session, stop.signal, (value) => progress.push(value), (value) => settled.push(value));

	try {
		let inReplacement = false;
		let latestReads = 0;
		let replacementExactReads = 0;
		let answerOld: ((response: Response) => void) | undefined;
		globalThis.fetch = (async (input: string, init: RequestInit) => {
			if (init.method === 'POST') {
				pressId = JSON.parse(init.body as string).requestId;
				if (delivered) {
					if (finishing) return Response.json(answer, { status: answer.ok ? 200 : 409 });
					return Response.json({}, { status: 503 });
				}
				if (reload) return waitForPageHide(init.signal!);
				throw new TypeError('POST answer lost');
			}
			const url = new URL(input, 'http://fixture');
			const id = url.searchParams.get('requestId');
			if (url.pathname === '/api/model') {
				if (id === prior.id) return new Promise(resolve => { answerOld = resolve; });
				oldStop.abort();
				return Response.json({ state: 'missing' });
			}
			if (id) {
				requests.push(id);
				if (inReplacement) replacementExactReads++;
			} else latestReads++;
			if (inReplacement && latestReads >= exactReads) stop.abort();
			if (!inReplacement && state === 'pending' && requests.length >= exactReads) queueMicrotask(hide);
			if (inReplacement && recoverFromLatest) {
				if (id) throw new TypeError('The exact read lost its connection');
				return Response.json({ ...result, requestIds: [pressId] });
			}
			return Response.json(id ? result : { state: 'missing' });
		}) as typeof fetch;

		const previous = newer ? watchAgySwitch('/api/model', session, oldStop.signal,
			(value) => oldProgress.push(value), (value) => oldResults.push(value)) : undefined;
		sending = requestAgySwitch(PATH, session, {});
		expect(stored().filter((item) => item.session === session).map((item) => item.id)).toEqual([pressId]);
		if (newer) {
			expect(answerOld).toBeDefined();
			answerOld?.(Response.json(result));
			await previous;
			expect(oldProgress.includes(true)).toBe(false);
			expect(oldResults).toEqual([]);
		}
		if (reload) {
			if (!delivered || !finishing) hide();
			await sending;
			inReplacement = true;
			await readProgress();
			const unresolved = !delivered || !finishing;
			expect(requests.every((id) => id === pressId)).toBe(true);
			expect(replacementExactReads > 0).toBe(unresolved);
			if (state === 'missing') expect(replacementExactReads).toBe(16);
			if (state === 'pending') expect(progress.at(-1)).toBe(true);
			expect(progress.includes(true)).toBe(unresolved && state === 'pending');
			expect(settled).toEqual(unresolved && finishing ? [answer] : []);
			const notices = toasts.list.filter((item) => item.text === UNCONFIRMED);
			expect(notices).toHaveLength(state === 'missing' ? 1 : 0);
		} else {
			const received = await sending;
			const body = received.ok ? received.value : received.body;
			if (finishing) expect(body).toEqual(answer);
			else expect(received.ok).toBe(false);
			expect(requests.every((id) => id === pressId)).toBe(true);
			expect(requests.length > 0).toBe(!delivered || !finishing);
		}
		expect(stored()).toEqual(state === 'pending' ? [other, expect.objectContaining({ id: pressId })] : [other]);
	} finally {
		stop.abort();
		oldStop.abort();
		hide();
		await sending;
		for (const notice of toasts.list) toasts.close(notice.id);
		globalThis.fetch = originalFetch;
		globalThis.setTimeout = originalTimeout;
		if (originalStorage) Object.defineProperty(globalThis, 'sessionStorage', originalStorage);
		else Reflect.deleteProperty(globalThis, 'sessionStorage');
		if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow);
		else Reflect.deleteProperty(globalThis, 'window');
	}
});
