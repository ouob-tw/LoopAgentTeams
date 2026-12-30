"""One gated run on this host: queueing, limits, measuring, the automatic rerun and its record."""

import contextlib
import functools
import json
import math
import os
import shlex
import shutil
import signal
import socket
import subprocess
import tempfile
import threading
import time
import uuid
from datetime import datetime, timezone
from pathlib import Path

from .common import (
    Interrupted, SIGNALS, TIMEOUT_EXIT, agent_name, agent_session, dir_key, fmt_seconds, git,
    ignored_files, is_number, now_iso, project_root, rel_cwd, repo_root, utc_text, warn, warn_once)
from .config import (
    PREPARE_STEPS, REGISTRY_NAME, affected_text, dir_relative, include_patterns, is_mapped,
    is_registered_suite, load_config, load_registry, read_map, remote_needs, silence_limit)
from .fingerprint import fingerprint
from .host import (
    KILL_GRACE_SECONDS, Sampler, _child_setup, _raise_interrupted, admission, cgroup_dir,
    cgroup_pids, cgroup_root, cgroup_v2, cgroup_value, command_line, end_group, end_session,
    host_view, proc_stat, process_cgroup, reservation_of, session_pids, unused_reservation)
from .offload import Offload
from .output import Tail, drop_spool, keep_failure_output, output_pumps, spool_open
from .parser import (
    ENV_ERROR, ENV_EXIT, ENV_SIGN_LINES, EnvScan, TestScan, env_error, env_error_text,
    missing_programs, pytest_durations_0, rerun_plan, template_runs, test_runs)
from .remote_common import RemoteLost
from .remote_container import ContainerEnvironmentFault
from .remote_legacy import RemoteEnvGap
from .shell import normalize_command
from .storage import (
    _last_durations, append_record, read_records, read_state, records_version, reusable_record,
    state_dir, with_state)
from .tracker import check_cleanup, count_flaky_in_project

TESTS_SLICE = 'lat-tests.slice'  # the user slice that caps every suite's CPU; SUITE_GATE_SLICE overrides
# Total time a test command may run: the registry's `time_limit_minutes`, else the suite's
# recorded baseline x TIME_LIMIT_FACTOR (at least TIME_LIMIT_FLOOR), else TIME_LIMIT_DEFAULT.
TIME_LIMIT_KEY = 'time_limit_minutes'
TIME_LIMIT_FACTOR = 4
TIME_LIMIT_FLOOR = 1800.0
TIME_LIMIT_DEFAULT = 7200.0
# A running suite is a claim in hcom that expires by itself: sent again every third of this, so
# it outlives a killed gate by at most this long. SUITE_GATE_CLAIM_SECONDS overrides it.
CLAIM_SECONDS = 900.0
HCOM_CLAIM_SECONDS = 2  # what one report of a claim to hcom may take
FALLBACK_NOTE = ('running the suite in a new session instead; its usage is not measured and '
                 'processes it starts in another session are not counted')
PROFILE_UNMEASURED = {'cpu_peak_cores': None, 'cpu_avg_cores': None, 'cpu_seconds': None,
                      'mem_peak_bytes': None, 'sample_seconds': None, 'fallback': True,
                      'leftover_processes': None}
LAUNCHER = 'read -r go <&3 || exit 125; exec 3<&-; exec "$@"'
# In a scope: report readiness on fd 5, wait for go on fd 3, then leave a keeper reading fd 4
# in the group (its pid goes to fd 5), so the group outlives the suite until the gate has
# read the final counters and closes fd 4. `exec` drops the keeper's copies of the output
# pipes for good (a redirected builtin would keep saved copies open).
SCOPE_LAUNCHER = ('echo ready >&5; read -r go <&3 || exit 125; exec 3<&-; '
                  '(exec </dev/null >/dev/null 2>&1 5>&-; read -r _ <&4) & echo $! >&5; '
                  'exec 4<&- 5>&-; exec "$@"')


def reaper_log():
    state = os.environ.get('XDG_STATE_HOME', '')
    base = Path(state) if state.startswith('/') else Path.home() / '.local/state'
    return base / 'lat/reaper/closed.jsonl'


# Results `close-agent.py reap` logs for a process it really ended; the other results (gone before the
# signal, a signalling error, still running after SIGKILL) are not kills.
REAPED_RESULTS = ('exited after SIGTERM', 'killed')
# It writes its records only after it has waited out the whole signalled batch, up to
# its grace period (10 s) and the kill wait, so a failed run looks for them this long.
REAP_WAIT_SECONDS = 12.0


def ended_by_signal(code):
    """Whether a signal, not the command itself, ended it: only then can the reaper have done it."""
    return code < 0 or code >= 128


def reaped_records(code, cwd, since, until, *, interrupted=False):
    """What the reaper ended under cwd during a run that exited with code. A command that ended
    by itself (a pass, or a plain test failure such as exit 1) never reads or waits for its log.
    An interrupted gate reads it once: the reaper may have sent that signal, and it logs nothing
    before the gate is gone."""
    if interrupted:
        return reaped_during(cwd, since, until)
    return reaped_after_failure(cwd, since, until) if ended_by_signal(code) else []


def reaped_after_failure(cwd, since, until):
    try:
        wait = float(os.environ.get('SUITE_GATE_REAP_WAIT', REAP_WAIT_SECONDS))
    except ValueError:
        wait = REAP_WAIT_SECONDS
    deadline = time.monotonic() + wait
    while True:
        found = reaped_during(cwd, since, until)
        if found or time.monotonic() >= deadline:
            return found
        time.sleep(0.25)


def reaped_during(cwd, since, until):
    try:
        lines = reaper_log().read_text(errors='replace').splitlines()
    except OSError:
        return []
    root, found = str(cwd), []
    for line in lines:
        try:
            entry = json.loads(line)
            moment = datetime.fromisoformat(entry['time'])
        except (ValueError, KeyError, TypeError):
            continue
        where = entry.get('cwd')
        if 'pid' not in entry or not isinstance(where, str) or moment.tzinfo is None:
            continue
        if entry.get('result') not in REAPED_RESULTS:
            continue
        if since <= moment <= until and (where == root or where.startswith(root + '/')):
            found.append({key: entry.get(key) for key in
                          ('time', 'pid', 'command', 'agent', 'why', 'signal', 'result')})
    return found


@functools.lru_cache(maxsize=None)
def sh_has_pipefail():
    return subprocess.run(['/bin/sh', '-c', 'set -o pipefail'], capture_output=True).returncode == 0


