"""This host: processes and groups, its load, and whether another suite fits."""

import fcntl
import os
import re
import signal
import time
from pathlib import Path

from .common import GIB, Interrupted, SIGNALS, fmt_seconds, is_number, now_iso, warn, warn_once

CPU_WINDOW_SECONDS = 10.0
KILL_GRACE_SECONDS = 5.0
RECLAIM_HISTORY = 10  # reclaim records kept in the shared state


def proc_stat(pid):
    try:
        raw = Path(f'/proc/{pid}/stat').read_text()
    except (OSError, ValueError):
        return None
    fields = raw[raw.rindex(')') + 2:].split()
    return fields[0], int(fields[3]), int(fields[19])


def pid_alive(pid, start):
    stat = proc_stat(pid)
    return stat is not None and stat[0] != 'Z' and stat[2] == start


def session_pids(sid):
    pids = []
    for entry in os.listdir('/proc'):
        if entry.isdigit():
            stat = proc_stat(entry)
            if stat and stat[1] == sid and stat[0] != 'Z':
                pids.append(int(entry))
    return pids


def gate_alive(holder):
    return not holder.get('gate_done') and pid_alive(holder['pid'], holder['start'])


def holder_alive(holder):
    if gate_alive(holder):
        return True
    if holder.get('cgroup'):
        return bool(cgroup_pids(holder['cgroup']))
    return bool(holder.get('sid')) and bool(session_pids(holder['sid']))


def _wait_until(done, child):
    deadline = time.monotonic() + KILL_GRACE_SECONDS
    while time.monotonic() < deadline:
        if child:
            child.poll()
        if done():
            return True
        time.sleep(0.05)
    return False


def end_session(sid, child):
    for sig in (signal.SIGTERM, signal.SIGKILL):
        for pid in session_pids(sid):
            try:
                os.kill(pid, sig)
            except ProcessLookupError:
                pass
        if _wait_until(lambda: not session_pids(sid), child):
            return
    if child:
        child.poll()


def end_group(group, child):
    for pid in cgroup_pids(group):
        try:
            os.kill(pid, signal.SIGTERM)
        except ProcessLookupError:
            pass
    if _wait_until(lambda: not cgroup_pids(group), child):
        return
    try:
        (cgroup_dir(group) / 'cgroup.kill').write_text('1')
    except OSError:
        pass
    _wait_until(lambda: not cgroup_pids(group), child)
    if child:
        child.poll()


# Every reading of host load (pressure, /proc/stat, /proc/meminfo, cgroup files) is here;
# SUITE_GATE_PROC_ROOT and SUITE_GATE_CGROUP_ROOT point them at fake files in tests.
def proc_root():
    return Path(os.environ.get('SUITE_GATE_PROC_ROOT') or '/proc')


def read_pressure(name):
    try:
        lines = (proc_root() / 'pressure' / name).read_text().splitlines()
    except OSError:
        return None
    for line in lines:
        fields = line.split()
        if fields[:1] == ['some']:
            for field in fields[1:]:
                if field.startswith('avg10='):
                    try:
                        return float(field[6:])
                    except ValueError:
                        return None
    return None


def read_cpu_times():
    try:
        lines = (proc_root() / 'stat').read_text().splitlines()
    except OSError:
        return None
    cores = sum(1 for line in lines if re.match(r'cpu\d', line))
    total = next((line.split()[1:] for line in lines if line.startswith('cpu ')), None)
    try:
        # user nice system idle iowait irq softirq steal; guest time is already in user.
        ticks = [int(value) for value in total[:8]]
    except (TypeError, ValueError):
        return None
    if cores == 0 or len(ticks) < 5 or sum(ticks) <= 0:
        return None
    return cores, sum(ticks), ticks[3] + ticks[4]


def read_mem_available():
    try:
        lines = (proc_root() / 'meminfo').read_text().splitlines()
    except OSError:
        return None
    for line in lines:
        fields = line.split()
        if fields[:1] == ['MemAvailable:'] and len(fields) > 1 and fields[1].isdigit():
            return int(fields[1]) * 1024
    return None


