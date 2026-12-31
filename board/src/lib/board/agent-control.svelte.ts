// What the page keeps about actions on the Herdr 分頁's agents: the operation record of the
// agents it has opened, what a model or permission switch may offer them, and one attempt at a
// time of sending text, interrupting, closing, pausing or resuming its HCOM link, or switching.
import { STEER_REASON, type AgentAction, type AgentActionResponse, type SteerResponse, type WorkspaceContents } from './agent-actions.ts';
import { request } from './api.ts';
import { appliedAgyChoice, hasPendingAgySwitch, requestAgySwitch } from './agy-switch-request.ts';
import type { ClosedAgent, ClosedResume, ClosedResumeResponse } from './closed-agents.ts';
import type { Outcome } from './messaging.svelte.ts';
import { NO_CHOICE, type AgentModelStatus, type ModelChoice, type SwitchResponse, type SwitchView } from './models.ts';
import { AGY_MODE_LABEL, AGY_OFFERED_MODES, permissionKey, type PermissionClient, type PermissionStatus } from './permissions.ts';

/** No answer came back, so the action may or may not have been done. */
const UNKNOWN_OUTCOME = '沒有收到看板伺服器的回應，不確定有沒有執行；再試之前請先看操作紀錄。';

const STEER_GIVE_UP_MS = 5_000;
/** How long a started 接回 reads as under way without the board saying so. */
const ASKED_KEPT_MS = 10_000;
/** How long the confirmation of a resumed agy may take before its result is called unknown. */
const AGY_CONFIRM_MS = 120_000;
/** With no answer to a 接回 by then, its outcome is unknown: past the server's own waits, which add up. */
const RESUME_MS = 300_000;

export const AGY_CONTROL_WAIT = Symbol('agy-control-wait');
export type AgyControlWait = { unpause: number };

class AgentControl {
	/** Operation record by session ID, newest first; an agent is missing until its record is loaded. */
	log = $state<Record<string, AgentAction[]>>({});
	/** Its model switches, newest first, loaded with the record. */
	switches = $state<Record<string, SwitchView[]>>({});
	loadFailed = $state<Record<string, boolean>>({});
	/** What a switch may offer, by session ID; missing until loaded. */
	model = $state<Record<string, AgentModelStatus>>({});
	/** Its permission mode and what a permission switch offers, by session ID; missing until loaded. */
	permission = $state<Record<string, PermissionStatus>>({});
	/** Agents whose permission switch is under way, so a pop-up opened again meanwhile offers none. */
	permissionSending = $state<Record<string, boolean>>({});
	/** Restarts this page asked for that have not answered: the agent is off Herdr's list meanwhile. */
	relinking = $state<Record<string, boolean>>({});
	/** The latest load started per agent; an older one that answers later is dropped. */
	#loads: Record<string, number> = {};

	/** How many entries the agent's operation record shows; null until it is loaded. */
	logCount(agentId: string): number | null {
		const log = this.log[agentId];
		return log ? log.length + (this.switches[agentId]?.length ?? 0) : null;
	}