def shell_argv(command):
    if '|' not in command:
        return ['/bin/sh', '-c', command]
    if sh_has_pipefail():
        return ['/bin/sh', '-o', 'pipefail', '-c', command]
    bash = shutil.which('bash')
    if bash:
        return [bash, '-o', 'posix', '-o', 'pipefail', '-c', command]
    raise OSError('the command has a pipe, and neither /bin/sh nor bash supports pipefail, '
                  'so a failing earlier stage could not be told from a pass')


def hcom_command():
    """The hcom to report claims to, None for none: a gate whose state is in a temporary folder
    (tests, trials) never reaches the real one, only what SUITE_GATE_HCOM names."""
    given = os.environ.get('SUITE_GATE_HCOM')
    if given:
        try:
            return shlex.split(given)
        except ValueError as exc:
            warn_once(f'SUITE_GATE_HCOM cannot be read ({exc}): running suites are not shown in hcom')
            return None
    here = state_dir().resolve()
    if any(here.is_relative_to(Path(folder).resolve())
           for folder in ('/tmp', '/var/tmp', '/dev/shm', tempfile.gettempdir())):
        return None
    return ['hcom']


def claim_seconds():
    try:
        value = float(os.environ.get('SUITE_GATE_CLAIM_SECONDS', CLAIM_SECONDS))
    except ValueError:
        value = 0
    return value if math.isfinite(value) and value > 0 else CLAIM_SECONDS


def hcom_scope(command, args, text, end):
    """(exit code, output) of `hcom scope <args>`, its whole process group killed at `end`. Files
    instead of pipes: a grandchild keeping a pipe open would hold the gate past the limit."""
    with tempfile.TemporaryFile('w+') as given, tempfile.TemporaryFile('w+') as out:
        given.write(text)
        given.seek(0)
        process = subprocess.Popen([*command, 'scope', *args], stdin=given, stdout=out,
                                   stderr=out, start_new_session=True)
        try:
            code = process.wait(max(0, end - time.monotonic()))
        except BaseException as exc:
            os.killpg(process.pid, signal.SIGKILL)
            process.wait()
            if isinstance(exc, subprocess.TimeoutExpired):
                raise OSError(f'no answer within {HCOM_CLAIM_SECONDS} s') from None
            raise
        out.seek(0)
        return code, out.read()


class SuiteClaim:
    """One run of a suite, shown in hcom as a claim of its host (contract:
    ouob-tw/LoopAgentTeams-work#1123). A display: nothing here ever fails the suite."""

    def __init__(self, command, source, claim, ends_at):
        self.command, self.source, self.claim, self.ends_at = command, source, claim, ends_at
        self.valid = claim_seconds()
        self.started = time.monotonic()
        self.done, self.busy = threading.Event(), threading.Lock()

    def start(self):
        self.send(True)
        # The gate blocks its signals around critical steps; one that reached this thread
        # instead would still interrupt them.
        old_mask = signal.pthread_sigmask(signal.SIG_BLOCK, SIGNALS)
        try:
            threading.Thread(target=self._renew, daemon=True).start()
        finally:
            signal.pthread_sigmask(signal.SIG_SETMASK, old_mask)

    def _renew(self):
        # Turns counted from the start, so what a report takes never delays the next ones.
        step, turn = self.valid / 3, 1
        while not self.done.wait(max(0, self.started + turn * step - time.monotonic())):
            self.send(True)
            turn = max(turn, math.floor((time.monotonic() - self.started) / step)) + 1

    def end(self):
        self.done.set()
        self.send(False)

    def leave(self):
        """Stop renewing but let it run out: whether the suite ended is not known."""
        self.done.set()

    def send(self, running):
        end = time.monotonic() + HCOM_CLAIM_SECONDS
        try:
            if not self.busy.acquire(timeout=HCOM_CLAIM_SECONDS):
                raise OSError('the previous report is still going on')
            try:
                if running and self.done.is_set():
                    return
                claims = []
                if running:
                    now = time.time()
                    expected = self.ends_at if self.ends_at and self.ends_at > now else None
                    claims = [dict(self.claim, until=utc_text(now + self.valid),
                                   ends_at=expected and utc_text(expected))]
                text = json.dumps({'version': 1, 'entries': [], 'claims': claims}, ensure_ascii=False)
                code, said = hcom_scope(self.command, ['sync', '--source', self.source], text, end)
                if code and "Unknown command 'scope'" not in said:  # that is hcom up to 0.7.31
                    raise OSError((said.strip().splitlines() or [f'exit {code}'])[-1][:300])
            finally:
                self.busy.release()
        except Interrupted:  # a signal to the gate, not a failure of hcom
            raise
        except FileNotFoundError:
            pass  # no hcom on this host
        except Exception as exc:  # noqa: BLE001 - a display never fails a suite
            warn(f'hcom does not show this run as it is now ({exc}); '
                 + ('the next renewal tries again' if running else 'its claim runs out by itself'))


def measured_reservation(key, history):
    if key is None:
        return None
    found = []
    for record in reversed(read_records()):
        if not isinstance(record, dict):
            continue
        profile = record.get('profile')
        if record.get('profile_key') == key and isinstance(profile, dict) \
                and not profile.get('fallback') and is_number(profile.get('cpu_peak_cores')) \
                and is_number(profile.get('mem_peak_bytes')):
            found.append(profile)
            if len(found) >= history:
                break
    if not found:
        return None
    return {'cpu_cores': max(p['cpu_peak_cores'] for p in found),
            'mem_bytes': max(p['mem_peak_bytes'] for p in found)}


def scope_slice_args():
    name = os.environ.get('SUITE_GATE_SLICE', TESTS_SLICE)
    return [f'--slice={name}'] if name else []


def missing_here(root, cwd):
    """The first check the registry lists for this directory (remote_needs) that
    fails in this shell, before a long group starts and ends on it (retro B26: cargo was not on
    the PATH of a non-interactive shell)."""
    rel = dir_key(os.path.relpath(cwd, root))
    for need in remote_needs(load_registry(Path(root)), rel):
        try:
            ok = subprocess.run(['bash', '-c', need['check']], cwd=cwd, capture_output=True,
                                timeout=20).returncode == 0
        except (OSError, subprocess.TimeoutExpired):
            ok = False
        if not ok:
            return (f"the registry's check `{need['check']}` fails in this shell; a program it needs "
                    'may be missing from this PATH, add its folder to PATH and run again')
    return None


def prepare_failed(what, reason):
    warn(f'not run: {ENV_ERROR}: preparing {what} failed ({reason}); this is not a test result')
    return f'{ENV_ERROR}: preparing the directory failed ({reason})'


