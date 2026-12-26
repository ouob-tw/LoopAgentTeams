// Logging a Codex account in to CPA from the 額度 tab (ouob-tw/LoopAgentTeams-work#1109), on CPA's own
// OAuth endpoints. CPA makes the login address, exchanges the code and saves the tokens; the board
// passes on the address, and the code and state of the address the user pastes back, which it reads
// as text and never opens. One login at a time, kept in memory: a restarted board has none, and CPA
// ends the one it was waiting for by itself.
//
// From CPA v8.1.38's source (internal/api/handlers/management/: `StartOAuthV8`, `RequestCodexToken`,
// `commitAndCompleteBuiltinOAuthSession`, `handleOAuthCallback`, `GetAuthStatus`, `CancelAuthSession`);
// never sent to the real CPA by a test:
// - `POST oauth/auth-url {provider, name, auth_index}` → `{status, url, state, target_auth_id}`, 404
//   for an account it does not have. A login aimed at an account saves over that account's own file, so its weight, on/off and `auth_index` stay; when another
//   account signed in, nothing is saved and the status is an error that does not say which it was.
// - `POST oauth/callback {provider, state, code}` → 200, 404 unknown state, 409 no longer waiting.
// - `GET oauth/status?state=` → `wait`, `error` with its text, or `ok` with the saved file's
//   `auth_id`. `ok` with no `auth_id` is also the answer to no state at all, and a login ended by
//   another one: a success counts only once CPA's list, read after it, has that account logged in.
// - `DELETE oauth/session?state=` → `{cancelled}`, false once it is saving or over.
//
// Each step writes one log line with its result: never the address, code, state, email or CPA's text.
import { randomUUID } from 'node:crypto';
import { CALLBACK_ADDRESS, isOpenLogin, LOGIN_REASONS, type CodexLoginAnswer, type CodexLoginView } from '../board/codex-login.ts';
import { ask, CPA_REASONS, cpaMemory, forbidden, hashKey, isCodex, isRecord, readCredentials, text, type Answer, type CpaSettings, type Credentials } from './quota.ts';
import { log } from './log.ts';

const START_PATH = '/v8/management/oauth/auth-url';
const CALLBACK_PATH = '/v8/management/oauth/callback';
const STATUS_PATH = '/v8/management/oauth/status';
const SESSION_PATH = '/v8/management/oauth/session';

const LOGIN_HOST = 'auth.openai.com';
/** How long CPA waits for the code. */
export const LOGIN_WAIT_MS = 5 * 60_000;
/** How long the board waits for CPA to exchange a code and list the account. */
const CHECK_MS = 90_000;
/** How long an ended login stays on the page. */
export const LOGIN_KEPT_MS = 10 * 60_000;
/** Whether a re-login names its account to CPA. Without it another account signing in is saved as
 *  its own, and the same account whose plan changed becomes a second file. */
const AIMED = true;

/** CPA's `ValidateOAuthState`. */
const STATE = /^(?!.*\.\.)[\w.-]{1,128}$/;

type Session = Extract<Credentials, { ok: true }>;

interface Login {
	view: CodexLoginView;
	/** What CPA was asked with; null until its list was read. */
	session: Session | null;
	state: string;
	/** The target's index, and the indexes CPA had before the login. */
	targetIndex: string | null;
	before: Set<string>;
	/** CPA may have the code although no answer said so. */
	maybeSent: boolean;
	endedAt: number;
}

export interface CodexLogin {
	/** The login under way or just ended. */
	current(): CodexLoginView | null;
	/** Ask CPA for a login address: to log the account `resetKey` in again, or for a new one with null. */
	start(resetKey: string | null): Promise<CodexLoginAnswer>;
	/** The address the user ended on, as pasted. */
	submit(id: string, pasted: string): Promise<CodexLoginAnswer>;
	/** Give up a waiting login; clear an ended one off the page. */
	cancel(id: string): Promise<CodexLoginAnswer>;
}

interface Options {
	now(): number;
	/** Called once an account is logged in, with CPA's index of it. */
	onLogin(authIndex: string): void;
	log?(level: 'INFO' | 'WARNING', message: string, fields: Record<string, unknown>): void;
	/** Between two asks of how the login goes; 1 second by default. */
	pollMs?: number;
	/** CHECK_MS by default. */
	checkMs?: number;
}

