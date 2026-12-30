"""Deciding whether a waiting suite can run on another host, and running it there."""

import os
import re
import shlex
import signal
import sys
import tempfile
import time
from pathlib import Path

from .common import (
    SIGNALS, TIMEOUT_EXIT, fmt_seconds, glob_match, ignored_files, rel_cwd, repo_root, warn)
from .config import (
    LOCAL_ONLY_KEY, include_patterns, load_config, load_registry, remote_needs, silence_limit)
from .fingerprint import (
    ENV_DOCKERFILE, _fill_index, _index_entries, content_tree, local_only_reason,
    suite_container_enabled, suite_scope)
from .host import brake_reason, fmt_num, gate_alive, reservation_of, update_brake
from .parser import EnvScan
from .remote_common import CONTAINER_STARTED, REMOTE_TOOLS, RemoteLost, remote_cache, sent_files
from .remote_container import ContainerEnvironmentFault, ContainerRuns, RemoteHost
from .remote_legacy import (
    ADMIN_ACCOUNT, LegacyRuns, clear_gap, current_gap, failed_checks, gap_reason, needs_fingerprint,
    owning_project, prepare_tools, record_gap, unprepared_no_sync)
from .shell import required_absolute_paths
from .storage import UNCONFIRMED, with_state


class Offload(ContainerRuns, LegacyRuns):
    """Choosing, claiming and using another host for a Gate that would have to wait here."""

    def try_offload(self):
        hosts = self.config['hosts']
        self.offload_reasons = reasons = {}
        if not self.offload or not hosts:
            return None
        blocked = self.offload_blocked()
        for entry in hosts:
            try:
                why = blocked or self.host_blocked(entry) or self.try_host(entry)
            except ContainerEnvironmentFault as exc:
                self.fallback_environment(exc)
                break
            if why is None:
                return True
            reasons[entry['host']] = why

        def note(state):
            for waiter in state['waiters']:
                if waiter['id'] == self.me['id']:
                    waiter['remote'] = reasons
        with_state(note)
        return None

    def place_unqueued(self):
        self.config = load_config()
        if not self.offload or not self.config['hosts']:
            return

        def busy(state):
            queued = sum(1 for w in state['waiters'] if w.get('kind') == 'slot')
            if queued:
                return f'{queued} suite(s) queued'
            admit, reason = self.can_start(state, {})
            return None if admit else reason
        why = with_state(busy)
        if why is None or self.try_offload() or self.environment_fault:
            return
        warn(f'this host is busy ({why}) and no other host is usable, so it runs here at once: '
             + '; '.join(f'not on {host}: {reason}'
                         for host, reason in self.offload_reasons.items()))

    def local_only(self, root, registry, paths_from=None):
        return local_only_reason(root, self.cwd, self.argv, registry,
            tests=self.extra.get('selected_tests') if self.template else None,
            check='check_fingerprint' in self.extra, paths_from=paths_from)

    def host_blocked(self, entry):
        if not entry.get(LOCAL_ONLY_KEY):
            return None
        root = repo_root(self.cwd)
        local = self.local_only(root, load_registry(self.cwd) or {},
                                (entry[LOCAL_ONLY_KEY], 'its hosts entry in the config'))
        return f'that host cannot run it: {local}' if local else None

    def offload_blocked(self):
        root = repo_root(self.cwd)
        if root is None:
            return 'not in a Git work tree'
        registry = load_registry(self.cwd) or {}
        local = self.local_only(root, registry)
        if local:
            return f'it stays on this host: {local}'
        ignored = ignored_files(root, include_patterns(registry))
        if ignored:
            return ('its fingerprint takes in git-ignored files (fingerprint_include: '
                    + ', '.join(ignored[:3]) + (', ...' if len(ignored) > 3 else '')
                    + '), which are never sent to another host')
        rel = rel_cwd(root, self.cwd)
        if suite_container_enabled(registry, rel) and os.path.lexists(root / ENV_DOCKERFILE):
            return None
        why = self.python_versions(root)
        if why:
            return why
        command = self.argv[0] if len(self.argv) == 1 else shlex.join(self.argv)
        other = unprepared_no_sync(command, rel, owning_project(self.uv_versions, rel), self.uv_versions)
        if other is not None:
            return (f'its uv run --no-sync works in the uv project {other}, which another host '
                    'would not have prepared')
        return None

    def try_host(self, entry):
        """Claim entry's host for this run and get the content there ready; why not, or
        None once it is claimed (self.remote set) and ready to run."""
        host = entry['host']
        root = repo_root(self.cwd)
        rel = rel_cwd(root, self.cwd)
        registry = load_registry(self.cwd) or {}
        use_container = suite_container_enabled(registry, rel) and os.path.lexists(root / ENV_DOCKERFILE)
        cache = remote_cache(root)
        needs = [] if use_container else remote_needs(registry, rel)
        fingerprint = needs_fingerprint(needs, entry)
        if not use_container:
            gap = current_gap(host, root, rel, fingerprint, self.config)
            if gap:
                return gap_reason(gap, self.config)
        self.remote_gap = None

        def busy(state):
            if any(c.get('host') == host and gate_alive(c)
                   for c in state.get('remote_cleaning', [])):
                return 'clean-remote is removing old caches there'
            there = [h for h in state['remote'] if h.get('host') == host]
            if any(h.get('cache') == cache and h.get('phase') == UNCONFIRMED for h in there):
                return ('an earlier run of this work tree there is not confirmed ended yet, '
                        'so its cache is not used')
            if len(there) >= entry['max_runs']:
                return (f"its limit is reached ({len(there)}/{entry['max_runs']} suite(s) "
                        'from this host running there)')
            if any(h.get('cache') == cache for h in there):
                return 'another run of this work tree is using its cache there'
            return None
        self.confirm_ended(entry)
        why = with_state(busy)
        if why:
            return why
        remote = RemoteHost(entry, cache, self.config, self.me['id'])
        # Only host transport tools are needed for a container suite.
        uv = ['uv', 'tee', 'grep'] if owning_project(self.uv_versions, rel) else []
        tools = [] if use_container else [*prepare_tools(self.cwd), *uv]
        seen = remote.probe([n['check'] for n in needs], [*REMOTE_TOOLS, *tools],
                            paths=() if use_container else required_absolute_paths(self.argv))
        if isinstance(seen, str):
            return seen
        if seen['uid'] is None or (use_container and seen['gid'] is None):
            return 'cannot read the uid or gid of its login account'
        if seen['uid'] == 0:
            return ADMIN_ACCOUNT

        def brake(state):
            # The same marks as here, its brake state kept per host in the shared state.
            on = update_brake(state.setdefault('remote_hosts', {}).setdefault(host, {}),
                              seen['pressure'], self.config, time.time())['on']
            return brake_reason({'pressure': seen['pressure']}, self.config) if on else None
        why = with_state(brake)
        if why:
            return why
        failed = [needs[i] for i in seen['failed_at']]
        lacking = [i for i in seen['failed_at'] if not needs[i]['install']]
        if lacking:
            missing = 'the project check failed: ' + failed_checks(seen, needs, lacking)
            return gap_reason(record_gap(host, root, rel, missing, fingerprint, self.config), self.config)
        # A tool the preparation needs there (bun, uv) may be what a failing need's install
        # puts there: it is looked for again after the installs. Without any install, or
        # when sending the files itself needs it (REMOTE_TOOLS), it rules the host out.
        if seen['missing'] and (not failed or any(t in REMOTE_TOOLS for t in seen['missing'])):
            return 'missing ' + ', '.join(seen['missing'])
        if seen['missing_paths']:
            return 'missing absolute path(s): ' + shlex.join(seen['missing_paths'])

        def claim(state):
            why = busy(state)
            if why:
                return why
            state['remote'].append(self._holder(host=host, cache=cache, phase='preparing'))
            return None
        why = with_state(claim)
        if why:
            return why
        self.remote, self.remote_root = remote, root
        if use_container:
            remote.container_account = (seen['uid'], seen['gid'])
            remote.container_cpus = reservation_of(self.me, self.config)[0]
        why = self.prepare_remote(rel, failed, needs, seen['missing'])
        if why:
            self.drop_remote()
            warn(f'not running on {host}: {why}')
            if self.remote_gap:
                return gap_reason(record_gap(host, root, rel, self.remote_gap, fingerprint,
                                             self.config), self.config)
            return why
        if not use_container:
            clear_gap(host, root, rel, self.config)
        self.remote_where = (host, root, rel, fingerprint)

        def running(state):
            state['waiters'] = [w for w in state['waiters'] if w['id'] != self.me['id']]
            for holder in state['remote']:
                if holder['id'] == self.me['id'] and holder.get('phase') != UNCONFIRMED:
                    holder.update(phase='running', since=time.time())
        with_state(running)
        warn(f'this host makes the suite wait, so it runs on {host} instead '
             f'(cache ~/{cache}); its output follows')
        return None

    def confirm_ended(self, entry):
        host = entry['host']
        owner = {k: self.me[k] for k in ('id', 'pid', 'start')}

        def ours(h, cache=None):
            return (h.get('host') == host and h.get('phase') == UNCONFIRMED
                    and (cache is None or h.get('cache') == cache))

        def take(state):
            caches = set()
            for holder in filter(ours, state['remote']):
                other = holder.get('confirming')
                if other and other['id'] != owner['id'] and gate_alive(other):
                    continue
                holder['confirming'] = owner
                caches.add(holder['cache'])
            return sorted(caches)
        for cache in with_state(take):
            remote = RemoteHost(entry, cache, self.config, self.me['id'])
            remote.live = True
            ended = remote.stop() is None

            def change(state, cache=cache, ended=ended):
                mine = [h for h in state['remote'] if ours(h, cache)
                        and (h.get('confirming') or {}).get('id') == owner['id']]
                if ended:
                    state['remote'] = [h for h in state['remote'] if h not in mine]
                for holder in mine:
                    holder.pop('confirming', None)
            with_state(change)
            if ended:
                warn(f'an earlier run on {host} (cache ~/{cache}) is confirmed ended')

    def prepare_remote(self, rel, installs=(), needs=(), tools=()):
        remote, root = self.remote, self.remote_root
        registry = load_registry(self.cwd) or {}
        tree = content_tree(root)
        # A scoped fingerprint (a registered suite with depends_on) says which changes count.
        self.remote_scope = suite_scope(root, registry, rel, self.argv)
        if self.remote_scope is not None:
            with tempfile.TemporaryDirectory(prefix='suite-gate-') as tmp:
                env = _fill_index(root, Path(tmp) / 'index', include_patterns(registry))
                self.remote_entries = self.scoped(_index_entries(root, env))
        files = sent_files(root)
        warn(f'sending {len(files)} file(s) to {remote.host}')
        why = remote.sync(root, files)
        if why:
            return f'sending the files failed: {why}'
        there = remote.tree(clean=True)
        if there != tree:
            return (f'the content there differs from this work tree after sending it ({there})'
                    if not re.fullmatch(r'[0-9a-f]+', there) else
                    f'the content there differs from this work tree after sending it '
                    f'(tree {there[:12]} there, {tree[:12]} here)')
        if remote.container_account:
            self.remote_tree = tree
            return self.prepare_environment()
        return self.prepare_directory(root, registry, rel, tree, installs, needs, tools)

    def drop_remote(self):
        remote = self.remote
        if remote is None:
            return
        old_mask = signal.pthread_sigmask(signal.SIG_BLOCK, SIGNALS)
        try:
            why = remote.stop()
            if why:
                warn(f'could not end the run on {remote.host} ({why}): until a later gate '
                     'confirms it ended there, that host is not used for this work tree')
                self.leave_claim()
            remote.hang_up()

            def change(state):
                def mine(h):
                    return h['id'] == self.me['id'] and h.get('phase') != UNCONFIRMED
                if why:
                    for holder in filter(mine, state['remote']):
                        holder.update(phase=UNCONFIRMED, since=time.time())
                else:
                    state['remote'] = [h for h in state['remote'] if not mine(h)]
            with_state(change)
        finally:
            self.remote = None
            signal.pthread_sigmask(signal.SIG_SETMASK, old_mask)

    def scoped(self, entries):
        return sorted(e for e in entries
                      if any(glob_match(e.split('\t', 1)[1], p) for p in self.remote_scope))

    def remote_changed(self):
        if self.remote is None:
            return False
        if self.remote_scope is None:
            there = self.remote.tree()
            same = there == self.remote_tree
        else:
            there = self.remote.tree(entries=True)
            same = not isinstance(there, str) and self.scoped(there[1]) == self.remote_entries
            there = there if isinstance(there, str) else there[0]
        if same:
            return False
        warn(f'the content on {self.remote.host} changed during the run ({there[:40]})')
        return True

    def _run_remote(self, argv, cwd, tail, scan, limit, source, command):
        remote, silence = self.remote, silence_limit()
        rel = rel_cwd(self.remote_root, cwd)
        old_mask = signal.pthread_sigmask(signal.SIG_BLOCK, SIGNALS)
        try:
            if remote.environment:
                why = remote.start(rel, command, limit, silence, container=True)
            else:
                why = remote.start(rel, shlex.join(argv), limit, silence)
        finally:
            signal.pthread_sigmask(signal.SIG_SETMASK, old_mask)
        if why:
            if remote.environment:
                raise ContainerEnvironmentFault('startup', why, remote.environment['envversion'])
            raise RemoteLost(f'could not start the suite on {remote.host}: {why}')
        outs = {'out': sys.stdout.buffer, 'err': sys.stderr.buffer}
        self.env_scan = scan_env = EnvScan()

        marker = (CONTAINER_STARTED + '\n').encode() if remote.environment else b''
        prefix = b''

        def consume(key, chunk):
            nonlocal marker, prefix
            if key == 'out' and marker:
                prefix += chunk
                if len(prefix) < len(marker) and marker.startswith(prefix):
                    return
                chunk = prefix.removeprefix(marker)
                marker = prefix = b''
                if not chunk:
                    return
            scan_env.add(key, chunk)
            tail.add(chunk)
            if scan:
                scan.add(key, chunk)
            outs[key].write(chunk)
            outs[key].flush()

        def attached(child):
            self.child = child
            self.set_session(child.pid, None)
        result = remote.follow(remote.jobs, consume, attached)
        kind, ran = result[0], result[-1]
        ran = float(ran) if ran.isdigit() else None
        if kind == 'startup':
            detail = ' '.join(result[1:-1])
            raise ContainerEnvironmentFault('startup', f'container did not start ({detail})',
                                            remote.environment['envversion'])
        if kind == 'exit' and len(result) == 3 and result[1].isdigit():
            return int(result[1])
        if kind == 'memory':
            warn(f'the suite used more than {fmt_num(remote.mem_gb)} GiB on {remote.host} and '
                 'was stopped there: it counts as failed')
            return 128 + signal.SIGKILL
        if kind == 'limit':
            warn(f'TIMED OUT: still running on {remote.host} after its {fmt_seconds(limit)} '
                 f'limit ({source}); stopped there with every process it started')
            self.timed_out = {'limit_s': round(limit, 1), 'limit_source': source}
            return TIMEOUT_EXIT
        if kind == 'silence':
            reason = f'no output for {fmt_seconds(silence)}'
            warn(f'TIMED OUT on {remote.host}: {reason}; stopped there with every process it '
                 'started')
            self.timed_out = {'limit_s': ran, 'limit_source': reason, 'reason': reason}
            return TIMEOUT_EXIT
        raise RemoteLost(f'the job on {remote.host} was stopped there ({kind}): '
                         + ('its watchdog got no heartbeat from this gate for '
                            f'{fmt_seconds(remote.lost)}' if kind == 'lost' else 'no exit code'))