class Gate(Offload):

    def __init__(self, argv, cwd, rerun, config, extra=None, template=False):
        self.argv = argv
        self.template = template  # built by the gate from an affected.commands template
        self.cwd = cwd
        self.rerun = rerun
        self.config = config
        self.extra = extra or {}  # written into the record over the defaults
        self.command = normalize_command(argv)
        self.child = self.group = self.sampler = None
        self.keeper = self.keeper_pid = None  # holds the group open until it is measured
        self.finished = False  # the suite exited by itself
        self.timed_out = None  # {limit_s, limit_source[, reason]} when the last command hit a limit
        self.started_at = None  # when the suite (not its rerun) started, in UTC
        self.reaped = []  # reaped_records() of an interrupted run
        self.key = None  # what its measured usage is filed under
        self.measured = None  # ((profile_history, ledger version), reservation) for self.key
        self.scopes = None  # whether an empty user scope started, probed once before queueing
        self.live = self.ran = self.record = self.reused = None
        self.offload = True
        self.offload_reasons = {}  # {host: why not used} of the last look at the other hosts
        self.remote = None  # the RemoteHost it runs on, from the claim until release()
        self.remote_root = self.remote_tree = None  # the work tree and the content tree sent
        self.remote_scope = self.remote_entries = None  # the fingerprint's scope, if any
        self.uv_versions = {}  # {uv project dir: Python major.minor} of the copy to send
        self.python_seen = {}  # resolve_python() results by what they were read from
        self.remote_gap = None  # what the host tried last lacks, when that is a gap
        self.remote_where = None  # (host, work tree, dir, needs fingerprint) of the claim
        self.env_scan = None  # EnvScan of the last run (here or on another host)
        # The run on another host that failed with environment signs and is done again here
        # (back_here()): {host, root, rel, fingerprint, tree (the content sent), exit_code,
        # signs, missing, failure_output}; a pass here on that content makes it that host's
        # gap.
        self.env_gap = None
        self.environment_fault = None
        self.claim, self.claims = None, 0  # the SuiteClaim of the run going on; how many so far
        self.rerun_lost = None  # why the rerun of a run sent away did not finish there
        remote_needs(load_registry(cwd), '.')  # read for its warnings, wherever it runs
        self.me = {'id': uuid.uuid4().hex, 'pid': os.getpid(),
                   'start': proc_stat(os.getpid())[2], 'sid': None, 'cgroup': None,
                   'agent': agent_name(), 'command': self.command, 'cwd': str(cwd),
                   'fingerprint': None, 'reservation': None}

    def _holder(self, **extra):
        return dict(self.me, since=time.time(), **extra)

    def _wait(self, attempt, describe, between=None):
        """Poll attempt under the state lock until it returns something; between(), when
        given, runs outside the lock after each attempt that did not and may end the wait."""
        started = last = time.monotonic()
        while True:
            self.config = load_config()
            outcome = with_state(attempt)
            if outcome is None and between is not None:
                outcome = between()
            if outcome is not None:
                return outcome
            now = time.monotonic()
            if now - last >= self.config['report_seconds']:
                last = now
                warn(f'{with_state(describe)}; waited {fmt_seconds(now - started)}')
            time.sleep(self.config['poll_seconds'])

    def acquire_lock(self, fp):
        def attempt(state):
            if fp not in state['locks']:
                state['waiters'] = [w for w in state['waiters'] if w['id'] != self.me['id']]
                state['locks'][fp] = self._holder()
                return True
            if not any(w['id'] == self.me['id'] for w in state['waiters']):
                state['waiters'].append(self._holder(kind='content'))
            return None

        def describe(state):
            holder = state['locks'].get(fp)
            who = holder['agent'] if holder else 'another request'
            return f'waiting for {who}, which is running the same content ({fp[:12]})'

        self._wait(attempt, describe)

    def reservation(self):
        if not self.scopes:
            return None
        seen = (self.config['profile_history'], records_version())
        if self.measured is None or self.measured[0] != seen:
            self.measured = (seen, measured_reservation(self.key, seen[0]))
        return self.measured[1]

    def probe_scopes(self):
        if self.scopes is None:
            self.scopes = bool(cgroup_v2() and shutil.which('systemd-run'))
            if self.scopes:
                prefix = os.environ.get('SUITE_GATE_UNIT_PREFIX') or 'suite-gate'
                try:
                    self.scopes = subprocess.run(['systemd-run', '--user', '--scope', '--quiet', '--collect',
                         f"--unit={prefix}-probe-{self.me['id'][:12]}", 'true'],
                        capture_output=True, timeout=30).returncode == 0
                except (OSError, subprocess.TimeoutExpired):
                    self.scopes = False
        return self.scopes

    def can_start(self, state, candidate):
        running = [unused_reservation(h, self.config) for h in state['slots']]
        return admission(self.config, running, reservation_of(candidate, self.config)[:2],
                         host_view(state, self.config))

    def slot_position(self, state, enqueue=False):
        mine = next((w for w in state['waiters'] if w['id'] == self.me['id'] and w.get('kind') == 'slot'), None)
        if mine is None and enqueue:
            state['seq'] += 1
            mine = self._holder(kind='slot', seq=state['seq'])
            state['waiters'].append(mine)
        ahead = sum(w.get('kind') == 'slot' and w['seq'] < mine['seq'] for w in state['waiters']) if mine else 0
        return mine, ahead

    def acquire_slot(self):
        self.probe_scopes()

        def attempt(state):
            mine, ahead = self.slot_position(state, enqueue=True)
            self.me['reservation'] = mine['reservation'] = self.reservation()
            if ahead:
                mine['reason'] = f'{ahead} suite(s) queued ahead'
                return None
            admit, reason = self.can_start(state, mine)
            if admit:
                state['waiters'].remove(mine)
                state['slots'].append(self._holder())
                return True
            mine['reason'] = reason
            return None

        def describe(state):
            running = ', '.join(f"{h['agent']} {fmt_seconds(time.time() - h['since'])}"
                                for h in state['slots']) or 'none'
            mine, ahead = self.slot_position(state)
            others = (mine or {}).get('remote') or {}
            return (f'waiting for a host slot ({len(state["slots"])}/{self.config["max_slots"]}'
                    f' in use: {running}; {ahead} ahead): {(mine or {}).get("reason")}'
                    + ''.join(f'; not on {host}: {why}' for host, why in others.items()))

        self._wait(attempt, describe, self.try_offload if self.offload else None)
        if self.remote is None and self.offload_reasons:
            warn('running here now: ' + '; '.join(
                f'not on {host}: {why}' for host, why in self.offload_reasons.items()))

    def execute_unqueued(self, info):
        self.place_unqueued()
        while True:
            try:
                return self.execute(info)
            except RemoteLost as exc:
                # Like a suite: into the queue here, where another usable host may take it.
                self.cut_off(exc, 'it queues here again')
                self.release()
                self.acquire_slot()
            except ContainerEnvironmentFault as exc:
                self.fallback_environment(exc)
            except RemoteEnvGap as exc:
                # Here at once, as when no other host is usable.
                self.back_here(exc.gap, 'it runs here at once')

    def start_claim(self, info):
        """Show the run in hcom while it takes a slot, here or on another host. Each run has
        its own source, so one left to run out (leave_claim) is not replaced by the next."""
        self.end_claim()
        command = hcom_command()
        if command is None or not self.remote and self.extra.get('kind'):
            return  # selected tests started here take no slot
        self.claims += 1
        root = repo_root(self.cwd)
        rel = rel_cwd(root, self.cwd) if root else '.'
        project = project_root(root).name if root else Path(self.cwd).name
        full = not self.extra.get('kind')
        usual = info and full and _last_durations(
            read_records(), lambda r: r.get('profile_key') == info['profile_key'])
        source = f"gate:{self.me['id']}" + (f'-{self.claims}' if self.claims > 1 else '')
        self.claim = SuiteClaim(command, source, {
            'id': 'suite', 'agent': self.me['agent'],
            'session_id': agent_session(),
            'resource': project if rel == '.' else f'{project}/{rel}',
            'host': self.remote.host if self.remote else socket.gethostname(),
            'purpose': '執行整套測試' if full else '執行選出的測試'},
            time.time() + usual[-1] if usual else None)
        self.claim.start()

    def end_claim(self):
        claim, self.claim = self.claim, None
        if claim:
            claim.end()

    def leave_claim(self):
        claim, self.claim = self.claim, None
        if claim:
            claim.leave()

    def update_holders(self, fields, include_lock=False):
        def change(state):
            holders = state['slots']
            if include_lock:
                holders = [*holders, *state['locks'].values()]
            for holder in holders:
                if holder['id'] == self.me['id']:
                    holder.update(fields)
        with_state(change)

    def set_session(self, sid, group=None):
        fields = {'sid': sid, 'cgroup': group}
        if group is None:
            fields['reservation'] = None
        self.me.update(fields)
        self.update_holders(fields, include_lock=True)

    def store_sample(self, cores, mem):
        sample = {'cpu_cores': None if cores is None else round(cores, 2), 'mem_bytes': mem, 'time': time.time()}
        self.update_holders({'sample': sample})

    def release(self):
        def still_held(holder):
            if holder['id'] != self.me['id']:
                return True
            if holder.get('cgroup'):
                alive = not self.finished and cgroup_pids(holder['cgroup'])
            else:
                alive = holder.get('sid') and session_pids(holder['sid'])
            if alive:
                holder['gate_done'] = True
                return True
            return False

        self.drop_remote()

        def change(state):
            state['waiters'] = [w for w in state['waiters'] if w['id'] != self.me['id']]
            state['locks'] = {k: v for k, v in state['locks'].items() if still_held(v)}
            state['slots'] = [h for h in state['slots'] if still_held(h)]
        with_state(change)
        self.end_claim()

    def fingerprint(self):
        return fingerprint(self.cwd, self.argv, full_suite=self.extra.get('kind') != 'affected')

    def run(self):
        while True:
            info = self.fingerprint()
            fp = info and info['fingerprint']
            self.me['fingerprint'] = fp
            self.key = info and info['profile_key']
            if info is None:
                warn('not in a Git work tree: queueing only, the result will not be reused')
            elif not self.rerun and not self.environment_fault:
                record = reusable_record(fp)
                if record:
                    return self.reuse(record, info)
            if fp:
                self.acquire_lock(fp)
                if not self.rerun and not self.environment_fault:
                    record = reusable_record(fp)
                    if record:
                        self.release()
                        return self.reuse(record, info)
            while True:
                self.acquire_slot()
                if info is not None:
                    again = self.fingerprint()
                    if again['fingerprint'] != fp:
                        warn('content changed while queued; starting over with the new content')
                        self.release()
                        break
                try:
                    return self.execute(info)
                except ContainerEnvironmentFault as exc:
                    self.fallback_environment(exc)
                except RemoteLost as exc:
                    self.cut_off(exc, 'the suite queues here again')
                    self.release()
                    break
                except RemoteEnvGap as exc:
                    self.back_here(exc.gap, 'the suite queues here again')
                    break

    def cut_off(self, exc, then):
        warn(f'the run on another host was cut off: {exc}. This is an interruption of the '
             f'infrastructure, not a test result: nothing is recorded and {then}')

    def reuse(self, record, info):
        print_reuse(record, self.command)
        self.reused = record
        if self.extra.get('purpose'):
            self.record = {'kind': 'reuse', 'reused_fingerprint': info['fingerprint'], 'tree': info['tree'],
                'repo': info['repo'], 'command': self.command, 'cwd': str(self.cwd),
                'rel_cwd': info['rel_cwd'], 'exit_code': 0, 'agent': self.me['agent'],
                'time': now_iso(), 'reusable': False, 'reused_time': record.get('time'),
                'reused_agent': record.get('agent'), 'purpose': None, 'purpose_reason': None,
                'mode': record.get('mode', 'remote-host' if record.get('host') else 'local'),
                'host': record.get('host'), 'envversion': record.get('envversion'),
                'reused_from': record.get('record_id') or {
                    key: record.get(key) for key in ('fingerprint', 'time', 'agent')},
                'reused_failed_first': failed_first(record), **self.extra}
            append_record(self.record)
        return 0

    def _scope_ready(self):
        if not cgroup_v2():
            warn(f'cgroup v2 is not mounted at {cgroup_root()}: {FALLBACK_NOTE}')
        elif not shutil.which('systemd-run'):
            warn(f'systemd-run is not installed: {FALLBACK_NOTE}')
        else:
            return True
        return False

    def _start(self, argv, scoped, cwd):
        """Start the suite in cwd held on fd 3 until its session (and group) is recorded.

        In a scope, also sets self.group, self.sampler, self.keeper and self.keeper_pid. Returns the
        child, or None when the scope could not be set up; the suite has not run then.
        """
        # The suite waits for a byte on fd 3 until its session is recorded; if the gate is
        # killed before that, the pipe closes and the suite never runs uncounted.
        go_read, go_write = os.pipe()
        fds, launch = {3: go_read}, ['/bin/sh', '-c', LAUNCHER, 'suite-gate', *argv]
        if scoped:
            keep_read, keep_write = os.pipe()
            report_read, report_write = os.pipe()
            fds.update({4: keep_read, 5: report_write})
            prefix = os.environ.get('SUITE_GATE_UNIT_PREFIX') or 'suite-gate'
            unit = f"{prefix}-{self.me['id'][:12]}"
            launch = ['systemd-run', '--user', '--scope', '--quiet', '--collect',
                      *scope_slice_args(), f'--unit={unit}', '--', '/bin/sh', '-c', SCOPE_LAUNCHER, 'suite-gate',
                      *argv]
        # An interrupt must not land between starting the session and recording it.
        old_mask = signal.pthread_sigmask(signal.SIG_BLOCK, SIGNALS)
        try:
            try:
                child = subprocess.Popen(launch, cwd=cwd, stdout=subprocess.PIPE,
                                         stderr=subprocess.PIPE, start_new_session=True,
                                         pass_fds=tuple(fds), preexec_fn=_child_setup(fds))
            except OSError as exc:
                if not scoped:
                    raise
                warn(f'could not start a systemd user scope ({exc}): {FALLBACK_NOTE}')
                os.close(keep_write)
                os.close(report_read)
                return None
            finally:
                for fd in fds.values():
                    os.close(fd)
            if scoped:
                report = os.fdopen(report_read)
                group = process_cgroup(child.pid) if report.readline() == 'ready\n' else None
                if group is None or not group.endswith(f'/{unit}.scope') \
                        or not (cgroup_dir(group) / 'cgroup.procs').is_file():
                    os.close(go_write)  # the held launcher exits without running the suite
                    go_write = None
                    os.close(keep_write)
                    report.close()
                    child.wait()
                    child.stdout.close()
                    why = child.stderr.read().decode(errors='replace').strip()
                    child.stderr.close()
                    warn(f"could not start a systemd user scope ({why or 'no group for it'}): "
                         f'{FALLBACK_NOTE}')
                    return None
                self.group, self.keeper = group, keep_write
            self.child = child
            self.set_session(child.pid, self.group)
            if scoped:  # the CPU baseline comes before the suite can use any
                self.sampler = Sampler(group, self.config['sample_seconds'], self.store_sample)
            os.write(go_write, b'go\n')
            if scoped:
                with report:
                    line = report.readline().strip()
                self.keeper_pid = int(line) if line.isdigit() else None
            return child
        finally:
            if go_write is not None:
                os.close(go_write)
            signal.pthread_sigmask(signal.SIG_SETMASK, old_mask)

    def measure(self, duration):
        if not self.group:
            return dict(PROFILE_UNMEASURED)
        peak = self.sampler.finish()
        usec = cgroup_value(self.group, 'cpu.stat', 'usage_usec')
        mem_peak = cgroup_value(self.group, 'memory.peak')
        left = [pid for pid in cgroup_pids(self.group) if pid != self.keeper_pid]
        os.close(self.keeper)
        self.keeper = None
        if left:
            warn(f'the suite left {len(left)} process(es) running in its group; they are not '
                 'stopped and no longer hold the slot:\n'
                 + '\n'.join(f'  {pid} {command_line(pid)}' for pid in left))
        seconds = None if usec is None else usec / 1e6
        return {'cpu_peak_cores': None if peak is None else round(peak, 2),
            'cpu_avg_cores': None if seconds is None or duration <= 0
            else round(seconds / duration, 2), 'cpu_seconds': None if seconds is None else round(seconds, 2),
            'mem_peak_bytes': mem_peak, 'sample_seconds': self.config['sample_seconds'],
            'fallback': False, 'leftover_processes': len(left), }

    def end_suite(self):
        if self.sampler:
            self.sampler.done.set()
        if self.remote:
            why = self.remote.stop()
            if why:
                warn(f'could not end the run on {self.remote.host}: {why}')
            self.remote.hang_up()
        elif self.group:
            end_group(self.group, self.child)
        else:
            end_session(self.child.pid, self.child)

    def _run_command(self, argv, cwd, scan=None, command=None, keep=False):
        if keep:
            self.live = None
        try:
            return self._run_command_inner(argv, cwd, scan, command, keep)
        except BaseException as exc:
            # A rerun whose host is lost is caught, and the first run's output is kept.
            lost = not keep and isinstance(exc, (RemoteLost, ContainerEnvironmentFault))
            if self.live is not None and not lost:
                drop_spool(self.live, self.live.spool_path)
            raise

    def _run_command_inner(self, argv, cwd, scan=None, command=None, keep=False):
        """Run argv in cwd as this gate's suite, its output passed through (and fed to scan),
        and wait for it: (exit code, output tail, profile, seconds, start, end), the start
        and end as UTC datetimes. OSError when it cannot start. Past time_limit(), or when
        its output has not grown for silence_limit(), it ends the suite's whole group (or
        session), sets self.timed_out and exits TIMEOUT_EXIT. keep: also write the full output
        to a live file (tail.spool_path) for keep_failure_output()."""
        self.child = self.group = self.sampler = self.keeper = self.keeper_pid = None
        self.finished = False
        self.timed_out = None
        limit, source = time_limit(cwd, command or normalize_command(argv))
        started = time.monotonic()
        # The reaper logs whole seconds; a kill in the run's first second must still count.
        started_at = datetime.now(timezone.utc).replace(microsecond=0)
        if keep:
            self.started_at = started_at
        if not self.remote:
            child = self._start(argv, True, cwd) if self._scope_ready() else None
            child = child or self._start(argv, False, cwd)
        spool_path, spool = spool_open() if keep else (None, None)
        tail = Tail(spool)
        tail.spool_path = spool_path
        if keep:
            self.live = tail
        if self.remote:
            try:
                code = self._run_remote(argv, cwd, tail, scan, limit, source,
                                        command or normalize_command(argv))
            finally:
                self.finished = True
            why = self.remote.stop()  # confirms the group there ended
            if why:
                warn(f'could not confirm the suite left nothing running on {self.remote.host}: '
                     f'{why}')
            if scan:
                scan.finish()
            return (code, tail, dict(PROFILE_UNMEASURED), time.monotonic() - started,
                    started_at, datetime.now(timezone.utc))
        self.env_scan = EnvScan()
        pumps = output_pumps(child, tail, scan, self.env_scan)
        for thread in pumps:
            thread.start()
        silence = silence_limit()
        code = None
        while code is None:
            now = time.monotonic()
            quiet = now - tail.last_output
            if quiet >= silence:
                reason = f'no output for {fmt_seconds(silence)}'
                warn(f'TIMED OUT: {reason}; stopping it and every process it started')
                self.timed_out = {'limit_s': round(now - started, 1), 'limit_source': reason, 'reason': reason}
            elif now - started >= limit:
                warn(f'TIMED OUT: still running after its {fmt_seconds(limit)} limit ({source}); '
                     'stopping it and every process it started')
                self.timed_out = {'limit_s': round(limit, 1), 'limit_source': source}
            if self.timed_out:
                break
            try:
                code = child.wait(timeout=max(0.05, min(5.0, silence - quiet, limit - (now - started))))
            except subprocess.TimeoutExpired:
                pass
        if code is None:
            self.end_suite()
            try:
                child.wait(KILL_GRACE_SECONDS)
            except subprocess.TimeoutExpired:  # the group kill failed and it ignores SIGTERM
                child.kill()
                child.wait()
            code = TIMEOUT_EXIT
        self.finished = True
        ended_at = datetime.now(timezone.utc)
        for thread in pumps:
            thread.join(timeout=2)
        if scan:
            scan.finish()
        profile = self.measure(time.monotonic() - started)
        return (128 - code if code < 0 else code, tail, profile, time.monotonic() - started, started_at, ended_at)

    def timed_out_report(self, scan, named):
        files, basis = scan.unfinished(named)
        warn('the run timed out, so it counts as failed and is not rerun or reused; '
             + (f"test files that had not finished ({basis}): {', '.join(files)}" if files
                else basis))
        return dict(self.timed_out, unfinished_files=files, unfinished_basis=basis)

    def plan_rerun(self, scan):
        root = repo_root(self.cwd)
        registry = load_registry(self.cwd) if root else None
        if not is_mapped(registry or {}):
            return 'this project has no affected-test map to rerun single test files with'
        try:
            commands = read_map(registry)['commands']
        except ValueError as exc:
            return f'the affected-test map cannot be read ({exc})'
        text = self.argv[0] if len(self.argv) == 1 else shlex.join(self.argv)
        runs = template_runs(text, self.cwd) if self.template else test_runs(text, self.cwd)
        plan = rerun_plan(scan, runs, self.cwd, root, commands)
        return plan if isinstance(plan, str) else (root, commands, *plan)

    def here_env_signs(self, code, scan):
        if not code or self.remote or self.timed_out or self.env_scan is None:
            return []
        return self.env_scan.signs(code, own_only=code != ENV_EXIT and bool(scan.failures))

    def rerun_failed(self, root, commands, groups, first_code):
        runs, started = [], time.monotonic()
        for directory, tests in groups.items():
            text, cwd = affected_text(root, commands, directory, tests)
            warn(f'rerunning {len(tests)} failed test file(s) once in {directory}: {text}')
            scan = TestScan()
            try:
                code, tail, _, seconds, _, _ = self._run_command(shell_argv(text), cwd, scan, text)
                self.rerun_signs += self.here_env_signs(code, scan)
            except OSError as exc:
                warn(f'could not start the rerun: {exc}')
                code, tail, seconds = first_code, None, 0.0
            except (RemoteLost, ContainerEnvironmentFault) as exc:
                # Left to run(), these would run the whole suite again somewhere else.
                self.rerun_lost = str(exc)
                code, tail, seconds = first_code, None, 0.0
            runs.append({'dir': directory, 'command': text, 'tests': tests, 'exit_code': code,
                         'duration_s': round(seconds, 1), 'output_tail': tail.text() if tail else ''})
            if self.timed_out:
                runs[-1]['timed_out'] = self.timed_out_report(scan, [dir_relative(t, directory) for t in tests])
            if self.rerun_lost:
                break
        return {'exit_code': next((r['exit_code'] for r in runs if r['exit_code']), 0),
                'first_exit_code': first_code, 'duration_s': round(time.monotonic() - started, 1), 'runs': runs}

    def warn_reaped(self, reaped):
        if reaped:
            shown = '; '.join(f"pid {e['pid']} {str(e['command'])[:80]}" for e in reaped[:3])
            warn(f'the LAT service reaper ended {len(reaped)} process(es) under {self.cwd} during '
                 f'the run, taking them for leftovers of an ended agent ({shown}). Failures such as '
                 f'connection refused may come from that rather than the change; details in '
                 f'{reaper_log()}')

    def execute(self, info):
        start_iso = now_iso()
        self.start_claim(info)
        scan = TestScan()
        try:
            argv = shell_argv(self.argv[0]) if len(self.argv) == 1 else self.argv
            code, tail, profile, seconds, started_at, ended_at = self._run_command(
                argv, self.cwd, scan, self.command, keep=True)
        except OSError as exc:
            warn(f'could not start the command: {exc}')
            return 127
        gap = self.remote_env_gap(code, tail)
        if gap:
            raise RemoteEnvGap(gap)
        # A run here that failed with environment signs did not run the tests to a result.
        signs = self.here_env_signs(code, scan)
        self.rerun_signs = []  # those of the failed-test rerun (rerun_failed())
        self.rerun_lost = None  # why the rerun of a run sent away did not finish there
        first_code = code
        named = self.extra.get('selected_tests') if info and self.template else None
        timed_out = self.timed_out and self.timed_out_report(
            scan, [dir_relative(t, info['rel_cwd']) for t in named or []])
        reaped = [] if self.remote else reaped_records(code, self.cwd, started_at, ended_at)
        duration = round(seconds, 1)
        host = self.remote.host if self.remote else None
        environment = self.remote.environment if self.remote else None
        after = self.fingerprint() if info else None
        image_changed = (info and info['image_version'] is not None and environment
                         and environment['envversion'] != info['image_version'])
        changed = info is not None and (after['fingerprint'] != info['fingerprint']
                                        or image_changed or self.remote_changed())
        if self.remote:  # its output names paths there
            there = '/work' if environment else self.remote.tree_path
            scan.checkout = (there, str(self.remote_root))
        rerun = flaky = None
        if code and info is not None:
            plan = ('the run timed out' if timed_out
                    else 'the content changed during the run' if changed
                    else f'{ENV_ERROR}: the tests did not run to a result' if signs
                    else self.plan_rerun(scan))
            if isinstance(plan, str):
                rerun = {'skipped': plan}
                warn(f'failed tests not rerun: {plan}')
            else:
                root, commands, groups, names = plan
                rerun = self.rerun_failed(root, commands, groups, code)
                code = rerun['exit_code']
                changed = (image_changed or self.fingerprint()['fingerprint'] != info['fingerprint']
                           or not self.rerun_lost and self.remote_changed())
                if code == 0:
                    flaky = [{'file': path, 'tests': tests} for path, tests in names.items()]
                    warn('PASSED ONLY ON RERUN: the rerun passed, so the run counts as passed '
                         'but is marked rerun-only for a reviewer to look at; these tests '
                         'failed first: ' + '; '.join(f"{f['file']} ({', '.join(f['tests'])})" for f in flaky))
                elif self.rerun_lost:
                    warn(f'the rerun could not finish on {host} ({self.rerun_lost}); it is not '
                         'run anywhere else, so the first run\'s test failures stand')
                elif self.rerun_signs:
                    warn(f'the rerun hit an {ENV_ERROR} (exit {code}; '
                         + ' | '.join(dict.fromkeys(self.rerun_signs))
                         + '): it did not rerun the tests to a result, so the first run\'s '
                         'test failures stand and the run does not pass')
                else:
                    warn(f'the rerun failed too (exit {code}): the run counts as failed')
                timed_out = next((dict(r['timed_out'], dir=r['dir']) for r in rerun['runs']
                                  if r.get('timed_out')), None)
        if not self.rerun_lost:  # the tests are over, and what follows can take a while
            self.end_claim()
        record = {'fingerprint': info and info['fingerprint'], 'tree': info and info['tree'],
            'scope': info and info['scope'], 'folder_trees': info and info['folder_trees'],
            'repo': info and info['repo'], 'command': self.command, 'cwd': str(self.cwd),
            'rel_cwd': info and info['rel_cwd'], 'exit_code': code, 'duration_s': duration,
            'output_tail': tail.text(), 'agent': self.me['agent'], 'time': start_iso,
            'finished': now_iso(), 'rerun_reason': self.rerun, 'content_changed': changed,
            'reusable': info is not None and code == 0 and not changed,
            'purpose': None, 'purpose_reason': None, 'profile': profile,
            'profile_key': info and info['profile_key'], 'reaped': reaped, 'host': host,
            'mode': 'container' if environment else 'remote-host' if host else 'local',
            'envversion': environment and environment['envversion'],
            'reused_from': None, 'record_id': self.me['id'], 'skipped': scan.skipped}
        if rerun is not None:
            record.update(rerun=rerun, flaky=flaky or [], rerun_only=bool(flaky))
        if timed_out:
            record['timed_out'] = timed_out
        if self.env_gap:
            record['replaces_remote_run'] = self.env_gap_note()
        if self.environment_fault:
            record['environment_fault'] = self.environment_fault['id']
        on_rerun = not signs and bool(self.rerun_signs)
        signs = signs or list(dict.fromkeys(self.rerun_signs))[:ENV_SIGN_LINES]
        error = env_error(signs) if code and signs else None
        if error and on_rerun:
            error.update(on_rerun=True, first_exit_code=first_code)
        if error:
            record['env_error'] = error
        if first_code:  # the first run's output, whatever the rerun made of the result
            kept = keep_failure_output(tail, tail.spool_path, note=error and (
                (f'[First run: its tests failed (exit {first_code}); this is its output. The '
                 f'failed-test rerun then hit {env_error_text(dict(error, on_rerun=False))} '
                 f'(exit {code}), so the failures were not rerun to a result and the run does '
                 'not pass. Rerun signs: ' if on_rerun else
                 f'[{env_error_text(error)}; exit {code}, the tests did not run to a result: '
                 'not a test failure, and the run does not pass. Signs: ')
                + ' | '.join(error['signs']) + ']\n'))
            if kept:
                record['failure_output'] = kept
                warn(f"full output of the failed run: {kept['path']} (sha256 {kept['sha256']})")
        else:
            drop_spool(tail, tail.spool_path)
        full = not self.extra.get('kind')
        files = full and scan.file_seconds(self.cwd, info and info['repo'],
                                           pytest=pytest_durations_0(self.argv, self.cwd))
        if files:
            record['file_seconds'] = files
        record.update(self.extra)
        append_record(record)
        self.record = record
        self.finish_env_gap(code)
        self.finish_environment(code)
        if info is not None and full:
            self.ran = {'info': info, 'seconds': seconds, 'sample': record['reusable'],
                        'time': start_iso, 'files': files if code == 0 else {}, 'flaky': flaky or []}
        elif info is not None and flaky:
            count_flaky_in_project(info, flaky, start_iso)
        if changed:
            warn('content changed during the run: this result is recorded but will not be '
                 'reused; do not edit files while the suite runs, and git-ignore files the '
                 'tests generate (e.g. __pycache__/, .pytest_cache/, build output). '
                 'Run `git status --porcelain` to see what changed')
        self.warn_reaped(reaped)
        if error and not on_rerun:
            warn(f'{env_error_text(error)}: the tests did not run to a result; this is not a '
                 f'test failure, and the run does not pass (exit {code}). Install what is '
                 'missing (or fix the command) and run it again')
        if scan.skipped and not code:
            warn(f'{scan.skipped} test(s) were skipped: this pass does not cover them. If a criterion '
                 'depends on one, give it what it needs (often a TEST_* variable or local data) and run '
                 'again, or report that criterion as UNPROVEN')
        warn(f"recorded exit {code} in {duration}s"
             + (f" for fingerprint {info['fingerprint'][:12]}" if info else '')
             + (f' (ran on {host})' if host else '')
             + (f' as {ENV_ERROR}' if error else ''))
        return code