/** The address CPA gave, if it is OpenAI's login over https and carries CPA's state; else null. */
export function openAiLoginAddress(value: unknown, state: string): string | null {
	if (typeof value !== 'string' || !URL.canParse(value)) return null;
	const url = new URL(value);
	const states = url.searchParams.getAll('state');
	return url.protocol === 'https:' && url.host === LOGIN_HOST && !url.username && !url.password && states.length === 1 && states[0] === state ? url.href : null;
}

/** The code (null when OpenAI reports an error instead) and state of the address a Codex login ends
 *  on; null for any other text. Read as text: nothing is fetched. */
export function readCallback(pasted: string): { state: string; code: string | null } | null {
	const typed = pasted.trim();
	// Some browsers copy the address without its scheme.
	const address = /^(localhost|127\.0\.0\.1):/i.test(typed) ? `http://${typed}` : typed;
	if (address.length > 8192 || /\s/.test(address) || !URL.canParse(address)) return null;
	const url = new URL(address);
	const expected = new URL(CALLBACK_ADDRESS);
	if (url.protocol !== expected.protocol || url.port !== expected.port || url.pathname !== expected.pathname || url.username || url.password) return null;
	if (url.hostname !== 'localhost' && url.hostname !== '127.0.0.1') return null;
	const states = url.searchParams.getAll('state');
	const codes = url.searchParams.getAll('code');
	if (states.length !== 1 || !STATE.test(states[0]) || codes.length > 1) return null;
	if (codes[0]) return { state: states[0], code: codes[0] };
	return url.searchParams.get('error') ? { state: states[0], code: null } : null;
}

/** Why CPA ended a login, from its session error; the text itself goes nowhere. */
function endedReason(error: unknown): string {
	if (typeof error !== 'string') return LOGIN_REASONS.failed;
	if (error.startsWith('Authenticated account does not match')) return LOGIN_REASONS.mismatch;
	if (error.startsWith('Failed to exchange')) return LOGIN_REASONS.exchange;
	if (error.startsWith('Timeout waiting')) return LOGIN_REASONS.expired;
	// CPA no longer knows the login (restarted, or over a minute ago): it may have been saved.
	if (error === 'unknown or expired state') return LOGIN_REASONS.unsure;
	return LOGIN_REASONS.failed;
}

const reasonName = (reason: string) => Object.entries({ ...LOGIN_REASONS, ...CPA_REASONS }).find(([, words]) => words === reason)?.[0] ?? 'failed';
const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms).unref());

