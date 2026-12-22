// How a process a test starts ends with the test process, even one that is killed and so runs no
// cleanup (#583 for Chrome, #1019 for the board server and the endless stand-ins).
import { existsSync, readFileSync } from 'node:fs';

/** When the process `pid` started, in clock ticks since boot (field 22 of /proc/<pid>/stat), or
 *  undefined once it is gone: a PID with the start time it was recorded with is still that process. */
export function startTime(pid: number): string | undefined {
	try {
		const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
		return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
	} catch {
		return undefined;
	}
}

/** Linux's way to have the kernel signal a process when the one that started it ends (util-linux). */
const SETPRIV = ['/usr/bin/setpriv', '/bin/setpriv'].find((path) => existsSync(path));

/**
 * The command that runs `command` so that the kernel sends it `signal` the moment this process ends,
 * however it ends. It keeps its PID, arguments and output: each step replaces the one before. The
 * shell in between checks that this process is still its parent, as one that ended before the signal
 * was set would send none. `TERM` is for a command that passes it on to a process of its own.
 * Start it directly (not through another process), from the main thread, which lives as long as the
 * process: the signal follows the thread that started it.
 */
export function withOwner(command: string[], signal: 'KILL' | 'TERM' = 'KILL'): [string, string[]] {
	if (!SETPRIV) throw new Error('setpriv is missing: install util-linux, or a killed test run leaves the processes it started running');
	return [SETPRIV, ['--pdeathsig', signal, '/bin/sh', '-c', '[ "$PPID" = "$0" ] || exit 1; exec "$@"', String(process.pid), ...command]];
}