def print_reuse(record, command):
    print('suite-gate: this content already passed with the same command; not running it again.')
    print(f"  fingerprint: {record['fingerprint']}")
    print(f"  ran by:      {record.get('agent')} at {record.get('time')} "
          f"({record.get('duration_s')}s, exit {record.get('exit_code')})")
    print(f"  command:     {record.get('command')}")
    print(f"  cwd:         {record.get('cwd')}")
    if record.get('host'):
        print(f"  ran on:      {record['host']} (another host)")
    if record.get('purpose'):
        print(f"  purpose:     {describe_purpose(record)}")
    if failed_first(record):
        print(f"  result:      {rerun_only_text(failed_first(record))}; a reviewer must look "
              'at it before the merge')
    if record.get('rerun_reason'):
        print(f"  rerun reason: {record['rerun_reason']}")
    if record.get('output_tail'):
        print('  output tail:')
        for line in record['output_tail'].splitlines():
            print(f'    {line}')
    print('This is the result for the current content: report it. Being asked to run the '
          'suite again is not by itself a reason to rerun. With a concrete reason (for '
          'example a database, service or ignored config changed, or a flaky test is being '
          'investigated), rerun with:')
    print(f'  suite-gate.py run --rerun "<reason>" -- {command}')


def describe_purpose(record):
    purpose = record.get('purpose')
    if purpose == 'reason':
        return f"reason: {record.get('purpose_reason')}"
    if purpose == 'map-fallback':
        return 'map fallback, triggered by ' + ', '.join(record.get('trigger_files') or [])
    if purpose == 'large-selection':
        return (f"large selection, {len(record.get('selected_tests') or [])} of "
                f"{record.get('suite_tests')} test files")
    return purpose