export function createCodexLogin(settings: CpaSettings, options: Options): CodexLogin {
	const cpa = cpaMemory(settings);
	const writeLog = options.log ?? ((level, message, fields) => log(level, 'board.quota', message, fields));
	let login: Login | null = null;

	const record = (step: string, ok: boolean, fields: Record<string, unknown>) => writeLog(ok ? 'INFO' : 'WARNING', 'cpa_codex_login', { step, ...fields });
	/** The page's view: no address and no deadline once the login no longer waits. */
	const move = (each: Login, phase: CodexLoginView['phase'], more: Partial<CodexLoginView> = {}) => {
		const { id, target } = each.view;
		each.view = { id, target, phase, ...more };
	};
	function fail(each: Login, reason: string, answer?: Answer) {
		move(each, 'failed', { reason, ...(reason === LOGIN_REASONS.mismatch ? { mismatch: true as const } : {}) });
		each.endedAt = options.now();
		record('end', reason === LOGIN_REASONS.cancelled, { result: reasonName(reason), ...(answer?.ok ? { http_status: answer.status } : {}) });
	}

	/** One request to CPA; a key it refused is not sent again, and marked so for every reader. */
	async function send(session: Session, path: string, body?: unknown, method?: 'DELETE'): Promise<{ answer: Answer; refused?: string }> {
		if (cpa.refused === session.keyHash) return { answer: { ok: false }, refused: CPA_REASONS.rejected };
		const answer = await ask(session.base, session.key, path, body, undefined, method);
		if (answer.ok && answer.status === 401) {
			cpa.refused = session.keyHash;
			return { answer, refused: CPA_REASONS.rejected };
		}
		return answer.ok && answer.status === 403 ? { answer, refused: forbidden(answer.body) } : { answer };
	}

	/** The login as of now: one CPA stopped waiting for has expired, one long ended is gone. */
	function settle(): Login | null {
		const now = options.now();
		if (login?.view.phase === 'waiting' && now >= login.view.expiresAt!) fail(login, LOGIN_REASONS.expired);
		if (login && !isOpenLogin(login.view) && now - login.endedAt > LOGIN_KEPT_MS) login = null;
		return login;
	}
	const answerNow = (problem?: string): CodexLoginAnswer => ({ login: settle()?.view ?? null, ...(problem ? { problem } : {}) });

	const codexRows = (list: Session) => list.files.filter((row) => isRecord(row) && isCodex(row)) as Record<string, unknown>[];

	async function start(resetKey: string | null): Promise<CodexLoginAnswer> {
		if (isOpenLogin(settle()?.view ?? null)) return answerNow(LOGIN_REASONS.busy);
		// Taken before anything is awaited: a second start finds it.
		const mine: Login = { view: { id: randomUUID(), target: null, phase: 'starting' }, session: null, state: '', targetIndex: null, before: new Set(), maybeSent: false, endedAt: 0 };
		login = mine;
		const list = await readCredentials(settings, cpa.started);
		if (!list.ok) return fail(mine, list.reason), answerNow();
		mine.session = list;
		const rows = codexRows(list);
		mine.before = new Set(rows.map((row) => text(row.auth_index)).filter((index) => index !== null));
		const row = resetKey === null ? null : rows.find((each) => text(each.auth_index) !== null && hashKey('account', text(each.auth_index)!) === resetKey);
		if (row) {
			mine.targetIndex = text(row.auth_index);
			mine.view.target = { resetKey: resetKey!, email: text(row.email) ?? '（沒有 email）' };
		}
		const aim = row && AIMED ? { name: text(row.name), auth_index: mine.targetIndex } : null;
		if (row === undefined || aim?.name === null) return fail(mine, LOGIN_REASONS.gone), answerNow();
		const asked = options.now();
		const { answer, refused } = await send(list, START_PATH, { provider: 'codex', ...aim });
		if (refused) return fail(mine, refused, answer), answerNow();
		if (!answer.ok) return fail(mine, CPA_REASONS.unreachable), answerNow();
		if (answer.status === 404) return fail(mine, LOGIN_REASONS.gone, answer), answerNow();
		if (answer.status !== 200) return fail(mine, LOGIN_REASONS.failed, answer), answerNow();
		const body = isRecord(answer.body) ? answer.body : {};
		const state = text(body.state);
		if (body.status !== 'ok' || state === null || !STATE.test(state)) return fail(mine, CPA_REASONS.garbled, answer), answerNow();
		mine.state = state;
		const url = openAiLoginAddress(body.url, state);
		// A CPA that does not say it aimed the login would save whoever signs in.
		const aimed = !aim || body.target_auth_id === row?.id;
		if (!url || !aimed) {
			fail(mine, url ? CPA_REASONS.garbled : LOGIN_REASONS.badLoginAddress, answer);
			await send(list, `${SESSION_PATH}?state=${encodeURIComponent(state)}`, undefined, 'DELETE');
			return answerNow();
		}
		move(mine, 'waiting', { url, expiresAt: asked + LOGIN_WAIT_MS });
		record('start', true, { result: 'ok', kind: resetKey === null ? 'new' : 'again' });
		return answerNow();
	}

	/** The waiting login `id` names, or null when it is another's or over. */
	const waiting = (id: string) => {
		const each = settle();
		return each?.view.id === id && each.view.phase === 'waiting' ? each : null;
	};

	/** Follows CPA until it says how the login ended, and confirms a success on its list. */
	async function follow(mine: Login): Promise<void> {
		const session = mine.session!;
		const deadline = performance.now() + (options.checkMs ?? CHECK_MS);
		let last: string = LOGIN_REASONS.unsure;
		do {
			const { answer, refused } = await send(session, `${STATUS_PATH}?state=${encodeURIComponent(mine.state)}`);
			if (refused) return fail(mine, refused, answer);
			const body = answer.ok && answer.status === 200 && isRecord(answer.body) ? answer.body : null;
			last = answer.ok ? LOGIN_REASONS.unsure : CPA_REASONS.unreachable;
			if (body?.status === 'error') return fail(mine, endedReason(body.error), answer);
			if (body?.status === 'ok') {
				const saved = text(body.auth_id);
				// Ended without saying what was saved: nothing on the list could prove it.
				if (saved === null) return fail(mine, LOGIN_REASONS.unsure, answer);
				const list = await readCredentials(settings, cpa.started);
				const row = list.ok ? codexRows(list).find((each) => each.id === saved) : undefined;
				const index = row ? text(row.auth_index) : null;
				if (row && index !== null && row.requires_sign_in === false) {
					const kind = mine.targetIndex === null ? (mine.before.has(index) ? 'updated' : 'added') : index === mine.targetIndex ? 'renewed' : 'other';
					move(mine, 'done', { result: { kind, email: text(row.email) ?? '（沒有 email）' } });
					mine.endedAt = options.now();
					record('end', true, { result: 'ok', kind });
					return options.onLogin(index);
				}
			}
			await pause(options.pollMs ?? 1000);
		} while (performance.now() < deadline);
		fail(mine, last);
	}

	async function submit(id: string, pasted: string): Promise<CodexLoginAnswer> {
		const mine = waiting(id);
		if (!mine) return answerNow(LOGIN_REASONS.over);
		const callback = readCallback(pasted);
		const held = !callback ? LOGIN_REASONS.wrongAddress : callback.state !== mine.state ? LOGIN_REASONS.otherLogin : null;
		if (!callback || held) {
			record('submit', false, { result: reasonName(held!) });
			return answerNow(held!);
		}
		const { url, expiresAt } = mine.view;
		move(mine, 'checking');
		if (callback.code === null) {
			await send(mine.session!, `${SESSION_PATH}?state=${encodeURIComponent(mine.state)}`, undefined, 'DELETE');
			fail(mine, LOGIN_REASONS.denied);
			return answerNow();
		}
		const { answer, refused } = await send(mine.session!, CALLBACK_PATH, { provider: 'codex', state: mine.state, code: callback.code });
		if (refused) return fail(mine, refused, answer), answerNow();
		if (!answer.ok || answer.status >= 500) {
			// It may have arrived all the same: pasted again, CPA answers 409 and is then followed.
			mine.maybeSent = true;
			const problem = answer.ok ? LOGIN_REASONS.failed : CPA_REASONS.unreachable;
			record('submit', false, { result: reasonName(problem), ...(answer.ok ? { http_status: answer.status } : {}) });
			move(mine, 'waiting', { url, expiresAt });
			return answerNow(problem);
		}
		// 404 and 409, a login CPA no longer waits for: its status says why.
		if (answer.status !== 200 && answer.status !== 404 && answer.status !== 409) return fail(mine, LOGIN_REASONS.failed, answer), answerNow();
		record('submit', answer.status === 200, { result: answer.status === 200 ? 'ok' : 'over', http_status: answer.status });
		void follow(mine);
		return answerNow();
	}

	async function cancel(id: string): Promise<CodexLoginAnswer> {
		const each = settle();
		if (each?.view.id === id && !isOpenLogin(each.view)) {
			login = null;
			return answerNow();
		}
		const mine = waiting(id);
		if (!mine) return answerNow(LOGIN_REASONS.over);
		move(mine, 'checking');
		const { answer, refused } = await send(mine.session!, `${SESSION_PATH}?state=${encodeURIComponent(mine.state)}`, undefined, 'DELETE');
		const cancelled = answer.ok && answer.status === 200 && isRecord(answer.body) && answer.body.cancelled === true;
		// CPA cannot save anything without the code; if it may have it, only its word counts.
		if (cancelled || !mine.maybeSent) fail(mine, LOGIN_REASONS.cancelled);
		else if (refused || !answer.ok) fail(mine, LOGIN_REASONS.unsure);
		else void follow(mine);
		return answerNow();
	}

	return { current: () => settle()?.view ?? null, start, submit, cancel };
}
