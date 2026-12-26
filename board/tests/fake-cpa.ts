// A stand-in for CPA's management API (v8 layout, as CPA v8.1.2 answers it): the credentials list,
// api-call, which answers each account's ChatGPT usage, reset-credit list and redeem requests from
// `accounts`, the cooldown reset, an account's weight and on/off (#926), and the Codex login (#1109). It records every request, so tests can count the usage asks per account. Never the real CPA. The answers carry
// stand-ins for what must never leave the board's server: host paths, account IDs, an upstream
// cookie and CPA's own status text.
import { randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';

export const FAKE_CPA_KEY = 'mgmt-key-SECRET-1';
/** Stand-ins that must not reach a page or a log. */
export const FAKE_CPA_SECRETS = [FAKE_CPA_KEY, '/home/someone/auths/codex-secret-path.json', 'acct-SECRET-id', 'user-SECRET-id', 'cookie-SECRET', 'raw status text SECRET'];

export interface FakeUsage {
	/** The upstream status api-call reports; 200 by default. */
	status?: number;
	/** The upstream body, as JSON; a string is sent as is. */
	body?: unknown;
}

/** One entry of a credential's `cooldowns`, as CPA v8.1.2 lists them (field names and reasons as
 *  seen, ouob-tw/LoopAgentTeams-work#795; the values are made up): the account itself cooling
 *  (`credential`), or one model of it (`model`, the bare model name in `model_key`). */
export interface FakeCooldown {
	scope: string;
	model_key?: string;
	reason: string;
	retry_at: string;
	remaining_seconds: number;
	backoff_level?: number;
	http_status?: number;
}

export interface FakeCpaAccount {
	authIndex: string;
	email?: string;
	plan?: string;
	/** Omitted fields are left out of the list entry; `null` too for `status`. */
	status?: string | null;
	disabled?: boolean;
	unavailable?: boolean;
	quotaBlocked?: boolean;
	requiresSignIn?: boolean;
	/** None by default, as a credential that is not cooling has it: `[]`. */
	cooldowns?: unknown;
	/** Left out of the list entry when undefined, as CPA does for an account with none set. */
	weight?: unknown;
	usage: FakeUsage;
	/** ChatGPT's reset-credit list; none left (`available_count` 0, no credits) by default. */
	resets?: FakeUsage;
	/** ChatGPT's answer to a redeem; by default the credit asked for, if listed as available, turns
	 *  `redeemed` and the answer is `reset`, else `no_credit`. */
	consume?: FakeUsage;
}

/** One credit as ChatGPT lists it (field names from a real answer, #822; the values made up). */
export function resetCredit(id: string, expiresAt: number | null, title = 'Full reset (Weekly + 5 hr)', status = 'available') {
	return {
		id,
		reset_type: 'codex_rate_limits',
		is_supported_by_plan: true,
		status,
		granted_at: new Date((expiresAt ?? Date.now()) - 30 * 86_400_000).toISOString().replace('Z', '230183Z'),
		...(expiresAt === null ? {} : { expires_at: new Date(expiresAt).toISOString().replace('Z', '230183Z') }),
		redeem_started_at: null,
		redeemed_at: null,
		profile_image_url: 'https://example.com/cookie-SECRET.png',
		profile_user_id: 'user-SECRET-id',
		title,
		description: 'raw status text SECRET'
	};
}

/** ChatGPT's reset-credit list answer around these credits; `available_count` counts the available ones unless given. */
export function resetsBody(credits: ReturnType<typeof resetCredit>[], availableCount?: number) {
	return {
		credits,
		available_count: availableCount ?? credits.filter((credit) => credit.status === 'available').length,
		total_earned_count: credits.length,
		immediate_reset_purchase_eligible: false,
		history_enabled: true
	};
}

export interface FakeCpaCall {
	path: string;
	authorization: string | null;
	/** api-call only: the account asked about, and the header it asked CPA to send. */
	authIndex?: string;
	header?: Record<string, string>;
	url?: string;
	/** api-call only: the method and raw `data` it asked CPA to send. */
	method?: string;
	data?: string;
	/** Login endpoints only: the HTTP method and the query. */
	verb?: string;
	query?: Record<string, string>;
}

/** One login session, as CPA v8.1.38's `oauthSession` (oauth_sessions.go). */
export interface FakeSession {
	/** The account a re-login is aimed at, by its index. */
	target: string | null;
	error: string | null;
	/** CPA waits 5 minutes from here for the code; the exchange after it has no such end. */
	startedAt: number;
	hasCode: boolean;
	committing: boolean;
	/** The file ID of the account saved, and when; CPA forgets a completed login after a minute. */
	authId: string | null;
	savedAt: number;
}

export interface FakeCpa {
	url: string;
	accounts: FakeCpaAccount[];
	/** The key it accepts. */
	key: string;
	/** Answer every management request with 403 remote management disabled. */
	remoteOff: boolean;
	/** Answer api-call itself (not ChatGPT) with this management status, as a ban's 403. */
	apiCallStatus: number | null;
	/** Answer the credentials list with this instead. */
	list: { status: number; body: unknown } | null;
	/** Hold the answer to the credentials list until this is done. */
	listGate: Promise<void> | null;
	/** The credentials as they were at some earlier moment (`staleNow()`): the list answer after `skip` more ones is
	 *  these, once. It stands for a reading taken before a change that reaches the board after the board's own read
	 *  back of the change. */
	staleList: { files: unknown[]; skip: number } | null;
	/** The list entries as CPA shows them now, to keep for `staleList`. */
	staleNow(): unknown[];
	/** The same for api-call. */
	apiCallGate: Promise<void> | null;
	/** Answer the cooldown reset with this management status and body instead of clearing. */
	reset: { status: number; body: unknown } | null;
	/** Hold the answer to the reset until this is done. */
	resetGate: Promise<void> | null;
	/** Answer the weight and on/off changes with this management status and body instead. */
	patch: { status: number; body: unknown } | null;
	/** Hold the answer to those changes until this is done. */
	patchGate: Promise<void> | null;
	/** Take a change as asked but list this instead afterwards: CPA saying ok to what it did not keep. */
	patchIgnored: boolean;
	/** The weight and on/off changes asked so far: the path's last part and the body, parsed. */
	patches(): { kind: 'fields' | 'status'; body: unknown }[];
	calls: FakeCpaCall[];
	/** Hold api-call's redeem answers until this is done. */
	consumeGate: Promise<void> | null;
	/** Whom the user signs in as at OpenAI: the account CPA gets for the next code it exchanges. */
	signsInAs: { email: string; plan?: string } | null;
	/** End the code exchange with this session error instead (CPA's own words). */
	exchangeError: string | null;
	/** Whether CPA uses the tokens it saved; false as when its runtime kept the old ones. */
	adopts: boolean;
	/** The clock of its 5 minutes' wait for a code. */
	now: () => number;
	/** Hold the code exchange (the session stays `wait`) until this is done. */
	exchangeGate: Promise<void> | null;
	/** Answer the login start with this address instead of OpenAI's; `{state}` is filled in. */
	loginUrl: string | null;
	/** Answer one of the login endpoints with this instead, by its last path part. */
	oauthAnswer: { on: 'auth-url' | 'callback' | 'status' | 'session'; status: number; body: unknown } | null;
	/** The login sessions CPA holds, by state. */
	sessions: Map<string, FakeSession>;
	/** The login requests so far: the last path part, the query and the body, parsed. */
	oauthCalls(): { on: string; method: string; query: Record<string, string>; body: unknown }[];
	/** The usage asks so far for one account. */
	usageCalls(authIndex: string): number;
	/** The reset-credit list asks so far for one account. */
	resetListCalls(authIndex: string): number;
	/** The redeems asked so far: the account and the body sent to ChatGPT, parsed. */
	consumes(): { authIndex: string; body: unknown; header: Record<string, string> }[];
	/** The cooldown resets asked so far, by `auth_index` (null when the body had none). */
	resets(): (string | null)[];
	close(): Promise<void>;
}

/** ChatGPT's usage answer as the real one is shaped: windows of `limit_window_seconds`, `reset_at` in seconds. */
export function usageBody(plan: string, primary: { used: number; seconds: number; resetAt: number }, secondary: { used: number; seconds: number; resetAt: number } | null = null) {
	const window = (value: { used: number; seconds: number; resetAt: number }) => ({
		used_percent: value.used,
		limit_window_seconds: value.seconds,
		reset_after_seconds: 100,
		reset_at: Math.floor(value.resetAt / 1000)
	});
	return {
		user_id: 'user-SECRET-id',
		account_id: 'acct-SECRET-id',
		email: 'upstream@example.com',
		plan_type: plan,
		rate_limit: { allowed: true, limit_reached: false, primary_window: window(primary), secondary_window: secondary ? window(secondary) : null },
		credits: { has_credits: false, unlimited: false, balance: '0' }
	};
}

function entry(account: FakeCpaAccount) {
	return {
		id: `codex-${account.authIndex}.json`,
		auth_index: account.authIndex,
		name: `codex-${account.authIndex}.json`,
		provider: 'codex',
		type: 'codex',
		source: 'file',
		path: '/home/someone/auths/codex-secret-path.json',
		account: 'acct-SECRET-id',
		account_type: 'oauth',
		...(account.email === undefined ? {} : { email: account.email }),
		...(account.status === undefined || account.status === null ? {} : { status: account.status, status_message: 'raw status text SECRET' }),
		...(account.disabled === undefined ? {} : { disabled: account.disabled }),
		...(account.unavailable === undefined ? {} : { unavailable: account.unavailable }),
		...(account.quotaBlocked === undefined ? {} : { quota_blocked: account.quotaBlocked }),
		...(account.requiresSignIn === undefined ? {} : { requires_sign_in: account.requiresSignIn }),
		id_token: { chatgpt_account_id: 'acct-SECRET-id', ...(account.plan ? { plan_type: account.plan } : {}) },
		cooldowns: account.cooldowns ?? [],
		...(account.weight === undefined ? {} : { weight: account.weight })
	};
}

/** An account out of quota, as the list has it: the account cooling for its quota, and each model
 *  with it; the model whose request used it up has the reason `quota`. */
export function spentAccount(authIndex: string, retryAt: number, models = { 'gpt-6-astra': 'quota', 'gpt-6-luna': 'credential_quota' }): FakeCpaAccount {
	// Nanoseconds, as CPA writes its times.
	const until = { retry_at: new Date(retryAt).toISOString().replace('Z', '206499Z'), remaining_seconds: 148_478 };
	return {
		authIndex,
		email: `${authIndex}@example.com`,
		plan: 'plus',
		status: 'error',
		disabled: false,
		unavailable: true,
		quotaBlocked: true,
		requiresSignIn: false,
		cooldowns: [
			{ scope: 'credential', reason: 'credential_quota', ...until },
			...Object.entries(models).map(([model_key, reason]) => ({ scope: 'model', model_key, reason, ...until, ...(reason === 'quota' ? { backoff_level: 0, http_status: 429 } : {}) }))
		] satisfies FakeCooldown[],
		usage: {}
	};
}

/** An account whose one model is cooling and nothing else. `quota` is what CPA v8.1.2 gives any plain
 *  429 of that model, such as `rate_limit_exceeded`; `transient_rate_limit` is one for capacity (both
 *  from its source, not seen in a real answer, ouob-tw/LoopAgentTeams-work#795). */
export function limitedAccount(authIndex: string, retryAt: number, reason = 'quota'): FakeCpaAccount {
	const limited = { scope: 'model', model_key: 'gpt-6-luna', reason, retry_at: new Date(retryAt).toISOString(), remaining_seconds: 30, backoff_level: 0, http_status: 429 };
	return { ...spentAccount(authIndex, retryAt), quotaBlocked: false, cooldowns: [limited] satisfies FakeCooldown[] };
}

const RESET_PATH = '/v8/management/routing/cooldown/reset';
const FIELDS_PATH = '/v8/management/credentials/fields';
const STATUS_PATH = '/v8/management/credentials/status';

async function bodyOf(request: IncomingMessage): Promise<string> {
	const chunks: Buffer[] = [];
	for await (const chunk of request) chunks.push(chunk as Buffer);
	return Buffer.concat(chunks).toString('utf8');
}

const OAUTH_PATH = '/v8/management/oauth/';

const USAGE_URL = 'https://chatgpt.com/backend-api/wham/usage';
const RESETS_URL = 'https://chatgpt.com/backend-api/wham/rate-limit-reset-credits';
const CONSUME_URL = 'https://chatgpt.com/backend-api/wham/rate-limit-reset-credits/consume';

export async function startFakeCpa(accounts: FakeCpaAccount[] = []): Promise<FakeCpa> {
	const apiCalls = (authIndex: string, url: string) => fake.calls.filter((call) => call.path === '/v8/management/requests/api-call' && call.authIndex === authIndex && call.url === url);
	const fake: Omit<FakeCpa, 'url' | 'close'> = {
		accounts,
		key: FAKE_CPA_KEY,
		remoteOff: false,
		apiCallStatus: null,
		list: null,
		listGate: null,
		staleList: null,
		staleNow: () => fake.accounts.map(entry),
		apiCallGate: null,
		reset: null,
		resetGate: null,
		patch: null,
		patchGate: null,
		patchIgnored: false,
		consumeGate: null,
		signsInAs: null,
		exchangeError: null,
		exchangeGate: null,
		adopts: true,
		now: Date.now,
		loginUrl: null,
		oauthAnswer: null,
		sessions: new Map(),
		oauthCalls: () =>
			fake.calls
				.filter((call) => call.path.startsWith(OAUTH_PATH))
				.map((call) => ({ on: call.path.slice(OAUTH_PATH.length), method: call.verb!, query: call.query!, body: call.data ? JSON.parse(call.data) : null })),
		calls: [],
		usageCalls: (authIndex) => apiCalls(authIndex, USAGE_URL).length,
		resetListCalls: (authIndex) => apiCalls(authIndex, RESETS_URL).length,
		consumes: () =>
			fake.calls
				.filter((call) => call.path === '/v8/management/requests/api-call' && call.url === CONSUME_URL)
				.map((call) => ({ authIndex: call.authIndex!, body: call.data === undefined ? undefined : JSON.parse(call.data), header: call.header ?? {} })),
		resets: () => fake.calls.filter((call) => call.path === RESET_PATH).map((call) => call.authIndex ?? null),
		patches: () =>
			fake.calls
				.filter((call) => call.path === FIELDS_PATH || call.path === STATUS_PATH)
				.map((call) => ({ kind: call.path === FIELDS_PATH ? ('fields' as const) : ('status' as const), body: call.data === undefined ? null : JSON.parse(call.data) }))
	};
	/** CPA's wait for the code, the exchange and `commitAndCompleteBuiltinOAuthSession`: a login aimed at
	 *  an account saves over that account's own file, keeping its weight and on/off, or is refused with
	 *  nothing saved when another account signed in; one not aimed saves to the file its identity names. */
	const exchange = async (state: string) => {
		await fake.exchangeGate;
		const session = fake.sessions.get(state);
		if (!session || session.error || session.authId) return;
		if (fake.exchangeError) return void (session.error = fake.exchangeError);
		const who = fake.signsInAs;
		if (!who) return void (session.error = 'Failed to exchange authorization code for tokens: raw status text SECRET');
		const target = session.target === null ? null : fake.accounts.find((one) => one.authIndex === session.target);
		if (session.target !== null && target?.email !== who.email) return void (session.error = 'Authenticated account does not match target credential');
		let account = target ?? fake.accounts.find((one) => one.email === who.email);
		if (!account) {
			account = { authIndex: `new-${fake.accounts.length}`, email: who.email, disabled: false, usage: { body: usageBody(who.plan ?? 'plus', { used: 5, seconds: 18_000, resetAt: Date.now() + 3_600_000 }) } };
			fake.accounts.push(account);
		}
		Object.assign(account, { status: account.disabled ? 'disabled' : 'active', unavailable: false, requiresSignIn: false, ...(who.plan ? { plan: who.plan } : {}) });
		session.authId = entry(account).id;
		session.savedAt = fake.now();
	};
	const server = createServer(async (request, response) => {
		const send = (status: number, body: unknown) => {
			response.writeHead(status, { 'content-type': 'application/json' });
			response.end(JSON.stringify(body));
		};
		const path = (request.url ?? '').split('?')[0];
		const authorization = request.headers.authorization ?? null;
		const raw = await bodyOf(request);
		const call: FakeCpaCall = { path, authorization };
		fake.calls.push(call);
		if (fake.remoteOff) return send(403, { error: 'remote management disabled' });
		if (authorization !== `Bearer ${fake.key}`) return send(401, { error: 'invalid management key' });
		if (request.method === 'GET' && path === '/v8/management/credentials') {
			await fake.listGate;
			if (fake.staleList && fake.staleList.skip-- <= 0) {
				const { files } = fake.staleList;
				fake.staleList = null;
				return send(200, { files, observed_at: new Date().toISOString() });
			}
			return fake.list ? send(fake.list.status, fake.list.body) : send(200, { files: fake.accounts.map(entry), observed_at: new Date().toISOString() });
		}
		if (request.method === 'POST' && path === '/v8/management/requests/api-call') {
			const asked = JSON.parse(raw) as { auth_index: string; url: string; method?: string; header: Record<string, string>; data?: string };
			Object.assign(call, { authIndex: asked.auth_index, header: asked.header, url: asked.url, method: asked.method, data: asked.data });
			await fake.apiCallGate;
			if (asked.url === CONSUME_URL) await fake.consumeGate;
			if (fake.apiCallStatus !== null) return send(fake.apiCallStatus, { error: 'IP banned due to too many failed attempts. Try again in 29m' });
			const account = fake.accounts.find((one) => one.authIndex === asked.auth_index);
			if (!account) return send(404, { error: 'auth not found' });
			// CPA swaps $TOKEN$ for the account's token; a request without it would reach ChatGPT unsigned.
			if (asked.header?.Authorization !== 'Bearer $TOKEN$') return send(200, { status_code: 401, header: {}, body: '{"detail":"Unauthorized"}' });
			const answer = (upstream: FakeUsage) =>
				send(200, {
					status_code: upstream.status ?? 200,
					header: { 'Set-Cookie': ['session=cookie-SECRET'] },
					body: typeof upstream.body === 'string' ? upstream.body : JSON.stringify(upstream.body ?? {})
				});
			if (asked.url === RESETS_URL && asked.method === 'GET') return answer(account.resets ?? { body: resetsBody([]) });
			if (asked.url === CONSUME_URL && asked.method === 'POST') {
				const sent = JSON.parse(asked.data ?? '{}') as { credit_id?: string; redeem_request_id?: string };
				// ChatGPT needs a request ID with each redeem (openai/codex types.rs); without one, a 400.
				if (typeof sent.redeem_request_id !== 'string' || !sent.redeem_request_id) return answer({ status: 400, body: '{"detail":"redeem_request_id required"}' });
				if (account.consume) return answer(account.consume);
				const wanted = sent.credit_id;
				const list = (account.resets?.body ?? null) as ReturnType<typeof resetsBody> | null;
				const credit = list?.credits?.find((one) => one.id === wanted && one.status === 'available');
				if (!list || !credit) return answer({ body: { code: 'no_credit', windows_reset: 0 } });
				credit.status = 'redeemed';
				list.available_count -= 1;
				return answer({ body: { code: 'reset', windows_reset: 2 } });
			}
			if (asked.url !== USAGE_URL || asked.method !== 'GET') return send(200, { status_code: 404, header: {}, body: '{"detail":"Not Found"}' });
			return answer(account.usage);
		}
		// CPA v8.1.2's `ResetQuota` handler (internal/api/handlers/management/quota.go), read from its
		// source: never seen from a real CPA, which tests must not reset. It clears every cooldown of
		// the account; the routing state comes back as a healthy credential's.
		if (request.method === 'POST' && path === RESET_PATH) {
			let asked: unknown = null;
			try {
				asked = JSON.parse(raw);
			} catch {
				// Left null: CPA answers 400 invalid request body.
			}
			const authIndex = typeof asked === 'object' && asked !== null && typeof (asked as { auth_index?: unknown }).auth_index === 'string' ? (asked as { auth_index: string }).auth_index : null;
			call.authIndex = authIndex ?? undefined;
			await fake.resetGate;
			if (fake.reset) return send(fake.reset.status, fake.reset.body);
			if (asked === null) return send(400, { error: 'invalid request body' });
			if (!authIndex?.trim()) return send(400, { error: 'auth_index is required' });
			const account = fake.accounts.find((one) => one.authIndex === authIndex);
			if (!account) return send(404, { error: 'auth not found' });
			const models = Array.isArray(account.cooldowns) ? account.cooldowns.flatMap((one: { model_key?: string }) => (one.model_key ? [one.model_key] : [])) : [];
			Object.assign(account, { cooldowns: [], status: 'active', unavailable: false, quotaBlocked: false });
			return send(200, { status: 'ok', auth_index: authIndex, models });
		}
		// CPA v8.1.2's `PatchAuthFileFields` and `PatchAuthFileStatus`
		// (internal/api/handlers/management/auth_files_fields.go), the answers as that CPA gave them in
		// a container of its own (#926): the account found by its file name, and for on/off its index too.
		if (request.method === 'PATCH' && (path === FIELDS_PATH || path === STATUS_PATH)) {
			call.data = raw;
			await fake.patchGate;
			if (fake.patch) return send(fake.patch.status, fake.patch.body);
			let asked: Record<string, unknown>;
			try {
				asked = JSON.parse(raw);
			} catch {
				return send(400, { error: 'invalid request body' });
			}
			const name = typeof asked.name === 'string' ? asked.name.trim() : '';
			if (!name) return send(400, { error: 'name is required' });
			const account = fake.accounts.find((one) => entry(one).name === name && (path === FIELDS_PATH || asked.auth_index === undefined || asked.auth_index === one.authIndex));
			if (path === STATUS_PATH) {
				if (typeof asked.disabled !== 'boolean') return send(400, { error: 'disabled is required' });
				if (!account) return send(404, { error: 'auth file not found' });
				if (!fake.patchIgnored) Object.assign(account, { disabled: asked.disabled, status: asked.disabled ? 'disabled' : 'active' });
				return send(200, { status: 'ok', disabled: asked.disabled });
			}
			if (!account) return send(404, { error: 'auth file not found' });
			// Only what the board sends; CPA itself takes other fields too, which the board never asks for.
			if (Object.keys(asked).sort().join() !== 'name,weight') return send(400, { error: 'raw status text SECRET' });
			const weight = asked.weight;
			if (typeof weight !== 'number' || !Number.isInteger(weight)) return send(400, { error: 'weight must be an integer' });
			if (weight > 1_000_000) return send(400, { error: 'weight must not exceed 1000000' });
			if (!fake.patchIgnored) account.weight = Math.max(0, weight);
			return send(200, { status: 'ok' });
		}
		// CPA v8.1.38's login endpoints (`StartOAuthV8`, `handleOAuthCallback`, `GetAuthStatus` and
		// `CancelAuthSession` in internal/api/handlers/management/), read from its source: a real login
		// needs OpenAI, so no test and no person has seen these from a real CPA.
		if (path.startsWith(OAUTH_PATH)) {
			const on = path.slice(OAUTH_PATH.length);
			const query = Object.fromEntries(new URL(request.url!, 'http://cpa').searchParams);
			Object.assign(call, { verb: request.method, query, ...(raw ? { data: raw } : {}) });
			if (fake.oauthAnswer?.on === on) return send(fake.oauthAnswer.status, fake.oauthAnswer.body);
			let asked: Record<string, unknown> = {};
			try {
				if (raw) asked = JSON.parse(raw);
			} catch {
				return send(400, { error: 'invalid request body' });
			}
			if (request.method === 'POST' && on === 'auth-url') {
				if (asked.provider !== 'codex') return send(400, { error: 'provider is required' });
				const aimed = asked.name !== undefined || asked.auth_index !== undefined;
				const target = aimed ? fake.accounts.find((one) => (asked.name === undefined || entry(one).name === asked.name) && (asked.auth_index === undefined || one.authIndex === asked.auth_index)) : null;
				if (aimed && !target) return send(404, { error: 'auth file not found' });
				const state = randomBytes(16).toString('hex');
				fake.sessions.set(state, { target: target?.authIndex ?? null, error: null, startedAt: fake.now(), hasCode: false, committing: false, authId: null, savedAt: 0 });
				const url = (fake.loginUrl ?? 'https://auth.openai.com/oauth/authorize?client_id=app_fake&redirect_uri=http%3A%2F%2Flocalhost%3A1455%2Fauth%2Fcallback&state={state}').replace('{state}', state);
				return send(200, { status: 'ok', url, state, ...(target ? { target_auth_id: entry(target).id } : {}) });
			}
			const state = String((on === 'callback' ? asked.state : query.state) ?? '').trim();
			for (const [key, one] of fake.sessions) if (one.authId && fake.now() - one.savedAt > 60_000) fake.sessions.delete(key);
			const session = fake.sessions.get(state);
			if (session && !session.hasCode && !session.error && fake.now() - session.startedAt > 5 * 60_000) session.error = 'Timeout waiting for OAuth callback';
			if (request.method === 'POST' && on === 'callback') {
				if (!state) return send(400, { status: 'error', error: 'state is required' });
				if (!asked.code && !asked.error) return send(400, { status: 'error', error: 'code or error is required' });
				if (!session) return send(404, { status: 'error', error: 'unknown or expired state' });
				if (session.authId) return send(409, { status: 'error', error: 'oauth flow is already completed' });
				if (session.error) return send(409, { status: 'error', error: session.error });
				session.hasCode = true;
				void exchange(state);
				return send(200, { status: 'ok' });
			}
			if (request.method === 'GET' && on === 'status') {
				if (!state) return send(200, { status: 'ok' });
				if (!session) return send(200, { status: 'error', error: 'unknown or expired state' });
				if (session.authId) return send(200, { status: 'ok', auth_id: session.authId, saved: true, adopted: fake.adopts, requires_sign_in: false });
				return send(200, session.error ? { status: 'error', error: session.error } : { status: 'wait' });
			}
			if (request.method === 'DELETE' && on === 'session') {
				if (!state) return send(400, { status: 'error', error: 'missing state' });
				const cancelled = !!session && !session.error && !session.authId && !session.committing;
				if (cancelled) fake.sessions.delete(state);
				return send(200, { status: 'ok', cancelled });
			}
		}
		send(404, { error: 'not found' });
	});
	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
	const { port } = server.address() as AddressInfo;
	return Object.assign(fake, {
		url: `http://127.0.0.1:${port}`,
		close: () => new Promise<void>((resolve) => server.close(() => resolve()))
	}) as FakeCpa;
}