def _drive(gate, action):
    """action() with the gate's entries released after, then the cleanup check of a full
    suite that ran; an interrupt ends the test session and is raised again."""
    try:
        result = action()
    except Interrupted:
        if gate.child is not None and not gate.finished:
            for sig in SIGNALS:
                signal.signal(sig, signal.SIG_IGN)
            warn('interrupted: ending the suite and everything it started; no record written')
            gate.end_suite()
        elif gate.child is not None:
            warn('interrupted: no record written')
        if gate.child is not None:
            gate.reaped = reaped_records(None, gate.cwd, gate.started_at, datetime.now(timezone.utc),
                                         interrupted=True)
            gate.warn_reaped(gate.reaped)
        raise
    finally:
        gate.release()
    if gate.ran:
        check_cleanup(gate.ran, gate.command, gate.cwd)
    return result


def _guarded(body):
    """body() with interrupts and gate errors turned into exit codes."""
    for sig in SIGNALS:
        signal.signal(sig, _raise_interrupted)
    try:
        return body()
    except Interrupted as exc:
        return 128 + exc.signum
    except RuntimeError as exc:
        warn(str(exc))
        return 2


@contextlib.contextmanager
def clean_checkout(root, commit):
    parent = state_dir() / 'checkouts'
    parent.mkdir(parents=True, exist_ok=True)
    # No signal between creating the directory and the try that removes it.
    old_mask = signal.pthread_sigmask(signal.SIG_BLOCK, SIGNALS)
    try:
        path = Path(tempfile.mkdtemp(prefix='checkout-', dir=parent))
    except OSError:
        signal.pthread_sigmask(signal.SIG_SETMASK, old_mask)
        raise
    try:
        signal.pthread_sigmask(signal.SIG_SETMASK, old_mask)
        result = git(['worktree', 'add', '--detach', '--quiet', str(path), commit], root)
        if result.returncode != 0:
            raise RuntimeError(f'git worktree add failed: {result.stderr.strip()}')
        yield path
    finally:
        old_mask = signal.pthread_sigmask(signal.SIG_BLOCK, SIGNALS)
        try:
            git(['worktree', 'remove', '--force', '--force', str(path)], root)
            shutil.rmtree(path, ignore_errors=True)
            git(['worktree', 'prune'], root)
        finally:
            signal.pthread_sigmask(signal.SIG_SETMASK, old_mask)
        if path.exists():
            warn(f'could not remove the temporary checkout {path}; remove it and run '
                 '`git worktree prune`')