def cgroup_root():
    return Path(os.environ.get('SUITE_GATE_CGROUP_ROOT') or '/sys/fs/cgroup')


def cgroup_dir(group):
    return cgroup_root() / group.lstrip('/')


def cgroup_v2():
    return (cgroup_root() / 'cgroup.controllers').is_file()


def process_cgroup(pid):
    try:
        lines = Path(f'/proc/{pid}/cgroup').read_text().splitlines()
    except OSError:
        return None
    return next((line[3:] for line in lines if line.startswith('0::')), None)


def cgroup_pids(group):
    try:
        return [int(pid) for pid in (cgroup_dir(group) / 'cgroup.procs').read_text().split()]
    except (OSError, ValueError):
        return []


def cgroup_value(group, name, key=None):
    try:
        text = (cgroup_dir(group) / name).read_text()
    except OSError:
        return None
    try:
        if key is None:
            return int(text.split()[0])
        return next((int(value) for name_, value in (line.split() for line in text.splitlines())
                     if name_ == key), None)
    except (ValueError, IndexError):
        return None


def command_line(pid):
    try:
        raw = Path(f'/proc/{pid}/cmdline').read_bytes()
    except OSError:
        return '?'
    return raw.rstrip(b'\0').replace(b'\0', b' ').decode(errors='replace') or '?'


def holder_usage(holder):
    if not holder.get('cgroup'):
        return {'cpu_cores': None, 'mem_bytes': None}
    sample = holder.get('sample') or {}
    return {'cpu_cores': sample.get('cpu_cores') if gate_alive(holder) else None,
            'mem_bytes': cgroup_value(holder['cgroup'], 'memory.current')}


class Sampler:
    """Reads the group's CPU time and memory every interval while the suite runs."""

    def __init__(self, group, interval, report):
        import threading
        self.group, self.interval, self.report = group, interval, report
        self.last = (time.monotonic(), self.cpu_usec())
        self.peak_cores = None
        self.done = threading.Event()
        self.thread = threading.Thread(target=self._loop, daemon=True)
        self.thread.start()

    def cpu_usec(self):
        return cgroup_value(self.group, 'cpu.stat', 'usage_usec')

    def _sample(self):
        now, usage = time.monotonic(), self.cpu_usec()
        (then, before), self.last = self.last, (now, usage)
        if usage is None or before is None or now <= then:
            return None
        cores = (usage - before) / 1e6 / (now - then)
        self.peak_cores = max(cores, self.peak_cores or 0.0)
        return cores

    def _loop(self):
        while not self.done.wait(self.interval):
            cores = self._sample()
            self.report(cores, cgroup_value(self.group, 'memory.current'))

    def finish(self):
        self.done.set()
        self.thread.join()
        self._sample()
        return self.peak_cores


def _child_setup(fds):
    def setup():
        # Move the sources above the targets first, so no dup2 overwrites a later source.
        high = {target: fcntl.fcntl(source, fcntl.F_DUPFD, 10) for target, source in fds.items()}
        for target, source in high.items():
            os.dup2(source, target)
        signal.pthread_sigmask(signal.SIG_UNBLOCK, SIGNALS)
    return setup


def _raise_interrupted(signum, _frame):
    # Once only: a group's signal often comes twice (`uv run` forwards the one it got too),
    # and a second Interrupted would cut off the cleanup the first one started. A handler
    # rather than SIG_IGN, which the cleanup's own children would inherit.
    for sig in SIGNALS:
        signal.signal(sig, _already_interrupted)
    raise Interrupted(signum)


def _already_interrupted(_signum, _frame):
    pass


PR_SET_PDEATHSIG = 1


def _end_with_parent():
    """A preexec_fn: this child gets SIGTERM when the process that started it dies, also when
    that was killed and could stop nothing itself."""
    import ctypes  # only a gate that starts something needs it
    libc = ctypes.CDLL(None)
    return lambda: libc.prctl(PR_SET_PDEATHSIG, signal.SIGTERM)


