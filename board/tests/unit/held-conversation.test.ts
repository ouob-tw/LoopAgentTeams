// Two looks at a conversation's client are one client only by PID and start time (#1008): a PID alone
// may have been given to another process between them.
import { expect, spyOn, test } from 'bun:test';
import * as fs from 'node:fs';
import type { BoardConfig } from '../../src/lib/server/config.ts';
import { isAppServer, isEphemeral, pausedClientRun, sameClient, type HeldClient } from '../../src/lib/server/held-conversation.ts';
import * as herdr from '../../src/lib/server/herdr.ts';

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

const HOLDER = 1_000_000_001;
const CHILD = 1_000_000_002;
const TICKS = 412;
const SESSION = 's-holder';
const CODEX_SESSION = '7b6b5304-a8ba-465c-96eb-43b822a8f991';
const SESSIONS = '/fixture/claude/sessions';
const probe = (pid: number, file: string) => `/proc/${pid}/${file}`;
const task = (pid: number, thread = pid) => probe(pid, `task/${thread}/children`);
const processError = (code: string) => Object.assign(new Error(code), { code });

for (const [scenario, reads, directories, shouldFind, extraForeground, targetClient = 'claude'] of [
	['a descendant vanishes after enumeration', { [probe(CHILD, 'cmdline')]: 'ENOENT' }, {}, true, false],
	['a possible client vanishes before its start time is read', { [probe(CHILD, 'cmdline')]: 'client', [probe(CHILD, 'stat')]: 'ENOENT' }, {}, true, false],
	['another foreground process vanishes before enumeration', {}, { [probe(CHILD, 'task')]: 'ENOENT' }, true, true],
	['a thread vanishes while enumerating the holder’s children', { [task(HOLDER, HOLDER + 10)]: 'ESRCH' }, {}, true, false],
	['an unrelated descendant cannot be traversed', {}, { [probe(CHILD, 'task')]: 'EACCES' }, true, false],
	['another user’s descendant has an unreadable command line', { [probe(CHILD, 'cmdline')]: 'EACCES', [probe(CHILD, 'status')]: 'other' }, {}, true, false],
	['an unknown same-user descendant has an unreadable command line', { [probe(CHILD, 'cmdline')]: 'EACCES' }, {}, false, false],
	['a second candidate Claude cannot be traversed', { [probe(CHILD, 'cmdline')]: 'client' }, { [probe(CHILD, 'task')]: 'EACCES' }, false, false],
	['a second candidate Claude has unreadable native session evidence', { [probe(CHILD, 'cmdline')]: 'client', [`${SESSIONS}/${CHILD}.json`]: 'EACCES' }, {}, false, false],
	['there are two verified holders of the same conversation', { [probe(CHILD, 'cmdline')]: 'client', [`${SESSIONS}/${CHILD}.json`]: 'holder' }, {}, false, false],
	['a Node Codex launcher and its native holder', { [probe(HOLDER, 'cmdline')]: 'launcher', [probe(CHILD, 'cmdline')]: 'codex' },
		{ [probe(HOLDER, 'fd')]: [], [probe(CHILD, 'fd')]: ['11'] }, true, false, 'codex']
] as const) {
	test(`pause process capture: ${scenario}`, async () => {
		const uid = process.getuid!();
		const procFiles: Record<string, string> = {
			[task(HOLDER)]: extraForeground ? '' : String(CHILD),
			[task(HOLDER, HOLDER + 10)]: '',
			[task(CHILD)]: '',
			[probe(HOLDER, 'cmdline')]: 'client',
			[probe(CHILD, 'cmdline')]: '/bin/true\0',
			[probe(HOLDER, 'stat')]: `${HOLDER} (claude) S ${'0 '.repeat(18)}${TICKS}`,
			[probe(CHILD, 'stat')]: `${CHILD} (task) S ${'0 '.repeat(18)}${TICKS}`,
			[probe(CHILD, 'status')]: 'own',
			[`${SESSIONS}/${HOLDER}.json`]: 'holder',
			...reads
		};
		const procDirectories: Record<string, string | readonly string[]> = {
			[probe(HOLDER, 'task')]: [String(HOLDER), String(HOLDER + 10)],
			[probe(CHILD, 'task')]: [String(CHILD)],
			...directories
		};
		const { readFileSync, readdirSync, readlinkSync } = fs;
		const read = spyOn(fs, 'readFileSync').mockImplementation(((...args: Parameters<typeof readFileSync>) => {
			const value = procFiles[String(args[0])];
			switch (value) {
				case 'client': return '/bin/claude\0';
				case 'launcher': return ['/bin/node', '/bin/codex', 'resume', CODEX_SESSION, ''].join('\0');
				case 'codex': return ['/bin/codex', 'resume', CODEX_SESSION, ''].join('\0');
				case 'own': return `Uid:\t${uid}\t${uid}\n`;
				case 'other': return `Uid:\t${uid + 1}\t${uid + 1}\n`;
				case 'holder': return JSON.stringify({ sessionId: SESSION, procStart: String(TICKS) });
				case 'ENOENT': case 'ESRCH': case 'EACCES': throw processError(value);
				default: return value ?? readFileSync(...args);
			}
		}) as typeof fs.readFileSync);
		const directory = spyOn(fs, 'readdirSync').mockImplementation(((path: fs.PathLike) => {
			const value = procDirectories[String(path)];
			if (typeof value === 'string') throw processError(value);
			return value ? [...value] : readdirSync(path);
		}) as typeof fs.readdirSync);
		const link = spyOn(fs, 'readlinkSync').mockImplementation(((...args: Parameters<typeof readlinkSync>) =>
			String(args[0]) === probe(CHILD, 'fd/11') ? `/fixture/rollout-2026-12-26T08-00-00-${CODEX_SESSION}.jsonl` : readlinkSync(...args)
		) as typeof fs.readlinkSync);
		const pane = spyOn(herdr, 'paneProcess').mockResolvedValue({
			shellPid: null, groupId: HOLDER,
			foreground: [
				{ pid: HOLDER, argv: ['claude'] },
				...(extraForeground ? [{ pid: CHILD, argv: ['true'] }] : [])
			]
		});
		try {
			const codex = targetClient === 'codex';
			expect(await pausedClientRun({ claudeSessionsDir: SESSIONS } as BoardConfig, { id: codex ? CODEX_SESSION : SESSION, client: targetClient }, 'wA:p1'))
				.toEqual(shouldFind ? { pid: codex ? CHILD : HOLDER, ticks: TICKS } : undefined);
		} finally {
			pane.mockRestore();
			link.mockRestore();
			directory.mockRestore();
			read.mockRestore();
		}
	});
}
