// Two looks at a conversation's client are one client only by PID and start time (#1008): a PID alone
// may have been given to another process between them.
import { expect, test } from 'bun:test';
import { isAppServer, isEphemeral, sameClient, type HeldClient } from '../../src/lib/server/held-conversation.ts';

const seen: HeldClient = { pane: 'wA:p1', shellPid: 10, processes: [{ pid: 20, ticks: 500 }, { pid: 21, ticks: 501 }], linked: [], unknown: [] };

test('the same runs in the same pane are one client, in any order', () => {
	expect(sameClient(seen, { ...seen, processes: [...seen.processes].reverse(), linked: ['vabo wA:p1'] })).toBe(true);
});
for (const [what, now] of [
	['a PID given to a process started later', { ...seen, processes: [{ pid: 20, ticks: 900 }, { pid: 21, ticks: 501 }] }],
	['another process', { ...seen, processes: [{ pid: 30, ticks: 500 }, { pid: 21, ticks: 501 }] }],
	['one process more', { ...seen, processes: [...seen.processes, { pid: 22, ticks: 502 }] }],
	['another shell', { ...seen, shellPid: 11 }],
	['another pane', { ...seen, pane: 'wA:p2' }]
] as const) {
	test(`${what} is not the client seen before`, () => expect(sameClient(seen, now as HeldClient)).toBe(false));
}

for (const [argv, is] of [
	[['node', '/x/bin/codex', 'app-server', 'proxy'], true],
	[['/x/bin/codex', '-c', 'features.code_mode_host=true', 'app-server', '--listen', 'unix://'], true],
	[['/x/bin/codex', '--config=a=b', 'app-server'], true],
	[['/x/bin/codex', 'explain', 'app-server'], false],
	[['/x/bin/codex', 'resume', 'app-server'], false],
	[['/x/bin/codex', '-c', 'app-server'], false],
	[['/x/bin/codex', '--model', 'app-server'], false],
	[['/x/bin/codex'], false]
] as const) {
	test(`${argv.join(' ')}: ${is ? '' : 'not '}Codex's background service`, () => expect(isAppServer([...argv])).toBe(is));
}

for (const [argv, is] of [
	[['node', '/x/bin/codex', 'exec', '--ephemeral', '--skip-git-repo-check', '-'], true],
	[['/x/bin/codex', '-c', 'a=b', 'exec', '--model', 'm', '--ephemeral', 'do it'], true],
	[['/x/bin/codex', 'exec', 'do it'], false],
	[['/x/bin/codex', 'exec', '--', '--ephemeral'], false],
	[['/x/bin/codex', 'exec', '--ephemeral', 'resume', '--last'], false],
	[['/x/bin/codex', 'exec', 'fork', 'x', '--ephemeral'], false],
	[['/x/bin/codex', 'explain', 'exec', '--ephemeral'], false],
	[['/x/bin/codex', '--ephemeral'], false],
	[['/x/bin/codex'], false]
] as const) {
	test(`${argv.join(' ')}: ${is ? '' : 'may have a '}saved conversation${is ? ' not possible' : ''}`, () => expect(isEphemeral([...argv])).toBe(is));
}