def reclaim_leftovers(state, config):
    """Stop what holders whose gate is gone left in their group (session without one) once
    it has been seen for the grace period, and drop those holders. The first time a holder is
    seen that way stamps `leftover_since` on it; a holder whose gate runs is never touched."""
    now = time.time()
    holders = [*state['locks'].values(), *state['slots']]
    expired = {}
    for holder in holders:
        if gate_alive(holder):
            continue
        since = holder.get('leftover_since')
        if not is_number(since):
            holder['leftover_since'] = now
        elif now - since >= config['reclaim_grace_seconds']:
            expired[holder['id']] = holder
    for holder_id, holder in expired.items():
        group, sid = holder.get('cgroup'), holder.get('sid')
        pids = cgroup_pids(group) if group else session_pids(sid)
        processes = [{'pid': pid, 'command': command_line(pid)} for pid in pids]
        if group:
            end_group(group, None)
        else:
            end_session(sid, None)
        lock = next((fp for fp, h in state['locks'].items() if h['id'] == holder_id), None)
        record = {'time': now_iso(), 'agent': holder.get('agent'),
                  'command': holder.get('command'), 'cwd': holder.get('cwd'),
                  'fingerprint': holder.get('fingerprint'), 'cgroup': group, 'sid': sid,
                  'slot': any(h['id'] == holder_id for h in state['slots']), 'lock': lock,
                  'leftover_since': holder['leftover_since'], 'grace_seconds': config['reclaim_grace_seconds'],
                  'process_count': len(processes), 'processes': processes}
        state['reclaims'] = (state.get('reclaims') or [])[-(RECLAIM_HISTORY - 1):] + [record]
        warn(f"reclaimed the slot of {record['agent']} ({record['command']} in "
             f"{record['cwd']}): its gate was gone for "
             f"{fmt_seconds(now - holder['leftover_since'])}; stopped {len(processes)} "
             'process(es):\n' + '\n'.join(f"  {p['pid']} {p['command']}" for p in processes))
    state['locks'] = {k: v for k, v in state['locks'].items() if v['id'] not in expired}
    state['slots'] = [h for h in state['slots'] if h['id'] not in expired]


def reservation_of(holder, config):
    measured = holder.get('reservation')
    if isinstance(measured, dict) and is_number(measured.get('cpu_cores')) \
            and is_number(measured.get('mem_bytes')):
        return measured['cpu_cores'], measured['mem_bytes'], 'measured'
    return config['default_cores'], config['default_mem_gb'] * GIB, 'default'


def unused_reservation(holder, config):
    cpu, mem, _ = reservation_of(holder, config)
    usage = holder_usage(holder)
    return (cpu if usage['cpu_cores'] is None else max(0.0, cpu - usage['cpu_cores']),
            mem if usage['mem_bytes'] is None else max(0, mem - usage['mem_bytes']))


def update_brake(state, pressure, config, now):
    old = state.get('brake') if isinstance(state.get('brake'), dict) else {}
    io, cpu = pressure['io'], pressure['cpu']
    over = (io is not None and io > config['brake_io_high']) \
        or (cpu is not None and cpu > config['brake_cpu_high'])
    under = (io is None or io < config['brake_io_low']) \
        and (cpu is None or cpu < config['brake_cpu_low'])
    on = over or (bool(old.get('on')) and not under)
    since = old.get('since') if old.get('on') and on else (now if on else None)
    state['brake'] = {'on': on, 'since': since, 'io': io, 'cpu': cpu, 'time': now}
    return state['brake']


