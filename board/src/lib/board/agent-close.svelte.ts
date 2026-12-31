// Closing an agent from the board: why it cannot be closed now, and the close itself with its
// notice. The agent page's 關閉 Agent (after its confirmation) and the agent list's card menu (at
// once) both close through here, so a close under way from either is not started again.
import { AGENT_HCOM_UNKNOWN_REASON } from './agent-actions.ts';
import { agentControl } from './agent-control.svelte.ts';
import { AGENT_SWITCH_UNFINISHED_TEXT, restartActivityText } from './models.ts';
import { testDevice } from './test-device.svelte.ts';
import { TEST_DEVICE_NOT_OWNED } from './test-device.ts';
import { toasts } from './toasts.svelte.ts';
import type { Agent, KnownAgent } from './types.ts';

export const AGENT_NOT_IN_HERDR_CLOSE_REASON = '這個 Agent 已不在 Herdr 的清單上，不能關閉。';
export const AGENT_NO_SESSION_CLOSE_REASON = 'Herdr 還沒回報這個分頁的 session，暫時不能關閉。';

export function isPausedAgyFallback(agent: Agent): boolean {
	return !agent.inHerdr && agent.pausedUnconfirmed === true && agent.hcom === 'paused' && agent.client === 'agy';
}

class AgentClosing {
	/** Agents whose close is under way, by session ID. */
	#closing = $state<Record<string, boolean>>({});

	/** Whether a close of this agent is under way. */
	closing(id: string | null): boolean {
		return id !== null && this.#closing[id] === true;
	}

	/** Why it cannot be closed now, or null when it can. A test device's lock comes first: it is
	 *  the reason any other action on the agent is off too. Whether hcom reaches it decides which
	 *  command closes it. For agy the server can also verify the process holding the conversation. */
	blocked(agent: Agent): string | null {
		if (testDevice.locks(agent.id)) return TEST_DEVICE_NOT_OWNED;
		if (!agent.inHerdr && !isPausedAgyFallback(agent)) return AGENT_NOT_IN_HERDR_CLOSE_REASON;
		if (agent.restartActivity) return restartActivityText(agent.restartActivity);
		if (agent.switch) return AGENT_SWITCH_UNFINISHED_TEXT;
		if (!agent.id) return AGENT_NO_SESSION_CLOSE_REASON;
		if (agent.hcom === 'unknown' && agent.client !== 'agy') return AGENT_HCOM_UNKNOWN_REASON;
		return null;
	}

	/** Close it; once closed it leaves the list, so the notice is what shows the result. */
	async close(agent: KnownAgent): Promise<void> {
		const { id, name } = agent;
		await this.during(id, async () => {
			const result = await agentControl.close(id);
			toasts.show(result.ok ? 'ok' : 'failed', result.ok ? `已關閉 ${name}。${result.reason ?? ''}` : (result.reason ?? '關閉失敗'));
		});
	}

	/** Run a close of `id`, marking it as under way meanwhile; one already under way is not repeated. */
	async during(id: string, close: () => Promise<void>): Promise<void> {
		if (this.#closing[id]) return;
		this.#closing[id] = true;
		try {
			await close();
		} finally {
			delete this.#closing[id];
		}
	}
}

export const agentClosing = new AgentClosing();
