"""Runs on another host over ssh, whatever they start there."""

import contextlib
import hashlib
import math
import os
import re
import shlex
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import uuid

from .common import common_dir, fmt_seconds, git, warn
from .host import KILL_GRACE_SECONDS, end_session
from .output import LinePrefix, Tail

# When the gate would make a `run` wait because this host is braked or full, it may run the
# suite on another host from the config's `hosts` instead: the work tree's tracked and
# unignored new files go to a cache there kept per repo and work tree, the directory is
# prepared as for a clean checkout, the same command runs in its own process group there
# (in a user scope with a memory cap when that host has one) and its output streams back;
# the record is written here as for any run, with the host in `host`. Everything that
# touches the other host goes through RemoteHost, over the `ssh` and `rsync` on PATH.
#
# A job there runs under a watchdog (REMOTE_WATCHDOG) and keeps its output and result in
# files, so a dropped connection does not stop it: the gate reconnects every
# `remote_retry_seconds` and goes on from where the output stopped. The time and silence
# limits are judged there, on the job's own running time and output. With no connection for
# `remote_lost_seconds` the gate gives up (no record: an interruption of the infrastructure,
# not a test result) and queues here again; the watchdog likewise ends the job's group once
# no heartbeat came for that long (the gate sends one every `remote_heartbeat_seconds`).
# A host without a working `systemd-run --user` gets no scope with MemoryMax: the watchdog
# then sums the resident memory of the job's session (`ps`) and ends it past `remote_mem_gb`,
# a failure like an out-of-memory kill. Until the gate sees a job's groups gone there, that
# job keeps its place in the host's `max_runs` and its cache (holder phase UNCONFIRMED).
REMOTE_CACHE = '.cache/suite-gate/remote'  # under the other host's home
REMOTE_TOOLS = ('git', 'rsync', 'setsid', 'tail', 'xargs', 'ps', 'awk')  # every offloaded run needs these
REMOTE_GONE_EXIT = 255  # what ssh exits with when the connection fails
FOLLOW_GRACE_SECONDS = 2.0  # a job's other stream may still finish after one has ended
CONTAINER_STARTED = 'SUITE-GATE-CONTAINER-STARTED'
REMOTE_ACK = b'SUITE-GATE-ACK'  # the answer to a heartbeat, on the following ssh's stderr
REMOVE_CONTAINER = r'''remove_container() {
  K=suite-gate-${1##*/}
  timeout 10 docker kill "$K" >/dev/null 2>&1
  if ! timeout 10 docker rm -f "$K" >/dev/null 2>&1; then
    names=$(timeout 10 docker ps -a --filter "name=^/$K$" --format '{{.Names}}') || return 1
    [ -z "$names" ] || return 1
  fi
  rm -f "$1.container"
}
'''
# The watchdog a job runs under there (sh; args: job path prefix, time limit, silence limit,
# heartbeat limit in whole seconds, memory cap in KiB or 0 when a user scope caps it). It
# starts the job in its own process group and ends that whole group when the job has run
# past its time limit, its output (the .out and .err files) has not grown for the silence
# limit, no heartbeat (the .alive stamp an attached gate refreshes) came for the heartbeat
# limit, or the group uses more memory than the cap; a job that exits by itself has what it
# left in its group ended too. Then it writes <job>.result: `exit <code>`, `limit`,
# `silence`, `lost` (no heartbeat: the gate here is gone or cut off) or `memory`, followed
# by the seconds the job ran. The times are that host's, so a gate cut off from it never
# judges them.
REMOTE_WATCHDOG = REMOVE_CONTAINER + r'''N=$1 LIMIT=$2 SILENCE=$3 LOST=$4 MEM=$5
start=$(date +%s)
echo "$start" > "$N.alive"
container= events=
if [ -f "$N.container" ]; then
  container=1
  docker events --since "$start" --filter type=container --filter event=oom \
    --filter "container=suite-gate-${N##*/}" --format '{{.Action}}' > "$N.oom" 2>/dev/null &
  events=$!
fi
setsid /bin/sh "$N.run" </dev/null >/dev/null 2>&1 &
P=$!
echo "$P" > "$N.pid.tmp"
mv "$N.pid.tmp" "$N.pid"
size=-1 changed=$start last_alive=$start why=
while [ ! -f "$N.exit" ]; do
  t=$(date +%s)
  if out=$(wc -c 2>/dev/null < "$N.out") && err=$(wc -c 2>/dev/null < "$N.err"); then
    s=$((out + err))
    if [ "$s" != "$size" ]; then size=$s changed=$t; fi
  fi
  if a=$(cat "$N.alive" 2>/dev/null); then
    case $a in ''|*[!0-9]*) ;; *) last_alive=$a ;; esac
  fi
  if [ $((t - start)) -ge "$LIMIT" ]; then why=limit
  elif [ $((t - changed)) -ge "$SILENCE" ]; then why=silence
  elif [ $((t - last_alive)) -ge "$LOST" ]; then why=lost
  elif [ -s "$N.oom" ] || { [ "$MEM" -gt 0 ] && [ "$(ps -o rss= -s "$P" 2>/dev/null | awk '{s += $1} END {print s + 0}')" -gt "$MEM" ]; }; then why=memory
  fi
  [ -n "$why" ] && break
  sleep 0.5
done
kill -TERM -"$P" 2>/dev/null
[ -f "$N.unit" ] && systemctl --user stop "$(cat "$N.unit")" >/dev/null 2>&1
i=0; while [ $i -lt 25 ] && kill -0 -"$P" 2>/dev/null; do sleep 0.2; i=$((i+1)); done
kill -KILL -"$P" 2>/dev/null
[ -z "$events" ] || kill "$events" 2>/dev/null
[ -n "$why" ] || [ ! -s "$N.oom" ] || why=memory
ready=
if [ -n "$container" ]; then
  IFS= read -r ready 2>/dev/null < "$N.out"
  remove_container "$N"
fi
[ "$why" = memory ] && [ "$MEM" -gt 0 ] && echo "suite-gate: stopped on this host: its processes used more than $((MEM / 1024)) MiB" 2>/dev/null >> "$N.err"
if [ -n "$why" ]; then r=$why; else r="exit $(cat "$N.exit" 2>/dev/null)"; fi
if [ -n "$container" ] && [ "$ready" != @CONTAINER_STARTED@ ] && [ "$why" != lost ]; then
  r="startup $r"
fi
echo "$r $(( $(date +%s) - start ))" 2>/dev/null > "$N.result.tmp" &&
  mv "$N.result.tmp" "$N.result" 2>/dev/null
sleep 0.2
kill -0 -"$P" 2>/dev/null || mv "$N.pid" "$N.pid.ended" 2>/dev/null
mv "$N.wpid" "$N.wpid.ended" 2>/dev/null || :
'''.replace('@CONTAINER_STARTED@', CONTAINER_STARTED)