def host_view(state, config):
    now = time.time()
    unreadable = {'load': [], 'pressure': []}
    pressure = {}
    for name, what in (('io', 'disk'), ('cpu', 'CPU')):
        pressure[name] = read_pressure(name)
        if pressure[name] is None:
            path = proc_root() / 'pressure' / name
            unreadable['pressure'].append(str(path))
            warn_once(f'cannot read {path}: the brake ignores {what} wait')
    cores = idle = None
    times = read_cpu_times()
    if times is not None:
        window = [w for w in state.get('host_cpu') or []
                  if isinstance(w, list) and len(w) == 3 and all(is_number(v) for v in w)
                  and 0 <= now - w[0] < 3 * CPU_WINDOW_SECONDS]
        if not window:
            window = [[now, times[1], times[2]]]
            time.sleep(0.25)
            times = read_cpu_times() or times
            now = time.time()
        elif now - window[-1][0] >= CPU_WINDOW_SECONDS:
            window = [window[-1], [now, times[1], times[2]]]
        state['host_cpu'] = window
        cores, total, idle_ticks = times
        base = window[0]
        if total > base[1] and idle_ticks >= base[2]:
            idle = (idle_ticks - base[2]) / (total - base[1])
        else:
            idle = idle_ticks / total
    mem = read_mem_available()
    floor = min(config['min_slots'], config['max_slots'])
    for path, value in ((proc_root() / 'stat', times), (proc_root() / 'meminfo', mem)):
        if value is None:
            unreadable['load'].append(str(path))
            warn_once(f'cannot read {path}: queued suites start only while fewer than '
                      f'{floor} run')
    return {'cores': cores, 'cpu_idle': None if idle is None else round(idle, 4),
            'cpu_free_cores': None if idle is None else cores * idle,
            'mem_available_bytes': mem, 'pressure': pressure,
            'brake': update_brake(state, pressure, config, now), 'unreadable': unreadable}


def fmt_num(value):
    return f'{value:.2f}'.rstrip('0').rstrip('.')


def brake_reason(host, config):
    pressure = host['pressure']
    marks = (('disk wait', pressure['io'], config['brake_io_high'], config['brake_io_low']),
             ('CPU wait', pressure['cpu'], config['brake_cpu_high'], config['brake_cpu_low']))
    over = [f'{name} {fmt_num(value)}%, above {fmt_num(high)}%'
            for name, value, high, _ in marks if value is not None and value > high]
    if over:
        return 'brake on: ' + '; '.join(over)
    now = ', '.join(f'{name} {"?" if value is None else fmt_num(value)}%'
                    for name, value, _, _ in marks)
    return ('brake on until ' + ' and '.join(f'{name} < {fmt_num(low)}%'
                                             for name, _, _, low in marks) + f' (now {now})')


def admission(config, running, candidate, host):
    """(admit, reason why not) for the first suite in the queue.

    running: (cores, bytes) of unused reservation per running suite; candidate: (cores, bytes)
    it reserves; host: from host_view. The cap comes first, then the floor (below it nothing
    else is checked), then the brake, then whether the reservation fits.
    """
    count, cap = len(running), config['max_slots']
    if count >= cap:
        return False, f'host cap reached: {count}/{cap} suites running'
    if count < min(config['min_slots'], cap):
        return True, None
    return host_fit(config, running, candidate, host)


def host_fit(config, running, candidate, host):
    if host['unreadable']['load']:
        return False, 'host data unreadable: ' + ', '.join(host['unreadable']['load'])
    if host['brake']['on']:
        return False, brake_reason(host, config)
    cpu_left = host['cpu_free_cores'] - sum(cpu for cpu, _ in running)
    mem_left = (host['mem_available_bytes'] - sum(mem for _, mem in running)
                - config['mem_reserve_gb'] * GIB)
    short = []
    if cpu_left < candidate[0]:
        short.append(f'not enough CPU: needs {fmt_num(candidate[0])} cores, '
                     f'{fmt_num(cpu_left)} available')
    if mem_left < candidate[1]:
        short.append(f'not enough memory: needs {fmt_num(candidate[1] / GIB)} GiB, '
                     f'{fmt_num(mem_left / GIB)} GiB available')
    return not short, '; '.join(short) or None
