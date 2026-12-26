// The 額度 tab's hold on the one Codex login (ouob-tw/LoopAgentTeams-work#1109), shared by the quota
// cards, the account rows and the login panel. The server keeps the login, so a page loaded again
// goes on with it; while one is open the page asks how it goes.
import { request } from './api.ts';
import { isOpenLogin, type CodexLoginAnswer, type CodexLoginRequest, type CodexLoginView } from './codex-login.ts';

const PATH = '/api/quota/codex-login';
export const LOGIN_POLL_MS = 2000;

export class CodexLoginState {
	login = $state.raw<CodexLoginView | null>(null);
	/** Why the last request was held back; the login itself goes on. */
	problem = $state<string | null>(null);
	sending = $state(false);
	/** Counts the page's own requests, so a poll sent before one never undoes its answer. */
	#asked = 0;

	get open() {
		return isOpenLogin(this.login);
	}

	async load() {
		const asked = this.#asked;
		const answer = await request<CodexLoginAnswer>(PATH);
		// A failed poll changes nothing: the next one asks again.
		if (answer.ok && asked === this.#asked) this.login = answer.value.login;
	}

	async #send(body: CodexLoginRequest) {
		if (this.sending) return;
		this.#asked++;
		this.sending = true;
		this.problem = null;
		const answer = await request<CodexLoginAnswer>(PATH, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
		this.#asked++;
		this.sending = false;
		if (answer.ok) {
			this.login = answer.value.login;
			this.problem = answer.value.problem ?? null;
			return;
		}
		const { reason } = (answer.kind === 'http' && answer.body ? answer.body : {}) as { reason?: unknown };
		this.problem = typeof reason === 'string' ? reason : '沒有收到看板的回應，請再試一次';
	}

	start = (resetKey: string | null) => this.#send({ action: 'start', resetKey });
	restart = () => this.start(this.login?.target?.resetKey ?? null);
	submit = (text: string) => (this.login ? this.#send({ action: 'submit', id: this.login.id, text }) : Promise.resolve());
	cancel = () => (this.login ? this.#send({ action: 'cancel', id: this.login.id }) : Promise.resolve());
}