	async load(agentId: string): Promise<void> {
		const load = (this.#loads[agentId] = (this.#loads[agentId] ?? 0) + 1);
		let entries: AgentAction[] | undefined;
		let switches: SwitchView[] = [];
		const switchPending = hasPendingAgySwitch(agentId);
		const result = await request<{ entries: AgentAction[]; switches?: SwitchView[] }>(`/api/agents/log?session=${encodeURIComponent(agentId)}`);
		if (!result.ok && result.unpaired) return;
		if (!result.ok && result.kind === 'network' && (switchPending || hasPendingAgySwitch(agentId))) return;
		// Herdr no longer lists it: its page says so, and there is no record to show.
		const gone = !result.ok && result.status === 404;
		// Otherwise a failure is reported below, unless a newer load has taken over.
		if (result.ok) ({ entries, switches = [] } = result.value);
		if (load !== this.#loads[agentId]) return;
		if (entries) {
			this.log[agentId] = entries;
			this.switches[agentId] = switches;
		}
		this.loadFailed[agentId] = !entries && !gone;
	}

	/** An agent Herdr has no session for yet (null) has no record to load. */
	async #post(path: string, agentId: string | null, body: object, signal?: AbortSignal, agySwitch = false): Promise<Outcome> {
		const result = agySwitch && agentId !== null ? await requestAgySwitch('/api/agents/model', agentId, body) : await request<AgentActionResponse | SwitchResponse | ClosedResumeResponse>(path, {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ session: agentId, ...body }),
			signal
		});
		if (!result.ok && result.kind === 'network') {
			if (agentId !== null) void this.load(agentId);
			return { ok: false, reason: UNKNOWN_OUTCOME, unknown: true };
		}
		if (!result.ok && result.unpaired) return { ok: false, reason: '這台裝置已不是登入狀態，沒有執行。' };
		const answer = (result.ok ? result.value : result.body) as AgentActionResponse | SwitchResponse | ClosedResumeResponse | null | undefined;
		if (!result.ok && result.status === 400) return { ok: false, reason: '看板伺服器不接受這個請求，沒有執行。' };
		if (agentId !== null) void this.load(agentId);
		if (typeof answer?.ok !== 'boolean') return { ok: false, reason: UNKNOWN_OUTCOME, unknown: true };
		const logNote = answer.logError ? `（送出紀錄寫入失敗：${answer.logError}）` : '';
		const abandon = answer && 'abandon' in answer ? answer.abandon : null;
		// A switch's entry has the settings it went to; a relink is an action of its own.
		const entry = answer && 'entry' in answer ? answer.entry : null;
		const nativeSwitch = entry && 'to' in entry && entry.route === 'in-place' ? (entry.state === 'done' ? 'applied' : 'pending') : undefined;
		const restarted = !!entry && (('to' in entry && !nativeSwitch) || ('action' in entry && entry.action === 'relink'));
		const note = (path === '/api/agents/close' || agySwitch) ? answer.reason ?? '' : '';
		const agyApplied = agySwitch ? appliedAgyChoice(answer as SwitchResponse) : undefined;
		return { ok: answer.ok, reason: answer.ok ? (note + logNote) || null : answer.reason + logNote, abandon, nativeSwitch,
			...(agyApplied && { agyApplied, alreadySet: !!(answer as SwitchResponse).alreadySet }), ...(restarted && { restarted }) };
	}

	/** The user's word that a resumed agy may be given messages as it is; `unknown` without an answer in time. */
	confirmAgy(agentId: string): Promise<Outcome> {
		return this.#post('/api/agents/agy-confirm', agentId, {}, AbortSignal.timeout(AGY_CONFIRM_MS));
	}

	/** One attempt; the caller keeps the text when it fails. */
	send(agentId: string, text: string): Promise<Outcome> {
		return this.#post('/api/agents/send', agentId, { text });
	}

	/** 插隊: send the queued messages at once; `expectedText` is the latest one the page showed. With
	 *  no answer it may or may not have been done. */
	async steer(agentId: string, expectedText: string): Promise<Outcome & { alreadyDelivered?: true }> {
		const result = await request<SteerResponse>('/api/agents/steer', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ session: agentId, expectedText }),
			// The button is held no longer than this, whether or not the board has answered.
			signal: AbortSignal.timeout(STEER_GIVE_UP_MS)
		});
		if (!result.ok && result.kind !== 'network' && result.unpaired) return { ok: false, reason: '這台裝置已不是登入狀態，沒有執行。' };
		void this.load(agentId);
		const answer = (result.ok ? result.value : result.kind === 'network' ? null : result.body) as SteerResponse | null | undefined;
		if (typeof answer?.ok !== 'boolean') return { ok: false, reason: STEER_REASON.transportUncertain, unknown: true };
		return { ok: answer.ok, reason: answer.reason, ...(answer.alreadyDelivered && { alreadyDelivered: true as const }) };
	}

	/** Press Esc in the agent's pane, after the user confirmed it. */
	interrupt(agentId: string): Promise<Outcome> {
		return this.#post('/api/agents/interrupt', agentId, {});
	}

	/** Close the agent and its Herdr pane, after the user confirmed it. */
	close(agentId: string): Promise<Outcome> {
		return this.#post('/api/agents/close', agentId, {});
	}

	/** Pause the agent's HCOM link, after the user confirmed it. */
	pause(agentId: string, signal?: AbortSignal): Promise<Outcome> {
		return this.#post('/api/agents/pause', agentId, {}, signal);
	}

	/** Restart one with no hcom hooks so it links; answers once it is back or that failed. */
	async relink(agentId: string, signal?: AbortSignal): Promise<Outcome> {
		this.relinking[agentId] = true;
		const outcome = await this.#post('/api/agents/relink', agentId, {}, signal);
		delete this.relinking[agentId];
		return outcome;
	}

	/** Resume its paused HCOM link, after the user confirmed it; answers once it is back or the wait ran out. */
	unpause(agentId: string, signal?: AbortSignal): Promise<Outcome> {
		return this.#post('/api/agents/unpause', agentId, {}, signal);
	}

	/** Move the card's Herdr tab next to the tab `onto`, the one it was dropped on, in its workspace. */
	moveTab(agentId: string | null, place: { workspace: string; tab: string }, onto: string): Promise<Outcome> {
		return this.#post('/api/agents/tab/move', agentId, { ...place, onto });
	}

	/** Move a Herdr workspace next to the workspace `onto`, the one it was dropped on. */
	moveWorkspace(workspace: string, onto: string): Promise<Outcome> {
		return this.#post('/api/agents/workspace/move', null, { workspace, onto });
	}

	/** What closing the workspace would take with it, read now; or why it cannot be told. */
	async workspaceContents(workspace: string): Promise<{ ok: true; contents: WorkspaceContents } | { ok: false; reason: string }> {
		const result = await request<WorkspaceContents>(`/api/agents/workspace/close?workspace=${encodeURIComponent(workspace)}`);
		if (result.ok) return { ok: true, contents: result.value };
		const reason = (result.body as { reason?: unknown } | null | undefined)?.reason;
		return { ok: false, reason: typeof reason === 'string' ? reason : '沒有收到看板伺服器的回應。' };
	}

	/** Close a Herdr workspace with everything in it, after the user confirmed how many agents and
	 *  tabs it has. */
	closeWorkspace(workspace: string, confirmed: Pick<WorkspaceContents, 'agents' | 'tabs'>): Promise<Outcome> {
		return this.#post('/api/agents/workspace/close', null, { workspace, agents: confirmed.agents, tabs: confirmed.tabs });
	}

	/** Rename the card's Herdr tab; the label is already trimmed and not empty. */
	renameTab(agentId: string | null, place: { workspace: string; tab: string }, label: string): Promise<Outcome> {
		return this.#post('/api/agents/tab/rename', agentId, { ...place, label });
	}

	/** Read what a switch may offer; a failed read leaves the form without options. */
	async loadModel(agentId: string, signal?: AbortSignal): Promise<void> {
		const result = await request<AgentModelStatus>(`/api/agents/model?session=${encodeURIComponent(agentId)}`, { signal });
		// A failure is shown as still loading.
		if (result.ok) this.model[agentId] = result.value;
	}

	/** Read the mode of this client and session. */
	async loadPermission(client: PermissionClient, agentId: string, signal?: AbortSignal): Promise<void> {
		const key = permissionKey(client, agentId);
		const query = new URLSearchParams({ session: agentId, client });
		const timeout = client === 'agy' ? AbortSignal.timeout(20_000) : undefined;
		const result = await request<PermissionStatus>(`/api/agents/permission?${query}`, {
			signal: signal && timeout ? AbortSignal.any([signal, timeout]) : signal ?? timeout
		});
		if (signal?.aborted) return;
		if (result.ok) this.permission[key] = result.value;
		else if (client === 'agy') this.permission[key] = {
			client, current: null, skip: null, terminal: 'unknown',
			reason: '無法判斷權限模式，請到終端機查看。',
			blocked: null, modes: AGY_OFFERED_MODES.map((id) => ({ id, label: AGY_MODE_LABEL[id], reason: null }))
		};
	}

	/** Switch the permission mode, at the user's pick; the mode is read again after. */
	async switchPermission(client: PermissionClient, agentId: string, mode: string): Promise<Outcome> {
		const key = permissionKey(client, agentId);
		this.permissionSending[key] = true;
		const outcome = await this.#post('/api/agents/permission', agentId, { client, mode });
		delete this.permissionSending[key];
		if (client !== 'agy') void this.loadPermission(client, agentId);
		return outcome;
	}

	/** Switch the model and effort, or with both null continue the open switch, after the user
	 *  confirmed it. */
	switchModel(agentId: string, choice: ModelChoice, agy = false): Promise<Outcome> {
		return this.#post('/api/agents/model', agentId, choice, undefined, agy);
	}

	closedAgyChoices = $state<Record<string, ModelChoice>>({});

	chooseClosedAgy(id: string, part: 'model' | 'effort', value: string): void {
		this.closedAgyChoices[id] = { ...(this.closedAgyChoices[id] ?? NO_CHOICE), [part]: value || null };
	}

	/** Bring back a closed agent of the 已關閉 section, a controller with its wake's options; its
	 *  row shows how it goes on. */
	async resumeClosed(agent: Pick<ClosedAgent, 'id'> & Partial<Pick<ClosedAgent, 'client' | 'resume'>>, wake: object): Promise<Outcome> {
		const { id } = agent;
		const asked = { prior: agent.resume?.time ?? null };
		this.#asked[id] = asked;
		const choice = agent.client === 'agy' ? this.closedAgyChoices[id] : undefined;
		const outcome = await this.#post('/api/agents/closed/resume', id, { ...wake, ...choice }, AbortSignal.timeout(RESUME_MS));
		if (outcome.ok && this.closedAgyChoices[id] === choice) delete this.closedAgyChoices[id];
		// Once it started, the board's own word for it may still be on its way.
		setTimeout(() => this.#asked[id]?.prior === asked.prior && delete this.#asked[id], outcome.ok ? ASKED_KEPT_MS : 0);
		return outcome;
	}

	/** 接回s this page asked for, with the time of what the row said before. */
	#asked = $state<Record<string, { prior: string | null }>>({});

	/** How the closed agent's 接回 stands: under way from the press on, until the board says more. */
	resumeOf(agent: Pick<ClosedAgent, 'id'> & { resume?: ClosedResume | null }): ClosedResume | null {
		const asked = this.#asked[agent.id];
		if (asked && (agent.resume?.time ?? null) === asked.prior) return { state: 'resuming', time: '' };
		return agent.resume ?? null;
	}

	/** Give up the open switch as a whole, after the user confirmed it. */
	abandonSwitch(agentId: string): Promise<Outcome> {
		return this.#post('/api/agents/model/abandon', agentId, {});
	}
}

export const agentControl = new AgentControl();