def remote_seconds(value):
    return max(1, math.ceil(value))


class RemoteLost(Exception):
    """The run on another host could not be followed to its end (the connection stayed down
    for remote_lost_seconds, or the job there left no result): not a test result."""


def sent_files(root):
    listed = git(['ls-files', '-z', '--cached', '--others', '--exclude-standard'], root)
    if listed.returncode != 0:
        raise RuntimeError(f'git ls-files failed: {listed.stderr.strip()}')
    names = dict.fromkeys(n for n in listed.stdout.split('\0') if n)
    return [n for n in names if os.path.lexists(root / n)]


def remote_cache(root):
    repo = common_dir(root)
    me = os.uname().nodename

    def key(path, name):
        return f"{re.sub(r'[^A-Za-z0-9_.-]', '_', name)[:40] or 'x'}-" \
               f"{hashlib.sha256(f'{me}:{path}'.encode()).hexdigest()[:12]}"
    return f'{REMOTE_CACHE}/{key(repo, repo.parent.name if repo.name == ".git" else repo.name)}' \
           f'/{key(root.resolve(), root.name)}'


class HostConnection:
    """One other host over ssh and rsync: probe it, send the work tree, run watched jobs there
    and follow or end them. What a job runs (a plain command, a container) is the caller's."""

    def __init__(self, entry, cache, config, run_id):
        self.host, self.env, self.cache = entry['host'], entry.get('env') or {}, cache
        self.connect = max(1, int(config['remote_connect_seconds']))
        self.mem_gb = config['remote_mem_gb']
        self.prepare_limit = config['remote_prepare_seconds']  # sending, and preparing
        self.lost = config['remote_lost_seconds']  # no heartbeat / no connection this long
        self.retry = config['remote_retry_seconds']  # between reconnect attempts
        self.heartbeat = min(config['remote_heartbeat_seconds'], self.lost / 3)
        self.run_id = run_id
        self.jobs = 0  # jobs started, for their names
        self.tag = uuid.uuid4().hex[:8]  # in this claim's job names: no older job's files match
        self.live = False  # a job may be running there
        self.followers = []  # the local ssh processes following a job now
        self.guard = None  # the local process that ends the jobs there if this gate dies
        self.environment = self.container_account = None
        self.container_cpus = None
        self.tree_path = None  # where the sent checkout lies there, as its own processes see it

    def ssh_argv(self, command='sh -s'):
        return ['ssh', '-T', '-o', 'BatchMode=yes', '-o', f'ConnectTimeout={self.connect}',
                '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=4', self.host, command]

    def prelude(self):
        exports = ''.join(f'export {k}={shlex.quote(v)}\n' for k, v in sorted(self.env.items()))
        return ('export PATH="$HOME/.local/bin:$HOME/.bun/bin:$PATH"\n' + exports
                + f'C="$HOME"/{shlex.quote(self.cache)}\nJ="$C/job"\n'
                # Only the gate's own Git calls see these; jobs get the environment as is.
                'g() { GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 '
                'GIT_INDEX_FILE="$C/git/suite-gate-index" '
                'git --git-dir="$C/git" --work-tree=. -c core.bare=false "$@"; }\n')

    def script(self, body, timeout=None):
        try:
            done = subprocess.run(self.ssh_argv(), input=self.prelude() + body, text=True,
                                  capture_output=True, timeout=timeout)
        except subprocess.TimeoutExpired:
            return REMOTE_GONE_EXIT, '', f'no answer within {fmt_seconds(timeout)}'
        except OSError as exc:
            return REMOTE_GONE_EXIT, '', str(exc)
        return done.returncode, done.stdout, done.stderr

    def upkeep_script(self):
        """Shell text a probe also runs; what it prints goes to upkeep()."""
        return ':'

    def upkeep(self, output):
        """Housekeeping on that host after a probe reached it."""

    def container_command(self, name, rel, command):
        raise NotImplementedError('this host connection starts no containers')

    def probe(self, checks, tools, paths=()):
        lines = ['P="${SUITE_GATE_PROC_ROOT:-/proc}"',
                 'for n in io cpu; do v=$(sed -n "s/^some .*avg10=\\([0-9.]*\\).*/\\1/p" '
                 '"$P/pressure/$n" 2>/dev/null); echo "pressure $n ${v:-?}"; done']
        for tool in tools:
            lines.append(f'command -v {shlex.quote(tool)} >/dev/null 2>&1 || '
                         f'echo "missing {tool}"')
        # The account first: a uid 0 host is not used, so its project checks never run.
        lines.append('U=$(id -u 2>/dev/null); G=$(id -g 2>/dev/null); echo "uid $U $G"')
        for i, path in enumerate(paths):
            lines.append(f'[ "$U" = 0 ] || [ -e {shlex.quote(path)} ] || echo "missing-path {i}"')
        for i, check in enumerate(checks):
            # Only its stderr is kept (where a missing tool is reported): a check's stdout
            # may show what it compared (a config, a token) and goes nowhere.
            lines.append(f'if [ "$U" = 0 ]; then :; elif o=$( ( {check}\n) </dev/null 2>&1 >/dev/null '
                         f'); then :; else echo "failed {i}"; printf "%s\\n" "$o" '
                         f'| awk NF | tail -n 2 | sed "s/^/output {i} /"; fi')
        lines.extend([self.upkeep_script(), 'echo probe-done'])
        code, out, err = self.script('\n'.join(lines) + '\n', timeout=self.connect + 20)
        if code != 0 or 'probe-done' not in out.split('\n'):
            return 'cannot reach it over ssh' + (f": {err.strip().splitlines()[-1]}"
                                                 if err.strip() else f' (exit {code})')
        self.upkeep(out)
        found = {'pressure': {'io': None, 'cpu': None}, 'missing': [], 'failed': [],
                 'failed_at': [], 'output': {}, 'uid': None, 'gid': None, 'missing_paths': []}
        for line in out.splitlines():
            words = line.split()
            if len(words) == 3 and words[0] == 'pressure' and words[1] in ('io', 'cpu'):
                try:
                    found['pressure'][words[1]] = float(words[2])
                except ValueError:
                    pass
            elif len(words) >= 2 and words[0] == 'uid' and words[1].isdigit():
                found['uid'] = int(words[1])
                if len(words) > 2 and words[2].isdigit():
                    found['gid'] = int(words[2])
            elif len(words) == 2 and words[0] == 'missing':
                found['missing'].append(words[1])
            elif len(words) == 2 and words[0] == 'missing-path' and words[1].isdigit() \
                    and int(words[1]) < len(paths):
                found['missing_paths'].append(paths[int(words[1])])
            elif len(words) == 2 and words[0] == 'failed' and words[1].isdigit() \
                    and int(words[1]) < len(checks):
                found['failed'].append(checks[int(words[1])])
                found['failed_at'].append(int(words[1]))
            elif len(words) >= 3 and words[0] == 'output' and words[1].isdigit():
                found['output'].setdefault(int(words[1]), []).append(line.split(' ', 2)[2].strip()[:200])
        return found

    def sync(self, root, files):
        code, out, err = self.script('mkdir -p "$C/tree" "$J" || exit 1\n'
            '[ -f "$C/git/HEAD" ] || GIT_CONFIG_GLOBAL=/dev/null git init -q --bare "$C/git" '
            '|| exit 1\n'
            'date -u +%Y-%m-%dT%H:%M:%SZ > "$C/used"\n'
            # Who made it, so `clean-remote` removes only this host's caches.
            f'printf "%s\\n" {shlex.quote(os.uname().nodename)} > "$C/owner"\n'
            'cd "$C/tree" && pwd -P\n', timeout=self.connect + 60)
        if code:
            return f'could not create its cache {self.cache}: {err.strip() or f"exit {code}"}'
        self.tree_path = (out.strip().splitlines() or [None])[-1]
        rsh = shlex.join(self.ssh_argv()[:-2])
        with tempfile.NamedTemporaryFile('w', prefix='suite-gate-files-') as listing:
            listing.write(''.join(f'{name}\0' for name in files))
            listing.flush()
            for argv in (['rsync', '-a', '--from0', f'--files-from={listing.name}', '-e', rsh,
                          f'{root}/', f'{self.host}:{self.cache}/tree/'],
                         ['rsync', '-e', rsh, listing.name, f'{self.host}:{self.cache}/files.list']):
                try:
                    done = subprocess.run(argv, capture_output=True, text=True, timeout=self.prepare_limit)
                except subprocess.TimeoutExpired:
                    return f'rsync did not finish within {fmt_seconds(self.prepare_limit)}'
                except OSError as exc:
                    return f'rsync could not start: {exc}'
                if done.returncode:
                    lines = done.stderr.strip().splitlines()
                    return f"rsync exited {done.returncode}" + (f': {lines[-1]}' if lines else '')
        return None

    def tree(self, clean=False, entries=False):
        code, out, err = self.script('cd "$C/tree" || exit 1\nrm -f "$C/git/suite-gate-index"\n'
            # The sent files still there (a run may delete some), ignored or not.
            'xargs -0 -r sh -c \'for f; do if [ -e "$f" ] || [ -L "$f" ]; then '
            'printf "%s\\0" "$f"; fi; done\' sh < "$C/files.list" > "$C/present.list" '
            '|| exit 1\n'
            'if [ -s "$C/present.list" ]; then g add -f --pathspec-from-file="$C/present.list" '
            '--pathspec-file-nul || exit 1; fi\n'
            + ('g ls-files -z --others --exclude-standard | xargs -0 -r rm -f -- || exit 1\n'
               't() { GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 git "$@"; }\n'
               # Nothing an earlier run left in .git (locks, branches, remotes) stays; its
               # objects do, to save writing them again.
               'if [ -d .git ]; then find .git -mindepth 1 -maxdepth 1 ! -name objects '
               '-exec rm -rf {} + || exit 1; fi\n'
               't init -q || exit 1\n'
               'if [ -s "$C/present.list" ]; then t add -f --pathspec-from-file="$C/present.list" '
               '--pathspec-file-nul || exit 1; fi\n'
               't add -A . || exit 1\n'
               # Tests that read the checked-out version need a HEAD: one parentless commit
               # of what was sent, replaced on every send.
               'h=$(t write-tree) && h=$(t -c user.name=suite-gate -c user.email=suite-gate@localhost '
               'commit-tree -m "suite-gate: sent content" "$h") && t update-ref HEAD "$h" || exit 1\n'
               if clean else '')
            + 'g add -A . && g write-tree'
            + (' && g ls-files --stage -z' if entries else '') + '\n', timeout=self.connect + 300)
        tree, _, listed = out.partition('\n')
        if code or not re.fullmatch(r'[0-9a-f]{40,64}', tree):
            return 'could not read the content there: ' + (err.strip().splitlines()[-1]
                                                             if err.strip() else f'exit {code}')
        return (tree, [e for e in listed.split('\0') if e]) if entries else tree

    def job_name(self, job):
        return f'job-{self.tag}-{job}'

    def start(self, rel, command, limit, silence, container=None):
        self.jobs += 1
        name = self.job_name(self.jobs)
        unit = f'suite-gate-remote-{self.run_id[:12]}-{self.jobs}'
        mark = f'SUITE_GATE_{uuid.uuid4().hex}'
        directory = shlex.quote('.' if rel in ('', '.') else rel)
        mem_kb = int(self.mem_gb * 1024 * 1024)
        if container:
            command = self.container_command(name, rel, command)
        scope = ('S=""; M=0\n: > "$N.container" || exit 1\n' if container else
            f'S=""; M={mem_kb}\n'
            'if command -v systemd-run >/dev/null 2>&1 && systemd-run --user --scope --quiet '
            '--collect true >/dev/null 2>&1; then\n'
            f'  S="systemd-run --user --scope --quiet --collect --unit={unit} '
            f'-p MemoryMax={int(self.mem_gb * 1024)}M"; echo {unit} > "$N.unit"; M=0\nfi\n')
        body = (f'cd "$C/tree" && cd {directory} || exit 1\n'
            'for f in "$J"/job-*.cmd; do b=${f%.cmd}\n'
            '  [ -f "$b.pid" ] || [ -f "$b.wpid" ] || [ -f "$b.container" ] || rm -f "$b".*; done\n'
            f'N="$J/{name}"; rm -f "$N".*; mkdir -p "$J"\n'
            f"cat > \"$N.cmd\" <<'{mark}'\n{command}\n{mark}\n"
            + scope +
            ': > "$N.out"; : > "$N.err"\n'
            # The uv wrapper (UV_WRAPPER) in front of the jobs' uv; the gate's own scripts
            # (the probe's tool check) never see it.
            + ('' if container or self.container_account else 'export PATH="$C/bin:$PATH"\n') +
            'cat > "$N.run" <<EOF\n'
            '$S /bin/sh "$N.cmd" > "$N.out" 2> "$N.err" < /dev/null\n'
            'echo \\$? > "$N.exit.tmp" && mv "$N.exit.tmp" "$N.exit"\nEOF\n'
            f"cat > \"$N.watch\" <<'{mark}'\n{REMOTE_WATCHDOG}{mark}\n"
            f'setsid /bin/sh "$N.watch" "$N" {remote_seconds(limit)} {remote_seconds(silence)} '
            f'{remote_seconds(self.lost)} "$M" </dev/null >/dev/null 2>&1 &\n'
            'echo $! > "$N.wpid"\n'
            'i=0; while [ ! -f "$N.pid" ] && [ $i -lt 100 ]; do sleep 0.1; i=$((i+1)); done\n'
            '[ -f "$N.pid" ] && echo started\n')
        self.live = True
        self.start_guard()
        self.tell_guard('starting')
        code, out, err = self.script(body, timeout=self.connect + 60)
        if code == REMOTE_GONE_EXIT:
            return None
        self.tell_guard('started')
        if code or 'started' not in out.split('\n'):
            return err.strip().splitlines()[-1] if err.strip() else f'exit {code}'
        return None

    def attach(self, name, key, offset):
        body = (f'N="$J/{name}"\n[ -f "$N.cmd" ] || exit 3\n'
            # The two SSH followers have separate shell PIDs. Publish complete timestamps.
            'heartbeat() {\n'
            '  stamp="$N.alive.$$.$1.tmp"\n'
            '  date +%s > "$stamp" && mv -f "$stamp" "$N.alive" && '
            f'echo {REMOTE_ACK.decode()} >&2\n'
            '}\n'
            # A background list reads /dev/null unless told otherwise.
            'exec 3<&0\n'
            '( while IFS= read -r _; do heartbeat follow; done ) <&3 >/dev/null &\n'
            'R=$!; exec 3<&-; heartbeat attach\n'
            'if [ -f "$N.result" ] || ! W=$(cat "$N.wpid" 2>/dev/null); then\n'
            f'  tail -c +{offset + 1} "$N.{key}"\nelse\n'
            f'  tail -c +{offset + 1} -s 0.2 -f --pid="$W" "$N.{key}"\nfi\n'
            'kill "$R" 2>/dev/null\nexit 0\n')
        child = subprocess.Popen(self.ssh_argv('sh -c ' + shlex.quote(self.prelude() + body)), bufsize=0,
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, start_new_session=True)
        self.followers.append(child)
        return child

    @staticmethod
    def wait_followers(children):
        ended = None
        while True:
            codes = [child.poll() for child in children.values()]
            if None not in codes:
                return codes
            if ended is None and any(c is not None for c in codes):
                ended = time.monotonic()
            if ended is not None and time.monotonic() - ended >= FOLLOW_GRACE_SECONDS:
                for child in children.values():
                    if child.poll() is None:
                        end_session(child.pid, child)
            live = [child for child in children.values() if child.poll() is None]
            if live:
                try:
                    live[0].wait(timeout=0.1)
                except subprocess.TimeoutExpired:
                    pass

    def start_guard(self):
        """One local process per claim, in its own session, that reads a pipe only this gate
        holds. hang_up() writes `done` and it leaves; the end of the pipe without that means
        this gate was killed, and it ends the jobs of this claim there, trying again while
        the host does not answer. A job whose start was still on its way may appear later,
        so after `starting` it keeps looking for as long as a start can take. It gives up
        when the watchdog there has missed the heartbeats for self.lost seconds, which is
        also the way out when this whole host goes down."""
        if self.guard is not None:
            return
        script = self.prelude() + self.stop_script(f'job-{self.tag}-*')
        late = self.connect + 60
        # The program found now, never another `ssh` a later PATH lookup would come to.
        ssh, *options = self.ssh_argv()
        ssh = os.path.abspath(shutil.which(ssh) or ssh)
        body = ('S=$1 LATE=$2 LOST=$3 seen=; shift 3\n'
                'while IFS= read -r l; do [ "$l" = done ] && exit 0; seen=$l; done\n'
                '[ "$seen" = starting ] || LATE=0\n'
                'from=$(date +%s)\n'
                'while :; do\n'
                '  printf "%s" "$S" | "$@"; code=$?; past=$(( $(date +%s) - from ))\n'
                '  [ "$code" -eq 0 ] && [ "$past" -ge "$LATE" ] && exit 0\n'
                '  { [ "$code" -eq 126 ] || [ "$code" -eq 127 ] || [ "$past" -ge "$LOST" ]; } && exit 1\n'
                '  sleep 2\ndone\n')
        try:
            self.guard = subprocess.Popen(
                ['/bin/sh', '-c', body, 'suite-gate-guard', script, str(late),
                 str(late + remote_seconds(self.lost)), ssh, *options],
                stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                start_new_session=True)
        except OSError as exc:
            warn(f'no guard for the run on {self.host} ({exc}): if this gate is killed, the '
                 f'run there ends {fmt_seconds(self.lost)} later')

    def tell_guard(self, line):
        if self.guard is not None:
            with contextlib.suppress(OSError):
                self.guard.stdin.write(f'{line}\n'.encode())
                self.guard.stdin.flush()

    def hang_up(self):
        for child in self.followers:
            if child.poll() is None:
                end_session(child.pid, child)
        self.followers = []
        if self.guard is not None:
            self.tell_guard('done')
            with contextlib.suppress(OSError):
                self.guard.stdin.close()
            self.guard.wait()
            self.guard = None

    def job_state(self, name):
        code, out, err = self.script(f'N="$J/{name}"\n'
            'if [ -f "$N.result" ]; then echo "result $(cat "$N.result")"\n'
            'elif W=$(cat "$N.wpid" 2>/dev/null) && kill -0 "$W" 2>/dev/null; then echo running\n'
            'else echo gone; fi\n', timeout=self.connect + 20)
        words = out.split('\n', 1)[0].split()
        if code == 0 and words[:1] == ['result'] and len(words) >= 2:
            return ('result', words[1:])
        if code == 0 and words in (['running'], ['gone']):
            return (words[0],)
        return ('unreachable', err.strip().splitlines()[-1] if err.strip() else f'exit {code}')

    def follow(self, job, consume, attached):
        """Stream job_name(job)'s output to consume(key, chunk) until it ends there and return
        its result words (REMOTE_WATCHDOG). When the connection drops the job runs on: this
        reconnects every self.retry seconds and goes on from the byte it got to, so nothing
        is shown twice or run again. RemoteLost when self.lost seconds pass after the last
        answer from the host (REMOTE_ACK for a heartbeat, or a job_state() reply) without
        getting it back, or the job ended there without a result. attached(child) gets each
        local ssh process streaming its stdout as it starts."""
        name, offsets = self.job_name(job), {'out': 0, 'err': 0}
        contact = {'at': time.monotonic()}  # the last answer from the host
        # A stream with no answer to this many heartbeats is taken for a stalled link.
        stall = min(self.lost, 4 * self.heartbeat + self.connect)
        lost, idle = False, 0

        def gone_too_long(why):
            if time.monotonic() - contact['at'] >= self.lost:
                raise RemoteLost(f'no answer from {self.host} for {fmt_seconds(self.lost)} '
                                 f'({why})')
        while True:
            if lost:
                gone_too_long('the connection is down')
                seen = self.job_state(name)
                gone_too_long(seen[1] if seen[0] == 'unreachable' else 'it answered again too late')
                if seen[0] == 'unreachable':
                    time.sleep(max(0.0, min(self.retry, self.lost - (time.monotonic() - contact['at']))))
                    continue
                contact['at'] = time.monotonic()
                warn(f'reconnected to {self.host}; the output goes on from where it stopped')
                lost = False
            children = {key: self.attach(name, key, offsets[key]) for key in offsets}
            attached(children['out'])
            before = dict(offsets)
            done = threading.Event()

            def read(key, stream):
                fd = stream.fileno()
                while True:
                    chunk = os.read(fd, 65536)
                    if not chunk:
                        return
                    offsets[key] += len(chunk)
                    consume(key, chunk)

            acked = dict.fromkeys(children, time.monotonic())

            def acks(key, stream):
                fd, rest = stream.fileno(), b''
                while True:
                    chunk = os.read(fd, 4096)
                    if not chunk:
                        return
                    rest += chunk
                    if REMOTE_ACK in rest:
                        contact['at'] = acked[key] = time.monotonic()
                    rest = rest[-len(REMOTE_ACK):]

            def beat():
                while not done.wait(self.heartbeat):
                    for key, child in children.items():
                        if child.poll() is not None:
                            continue
                        if time.monotonic() - acked[key] >= stall:  # a stalled connection
                            end_session(child.pid, child)
                            continue
                        try:
                            child.stdin.write(b'\n')
                        except (OSError, ValueError):
                            pass
            readers = [threading.Thread(target=read, args=(key, child.stdout), daemon=True)
                       for key, child in children.items()]
            readers += [threading.Thread(target=acks, args=(key, child.stderr), daemon=True)
                        for key, child in children.items()]
            for thread in [*readers, threading.Thread(target=beat, daemon=True)]:
                thread.start()
            codes = self.wait_followers(children)
            code = next((c for c in codes if c), 0)
            done.set()
            for thread in readers:
                thread.join(timeout=10)
            for child in children.values():
                for stream in (child.stdin, child.stdout, child.stderr):
                    try:
                        stream.close()
                    except OSError:
                        pass
            self.followers = []
            seen = self.job_state(name)
            if seen[0] != 'unreachable':
                gone_too_long('it answered again too late')  # a stalled link hung up
                contact['at'] = time.monotonic()
            if seen[0] == 'result' and code == 0:
                return seen[1]
            if seen[0] == 'gone':
                raise RemoteLost(f'the job on {self.host} ended without leaving its result')
            if seen[0] == 'unreachable':
                lost = True
                warn(f'lost the connection to {self.host} ({seen[1]}); the run goes on there; '
                     f'reconnecting until {fmt_seconds(self.lost)} after its last answer')
                continue
            idle = 0 if offsets != before else idle + 1
            if idle >= 5:
                raise RemoteLost(f'cannot follow the output of the job on {self.host} '
                                 f'(ssh exited {code})')
            time.sleep(min(self.retry, 1.0))

    @staticmethod
    def stop_script(jobs='job-*'):
        """The shell text that ends the jobs whose names match the glob `jobs` there; it
        exits 0 once their groups are seen gone."""
        files = f'"$J"/{jobs}.wpid "$J"/{jobs}.pid'
        return (f'for f in {files}; do [ -f "$f" ] && kill -TERM "-$(cat "$f")" 2>/dev/null; done\n'
            f'for u in "$J"/{jobs}.unit; do [ -f "$u" ] && [ -f "${{u%.unit}}.pid" ] && '
            'systemctl --user stop "$(cat "$u")" >/dev/null 2>&1; done\n'
            f'i=0; while [ $i -lt {int(KILL_GRACE_SECONDS * 5)} ]; do alive=\n'
            f'  for f in {files}; do [ -f "$f" ] && kill -0 "-$(cat "$f")" 2>/dev/null '
            '&& alive=1; done\n  [ -z "$alive" ] && break; sleep 0.2; i=$((i+1)); done\n'
            f'for f in {files}; do [ -f "$f" ] && kill -KILL "-$(cat "$f")" 2>/dev/null; done\n'
            'sleep 0.2\n'
            f'for f in {files}; do [ -f "$f" ] || continue\n'
            '  kill -0 "-$(cat "$f")" 2>/dev/null && exit 3; mv "$f" "$f.ended"\n'
            'done\n' + REMOVE_CONTAINER
            + f'for marker in "$J"/{jobs}.container; do [ -f "$marker" ] || continue; '
              'remove_container "${marker%.container}" '
              '|| exit 3; done\nexit 0\n')

    def stop(self):
        if not self.live:
            return None
        code, _, err = self.script(self.stop_script(),
                                   timeout=self.connect + KILL_GRACE_SECONDS + 45)
        if code:
            return err.strip() or f'exit {code}'
        self.live = False
        return None


def follow_step(remote, prefix):
    """Follow the job started last, its output on stderr: (its result words, output tails)."""
    relay = LinePrefix(sys.stderr.buffer, prefix.encode())
    tails = {'out': Tail(), 'err': Tail()}

    def consume(key, chunk):
        relay.add(key, chunk)
        tails[key].add(chunk)
    try:
        return remote.follow(remote.jobs, consume, lambda child: None), tails
    finally:
        relay.finish()
