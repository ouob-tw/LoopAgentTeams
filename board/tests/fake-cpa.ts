// A stand-in for CPA's management API (v8 layout, as CPA v8.1.2 answers it): the credentials list,
// api-call, which answers each account's ChatGPT usage request from `accounts`, and the cooldown
// reset. It records every request, so tests can count the usage asks per account. Never the real CPA. The answers carry
// stand-ins for what must never leave the board's server: host paths, account IDs, an upstream
// cookie and CPA's own status text.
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
	usage: FakeUsage;
}

export interface FakeCpaCall {
	path: string;
	authorization: string | null;
	/** api-call only: the account asked about, and the header it asked CPA to send. */
	authIndex?: string;
	header?: Record<string, string>;
	url?: string;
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
	/** The same for api-call. */
	apiCallGate: Promise<void> | null;
	/** Answer the cooldown reset with this management status and body instead of clearing. */
	reset: { status: number; body: unknown } | null;
	/** Hold the answer to the reset until this is done. */
	resetGate: Promise<void> | null;
	calls: FakeCpaCall[];
	/** The usage asks so far for one account. */
	usageCalls(authIndex: string): number;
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
		cooldowns: account.cooldowns ?? []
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

async function bodyOf(request: IncomingMessage): Promise<string> {
	const chunks: Buffer[] = [];
	for await (const chunk of request) chunks.push(chunk as Buffer);
	return Buffer.concat(chunks).toString('utf8');
}

export async function startFakeCpa(accounts: FakeCpaAccount[] = []): Promise<FakeCpa> {
	const fake: Omit<FakeCpa, 'url' | 'close'> = {
		accounts,
		key: FAKE_CPA_KEY,
		remoteOff: false,
		apiCallStatus: null,
		list: null,
		listGate: null,
		apiCallGate: null,
		reset: null,
		resetGate: null,
		calls: [],
		usageCalls: (authIndex) => fake.calls.filter((call) => call.path === '/v8/management/requests/api-call' && call.authIndex === authIndex).length,
		resets: () => fake.calls.filter((call) => call.path === RESET_PATH).map((call) => call.authIndex ?? null)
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
			return fake.list ? send(fake.list.status, fake.list.body) : send(200, { files: fake.accounts.map(entry), observed_at: new Date().toISOString() });
		}
		if (request.method === 'POST' && path === '/v8/management/requests/api-call') {
			const asked = JSON.parse(raw) as { auth_index: string; url: string; header: Record<string, string> };
			Object.assign(call, { authIndex: asked.auth_index, header: asked.header, url: asked.url });
			await fake.apiCallGate;
			if (fake.apiCallStatus !== null) return send(fake.apiCallStatus, { error: 'IP banned due to too many failed attempts. Try again in 29m' });
			const account = fake.accounts.find((one) => one.authIndex === asked.auth_index);
			if (!account) return send(404, { error: 'auth not found' });
			// CPA swaps $TOKEN$ for the account's token; a request without it would reach ChatGPT unsigned.
			if (asked.header?.Authorization !== 'Bearer $TOKEN$') return send(200, { status_code: 401, header: {}, body: '{"detail":"Unauthorized"}' });
			const usage = account.usage;
			const body = typeof usage.body === 'string' ? usage.body : JSON.stringify(usage.body ?? {});
			return send(200, { status_code: usage.status ?? 200, header: { 'Set-Cookie': ['session=cookie-SECRET'] }, body });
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
		send(404, { error: 'not found' });
	});
	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
	const { port } = server.address() as AddressInfo;
	return Object.assign(fake, {
		url: `http://127.0.0.1:${port}`,
		close: () => new Promise<void>((resolve) => server.close(() => resolve()))
	}) as FakeCpa;
}
