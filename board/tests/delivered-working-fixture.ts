// A delivered controller (LAT over, still bound) and an agent it launched, in fake Herdr and hcom
// lists, for the tests of its status (#1017).
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { HelperController } from '../src/lib/board/types.ts';
import type { Fixture } from './harness.ts';

export type Client = 'claude' | 'codex' | 'agy';
type State = 'active' | 'listening';

/** Bind the controller `lead`, delivered, and record that it launched `worker`. */
export function delivered(board: Fixture, client: Client): HelperController {
	const lead = board.bound('proj', 'lead', { client, session_id: `s-lead-${client}`, session_status: 'inactive', herdr_pane: 'wA:p-lead' });
	board.list([lead]);
	board.report(lead.session_id, { tag: 'DONE', summary: '交付完成', hcom_name: 'lead', client, workspace: lead.workspace });
	const launched = { id: 1, ts: new Date(Date.now() - 60_000).toISOString(), instance: 'lead', type: 'life', data: { action: 'batch_launched', by: 'lead', instances: ['worker'], tag: 'lead-r1', tool: 'claude' } };
	writeFileSync(join(board.dir, 'hcom-events.jsonl'), JSON.stringify(launched) + '\n');
	return lead;
}

/** What hcom and Herdr list now; a null `lead` has its client closed. */
export function lists(board: Fixture, lead: HelperController, states: { lead: State | null; worker: State }, plan: object = {}): void {
	const agents = [
		{ session: lead.session_id, name: 'lead', client: lead.client, pane: 'wA:p-lead', state: states.lead, startedAgo: 600 },
		{ session: 's-worker', name: 'lead-r1-worker', client: 'claude', pane: 'wA:p-worker', state: states.worker, startedAgo: 60 }
	].filter((agent) => agent.state !== null);
	board.setHcom({
		...plan,
		agents: agents.map(({ session, name, pane, state, startedAgo }) => ({ name, session_id: session, status: state, created_at: Date.now() / 1000 - startedAgo, launch_context: { pane_id: pane } }))
	});
	writeFileSync(
		join(board.dir, 'herdr.json'),
		JSON.stringify({
			workspaces: [{ workspace_id: 'wA', number: 1, label: 'proj' }],
			tabs: agents.map(({ name, pane }) => ({ tab_id: `t-${pane}`, workspace_id: 'wA', label: name })),
			panes: agents.map(({ pane }) => ({ pane_id: pane, tab_id: `t-${pane}`, workspace_id: 'wA', cwd: lead.workspace })),
			agents: agents.map(({ session, client, pane, state }) => ({
				agent: client, agent_status: state === 'active' ? 'working' : 'idle', cwd: lead.workspace, pane_id: pane, tab_id: `t-${pane}`, workspace_id: 'wA',
				// Herdr reports no session for agy.
				...(client === 'agy' ? {} : { agent_session: { kind: 'id', value: session } })
			}))
		})
	);
}