def copy_included(root, checkout, registry):
    for rel in ignored_files(root, include_patterns(registry)):
        target = checkout / rel
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(root / rel, target)


def prepare_dependencies(directory):
    def failure(reason):
        note = f'[{ENV_ERROR}: preparing {directory} failed ({reason}); the tests did not run: not a test failure]\n'
        kept = keep_failure_output(tail, spool_path, note=note)
        return reason + (f"; full output: {kept['path']}" if kept else '')
    for lockfile, command in PREPARE_STEPS:
        if (directory / lockfile).is_file():
            text = shlex.join(command)
            warn(f'preparing {directory}: {text}')
            spool_path, spool = spool_open()
            tail, scan = Tail(spool), EnvScan()
            # No signal between starting it and the try that ends it.
            old_mask = signal.pthread_sigmask(signal.SIG_BLOCK, SIGNALS)
            try:
                child = subprocess.Popen(command, cwd=directory, start_new_session=True,
                                         stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                         preexec_fn=_child_setup({}))
            except OSError as exc:
                signal.pthread_sigmask(signal.SIG_SETMASK, old_mask)
                reason = f'{text} could not start: ' + (
                    f'missing program {command[0]} (not found); ' if isinstance(
                        exc, FileNotFoundError) else '') + str(exc)
                return failure(reason)
            # Started while the signals are blocked, so the threads keep them blocked and
            # only this thread takes them (none can cut the grace wait below short).
            pumps = output_pumps(child, tail, None, scan)
            code = None  # stays None when a signal ends the wait
            try:
                for thread in pumps:
                    thread.start()
                signal.pthread_sigmask(signal.SIG_SETMASK, old_mask)
                code = child.wait()
            finally:
                # A second signal must not cut the grace wait short and leave it running, nor
                # the output file behind.
                signal.pthread_sigmask(signal.SIG_BLOCK, SIGNALS)
                try:
                    end_session(child.pid, child)
                    for thread in pumps:
                        thread.join(timeout=2)
                    if not code:
                        drop_spool(tail, spool_path)
                finally:
                    signal.pthread_sigmask(signal.SIG_SETMASK, old_mask)
            if not code:
                return None
            missing = missing_programs(scan.signs(code))
            reason = f'{text} exited {code}' + (
                f"; missing program {', '.join(missing)} (not found)" if missing else '')
            return failure(reason)
    return None


