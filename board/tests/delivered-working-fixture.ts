// A delivered controller (LAT over, still bound) and an agent it launched, in fake Herdr and hcom
// lists, for the tests of its status (#1017).
import { appendFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { HelperController } from '../src/lib/board/types.ts';
import { agySaid } from './agy-fixture.ts';
import type { Fixture } from './harness.ts';

export type Client = 'claude' | 'codex' | 'agy';
type State = 'active' | 'listening';

/** Write hcom's record that `lead` launched `worker`, so long ago. */
export function recordLaunch(board: Fixture, agoMs: number): void {
	const launched = { id: 1, ts: new Date(Date.now() - agoMs).toISOString(), instance: 'lead', type: 'life', data: { action: 'batch_launched', by: 'lead', instances: ['worker'], tag: 'lead-r1', tool: 'claude' } };
	writeFileSync(join(board.dir, 'hcom-events.jsonl'), JSON.stringify(launched) + '\n');
}

/** Bind the controller `lead`, delivered, and (unless `launched` is false) record that it launched `worker`. */
export function delivered(board: Fixture, client: Client, launched = true): HelperController {
	const lead = board.bound('proj', 'lead', { client, session_id: client === 'agy' ? '5b0f6c1e-3a52-4f0e-9d1b-7d2c4e8a6f30' : `s-lead-${client}`, session_status: 'inactive', herdr_pane: 'wA:p-lead' });
	board.list([lead]);
	if (client === 'agy') agySaid(board.dir, lead.session_id);
	board.report(lead.session_id, { tag: 'DONE', summary: '交付完成', hcom_name: 'lead', client, workspace: lead.workspace });
	if (launched) recordLaunch(board, 60_000);
	else rmSync(join(board.dir, 'hcom-events.jsonl'), { force: true });
	return lead;
}

/** Write hcom's record of a whole turn of `lead` just now, which no list ever shows: as each client's
 *  hooks do (hcom 0.7.31), so agy has none of its start. */
export function recordTurn(board: Fixture, lead: HelperController, started = false): void {
	const steps = [...(started ? [['listening', 'start']] : []), ...(lead.client === 'agy' ? [] : [['active', 'prompt']]), ['listening', '']];
	for (const [status, context] of steps) {
		appendFileSync(join(board.dir, 'hcom-events.jsonl'), JSON.stringify({ id: 2, ts: new Date().toISOString(), instance: 'lead', type: 'status', data: { status, context, session: lead.session_id } }) + '\n');
	}
}

/** What hcom and Herdr list now; a null `lead` has its client closed. */
export function lists(board: Fixture, lead: HelperController, states: { lead: State | null; worker: State | null; workerAgo?: number }, plan: object = {}): void {
	const agents = [
		{ session: lead.session_id, name: 'lead', client: lead.client, pane: 'wA:p-lead', state: states.lead, startedAgo: 600 },
		{ session: 's-worker', name: 'lead-r1-worker', client: 'claude', pane: 'wA:p-worker', state: states.worker, startedAgo: states.workerAgo ?? 60 }
	].filter((agent) => agent.state !== null);
	board.setHcom({
		...(lead.client === 'agy' && { agyClient: {} }),
		...plan,
		agents: agents.map(({ session, name, pane, state, startedAgo }) => ({ name, session_id: session, status: state, process_bound: true, created_at: Date.now() / 1000 - startedAgo, launch_context: { pane_id: pane } }))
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
