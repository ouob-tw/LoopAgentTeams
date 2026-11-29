// Which conversation a task proposal's proposer is, among those the board can open: a roster
// controller, a Herdr agent or a closed one, by the client session the proposal was verified with.
// Only where hcom listed no session is it matched by HCOM name, which may be another conversation.
import type { ClosedAgent } from './closed-agents.ts';
import type { Place } from './navigation.ts';
import type { Proposer } from './task-proposals.ts';
import type { Agent, Controller } from './types.ts';

export interface ProposerPlace {
	place: Place;
	/** The conversation, by the ID its feed is read with. */
	id: string;
	unsure: boolean;
}

export function proposerPlace(
	proposer: Pick<Proposer, 'name' | 'sessionId'>,
	lists: { controllers: Pick<Controller, 'id' | 'hcomName'>[]; agents: Pick<Agent, 'id' | 'hcomName'>[]; closed: Pick<ClosedAgent, 'id' | 'hcomName'>[] }
): ProposerPlace | null {
	const { name, sessionId } = proposer;
	const same = (each: { id: string | null; hcomName: string | null }) => (sessionId === null ? each.hcomName === name : each.id === sessionId);
	const unsure = sessionId === null;
	const controller = lists.controllers.find(same);
	if (controller) return { place: { kind: 'controller', id: controller.id }, id: controller.id, unsure };
	const agent = lists.agents.find((each) => each.id !== null && same(each)) ?? lists.closed.find(same);
	return agent?.id ? { place: { kind: 'agent', id: agent.id }, id: agent.id, unsure } : null;
}