@contextlib.contextmanager
def head_checkout(root, commit):
    warn(f'testing HEAD {commit[:12]} in a temporary clean checkout; later changes to {root} do not affect the run')
    if git(['status', '--porcelain'], root).stdout.strip():
        warn(f'{root} has uncommitted changes; they are not tested. Commit them first to include them.')
    with clean_checkout(root, commit) as checkout:
        warn(f'temporary checkout: {checkout} (removed when the run ends)')
        yield checkout


def failed_first(record):
    if record.get('exit_code') != 0:
        return []
    return [f.get('file') for f in record.get('flaky') or []]


def rerun_only_text(files):
    return f"PASSED ONLY ON RERUN (failed first: {', '.join(files)})"


def time_limit(cwd, command):
    root = repo_root(Path(cwd))
    if root is None:
        return TIME_LIMIT_DEFAULT, 'the default, outside a Git work tree'
    rel = rel_cwd(root, cwd)
    setting = (load_registry(cwd) or {}).get(TIME_LIMIT_KEY)
    if isinstance(setting, dict):
        setting = {dir_key(k) if k != '*' else k: v for k, v in setting.items()}
        setting = setting.get(rel, setting.get('*'))
    if setting is not None:
        if is_number(setting) and math.isfinite(setting) and setting > 0:
            return float(setting) * 60, f'{TIME_LIMIT_KEY} in {REGISTRY_NAME}'
        warn_once(f'{REGISTRY_NAME} {TIME_LIMIT_KEY} for {rel} is not minutes above 0: '
                  f'{json.dumps(setting)}; ignoring it')
    units = read_state().get('cleanup')
    units = list(units.values()) if isinstance(units, dict) else []
    project = str(project_root(root))
    here = [u for u in units if isinstance(u, dict) and u.get('project') == project
            and u.get('rel_cwd') == rel and is_number(u.get('baseline')) and u['baseline'] > 0]
    own = [u for u in here if u.get('command') == command]
    # A full suite with no baseline of its own gets the default, not its neighbours' sum.
    here = own or ([] if is_registered_suite(cwd, rel, command) else here)
    if here:
        baseline = sum(u['baseline'] for u in here)
        return (max(baseline * TIME_LIMIT_FACTOR, TIME_LIMIT_FLOOR),
                f'{TIME_LIMIT_FACTOR}x the recorded baseline {fmt_seconds(baseline)}, '
                f'at least {fmt_seconds(TIME_LIMIT_FLOOR)}')
    return TIME_LIMIT_DEFAULT, f'the default: no {TIME_LIMIT_KEY} and no recorded baseline'
