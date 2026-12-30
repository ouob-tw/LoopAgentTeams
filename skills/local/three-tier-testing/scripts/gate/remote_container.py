"""Runs on another host inside the project's container environment."""

import collections
import json
import os
import re
import shlex
import signal
import subprocess
import tempfile
import time
import uuid
from datetime import datetime, timezone
from pathlib import Path

from .common import GIB, SIGNALS, agent_name, now_iso, project_root, warn
from .config import load_config
from .fingerprint import environment_version
from .host import gate_alive, proc_stat
from .remote_common import CONTAINER_STARTED, HostConnection, REMOTE_CACHE, RemoteLost, follow_step
from .storage import (
    ENVIRONMENT_FAULTS, ENV_NOTICE_TIMEOUT, append_record, notice_lock, notice_status,
    settle_notice, start_notice, with_state)


class ContainerEnvironmentFault(Exception):
    def __init__(self, stage, summary, envversion=None):
        super().__init__(summary)
        self.stage, self.envversion = stage, envversion


def environment_controller(project, worktree, agent):
    state = Path(os.environ.get('XDG_STATE_HOME') or Path.home() / '.local/state')
    controllers, assigned, owns_worktree, worktree_assignments = set(), set(), set(), set()
    for path in (state / 'lat2/sessions').glob('*.json'):
        try:
            session = json.loads(path.read_text())
            if session.get('version') != 2 or session.get('status') != 'active':
                continue
            owner, workspace = session['agent'], Path(session['workspace']).resolve()
            if not isinstance(owner, str) or not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9_.-]*', owner):
                continue
            if workspace != project and project_root(workspace) != project:
                continue
            controllers.add(owner)
            if workspace == worktree:
                owns_worktree.add(owner)
            ledger_path = session.get('ledger')
            if ledger_path:
                ledger_path = Path(ledger_path).resolve()
                if not ledger_path.is_relative_to(workspace / '.lat/v2/ledgers'):
                    continue
                ledger = json.loads(ledger_path.read_text())
                for row in ledger.get('items', []):
                    if not isinstance(row, dict) or row.get('agent') not in agent \
                            or row.get('status') not in ('assigned', 'in_progress'):
                        continue
                    assigned.add(owner)
                    path = row.get('worktree')
                    if isinstance(path, str) and Path(path).resolve() == worktree:
                        worktree_assignments.add(owner)
        except (OSError, ValueError, KeyError, TypeError, AttributeError):
            continue
    matches = worktree_assignments or owns_worktree or assigned or controllers
    return next(iter(matches)) if len(matches) == 1 else None


def notice_delivered(to, receipt):
    targets = {to, to.rsplit('-', 1)[-1]}
    delivered = receipt['delivered_to']
    if not isinstance(delivered, list) or not all(isinstance(name, str) for name in delivered):
        raise ValueError('invalid HCOM delivery receipt')
    return any(target in targets for target in delivered)


def recover_environment_notice(sender, attempt):
    after = datetime.fromtimestamp(attempt['started'], timezone.utc).isoformat()
    logs = subprocess.run(['hcom', 'events', '--type', 'message', '--from', attempt['sender'],
                           '--after', after, '--last', '100', '--full', '--name', sender],
                          capture_output=True, text=True, timeout=ENV_NOTICE_TIMEOUT, check=True)
    records = [json.loads(line) for line in logs.stdout.splitlines()]
    for record in records:
        if record.get('data', {}).get('text') == attempt['text'] \
                and notice_delivered(attempt['to'], record['data']):
            return datetime.fromisoformat(record['ts']).timestamp()
    if len(records) >= 100 or any(r.get('truncated') for r in records):
        raise ValueError('HCOM event history is incomplete')
    return None


def notify_environment_fault(event, message):
    sender = os.environ.get('HCOM_INSTANCE_NAME')
    if not sender:
        return
    sender_names = {sender, sender.rsplit('-', 1)[-1], agent_name()}
    controller = environment_controller(Path(event['project']), Path(event['worktree']), sender_names)
    if not controller or controller in sender_names:
        return
    key = json.dumps([event['project'], event['envversion']])

    # Serialize notification I/O separately from admission and reconcile an uncertain receipt
    # before retrying. Only confirmed deliveries enter the 24-hour quiet window.
    with notice_lock():
        sent, pending = notice_status(key)
        if sent:
            return
        if pending:
            try:
                delivered_at = recover_environment_notice(sender, pending)
            except (OSError, subprocess.SubprocessError, ValueError, KeyError, TypeError, AttributeError) as exc:
                warn(f'could not verify the prior environment notice ({type(exc).__name__})')
                return
            settle_notice(key, delivered_at)
            if delivered_at is not None:
                return
        attempt = {'started': time.time(), 'sender': sender.rsplit('-', 1)[-1], 'to': controller,
                   'text': f"{message}\nEvent {event['id']}"}
        start_notice(key, attempt)
        try:
            done = subprocess.run(['hcom', 'send', '@' + controller, '--intent', 'inform',
                                   '--name', sender, '--json', '--', attempt['text']],
                                  capture_output=True, text=True, timeout=ENV_NOTICE_TIMEOUT)
        except OSError as exc:
            settle_notice(key)
            warn(f'could not launch HCOM ({type(exc).__name__})')
            return
        except subprocess.TimeoutExpired:
            warn('could not confirm delivery of the environment notice (HCOM timed out)')
            return
        if done.returncode:
            settle_notice(key)
            warn(f'could not send the environment notice (HCOM exit {done.returncode})')
            return
        try:
            delivered = notice_delivered(controller, json.loads(done.stdout))
        except (ValueError, KeyError, TypeError):
            warn('could not confirm delivery of the environment notice (invalid HCOM receipt)')
            return
        settle_notice(key, time.time() if delivered else None)
        if not delivered:
            warn('HCOM did not deliver the environment notice to the controller')


REMOTE_ENV_USED = '.cache/suite-gate/env-used'
REMOTE_ENV_LOCKS = '.cache/suite-gate/env-build'
REMOTE_ENV_RETENTION_SECONDS = 14 * 24 * 60 * 60
ENVIRONMENT_STAMP = 'environment-stamp '
ENVIRONMENT_LABELS = 'environment-labels '
ENVIRONMENT_LABEL_FORMAT = '{{index .Config.Labels "suitegate.project"}}/{{index .Config.Labels "suitegate.envversion"}}'
# Compare mtime to the receiving host's clock for both discovery and the locked recheck.
EXPIRED_ENVIRONMENT_TEST = r'''
expired_environment() {
  [ -f "$1" ] && [ ! -L "$1" ] || return 1
  used=$(stat -c %Y -- "$1" 2>/dev/null) || return 1
  now=$(date +%s) || return 1
  [ "$((now - used))" -gt @RETENTION@ ]
}
'''.replace('@RETENTION@', str(REMOTE_ENV_RETENTION_SECONDS))


def environment_stamps_script():
    return ('(\n'
            f'U="$HOME"/{shlex.quote(REMOTE_ENV_USED)}\n'
            '[ -d "$U" ] && [ "$(id -u)" -gt 0 ] || exit 0\n'
            + EXPIRED_ENVIRONMENT_TEST
            + 'for stamp in "$U"/* "$U"/.[!.]* "$U"/..?*; do\n'
              '  [ -f "$stamp" ] && [ ! -L "$stamp" ] || continue\n'
              '  age=fresh; expired_environment "$stamp" && age=expired\n'
              f'  printf "{ENVIRONMENT_STAMP}%s %s\\n" "$age" "${{stamp##*/}}"\n'
              'done\n)\n')


def environment_spec(root, project, context):
    """Take a snapshot of the build context and describe the image it builds."""
    version = environment_version(root, context=context)
    if version is None:
        return None
    return {'project': project, 'envversion': version,
            'image': environment_image(project, version)}


def environment_image(project, version):
    # Docker repository components only allow lowercase letters and restricted separators.
    image_project = project.lower()
    if not re.fullmatch(r'[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*', image_project):
        image_project = re.sub(r'[^a-z0-9]+', '-', image_project).strip('-') or 'project'
    return f'suite-gate-env/{image_project}:{version}'


def environment_stamp_key(image):
    return image.removeprefix('suite-gate-env/').replace(':', '-')


class RemoteHost(HostConnection):
    """A host connection that also builds, runs and expires container test environments."""

    def upkeep_script(self):
        return environment_stamps_script()

    def upkeep(self, output):
        self.clean_environments(output)

    def sync_environment(self, context, limit):
        if limit <= 0:
            return 'image preparation timed out'
        started = time.monotonic()
        code, _, err = self.script('rm -rf "$C/env-context"\n', timeout=min(self.connect + 30, limit))
        if code:
            return f'could not reset build context: {err.strip() or code}'
        left = limit - (time.monotonic() - started)
        if left <= 0:
            return 'image preparation timed out'
        rsh = shlex.join(self.ssh_argv()[:-2])
        try:
            done = subprocess.run(['rsync', '-a', '-e', rsh, f'{context}/',
                                   f'{self.host}:{self.cache}/env-context/'],
                                  capture_output=True, text=True, timeout=left)
        except (OSError, subprocess.TimeoutExpired) as exc:
            return f'could not send build context: {exc}'
        if done.returncode:
            return f'could not send build context: {done.stderr.strip() or done.returncode}'
        return None

    def clean_environments(self, output):
        groups = collections.defaultdict(dict)
        for line in output.splitlines():
            if not line.startswith(ENVIRONMENT_STAMP):
                continue
            age, _, stamp = line.removeprefix(ENVIRONMENT_STAMP).partition(' ')
            project, _, version = stamp.rpartition('-')
            if project in ('', '.', '..') or '/' in project or not re.fullmatch(r'[0-9a-f]{12}', version):
                continue
            image = environment_image(project, version)
            groups[image][stamp] = age == 'expired'
        scheduled = [(image, environment_stamp_key(image), stamps)
                     for image, stamps in sorted(groups.items())
                     if set(stamps) != {environment_stamp_key(image)} or all(stamps.values())]
        if not scheduled:
            return
        # Older gates used the raw project name in both the stamp and the labels. Resolve
        # labels with the same normalization as the builder, then verify them under lock.
        expired = [image for image, _, stamps in scheduled if all(stamps.values())]
        labels = self.environment_image_labels(expired)
        shell = (f'U="$HOME"/{shlex.quote(REMOTE_ENV_USED)}\n'
                 f'L="$HOME"/{shlex.quote(REMOTE_ENV_LOCKS)}\n'
                 '[ "$(id -u)" -gt 0 ] || exit 0\n'
                 'mkdir -p "$L" || exit 1\n'
                 + f'F={shlex.quote(ENVIRONMENT_LABEL_FORMAT)}\n'
                 + EXPIRED_ENVIRONMENT_TEST + r'''
remove_environment() (
  key=$1 image=$2 expected=$3
  shift 3
  flock -xn 9 || exit 0
  canonical="$U/$key"
  newest=
  for name in "$key" "$@"; do
    stamp="$U/$name"
    [ ! -L "$stamp" ] || exit 0
    [ -f "$stamp" ] || continue
    if [ -z "$newest" ] || [ "$stamp" -nt "$newest" ]; then newest=$stamp; fi
  done
  [ -n "$newest" ] || exit 0
  if [ "$newest" != "$canonical" ]; then touch -r "$newest" -- "$canonical" || exit 0; fi
  for alias; do rm -f -- "$U/$alias" || exit 0; done
  [ -n "$expected" ] && expired_environment "$canonical" || exit 0
  labels=$(docker image inspect --format "$F" "$image" 2>/dev/null) || exit 0
  [ "$labels" = "$expected" ] || exit 0
  containers=$(docker ps --filter "ancestor=$image" --quiet) || exit 0
  [ -z "$containers" ] || exit 0
  docker image rm --no-prune "$image" >/dev/null || exit 0
  rm -f -- "$canonical"
  printf 'removed unused environment image %s\n' "$image"
) 9>>"$L/$1"
''')
        commands = []
        for image, key, stamps in scheduled:
            aliases = sorted(set(stamps) - {key})
            if aliases or image in labels:
                commands.append(shlex.join(['remove_environment', key, image, labels.get(image, ''), *aliases]))
        if commands:
            self.environment_maintenance(shell + '\n'.join(commands) + '\n')

    def environment_image_labels(self, images):
        if not images:
            return {}
        shell = (f'F={shlex.quote(ENVIRONMENT_LABEL_FORMAT)}\n'
                 '[ "$(id -u)" -gt 0 ] && command -v docker >/dev/null 2>&1 || exit 0\n'
                 'for image do\n'
                 '  labels=$(docker image inspect --format "$F" "$image" 2>/dev/null) || continue\n'
                 f'  printf "{ENVIRONMENT_LABELS}%s %s\\n" "$image" "$labels"\n'
                 'done\n')
        command = shlex.join(['sh', '-c', shell, 'suite-gate', *images])
        output = self.environment_maintenance(command)
        found = {}
        for line in output.splitlines():
            if not line.startswith(ENVIRONMENT_LABELS):
                continue
            image, _, labels = line.removeprefix(ENVIRONMENT_LABELS).partition(' ')
            project, _, version = labels.rpartition('/')
            if (image in images and project and '/' not in project
                    and re.fullmatch(r'[0-9a-f]{12}', version)
                    and environment_image(project, version) == image):
                found[image] = labels
        return found

    def environment_maintenance(self, shell):
        code, out, _ = self.script('timeout 20 sh -c ' + shlex.quote(shell) + '\n',
                                   timeout=self.connect + 25)
        for line in out.splitlines():
            if line.startswith('removed unused environment image '):
                warn(f'[{self.host}] {line}')
        if code:
            warn(f'[{self.host}] environment image cleanup did not finish (exit {code})')
        return out

    def environment_lock(self, spec, shared=False):
        marker = shlex.quote(environment_stamp_key(spec['image']))
        code = 125 if shared else 1
        return (f'L="$HOME"/{shlex.quote(REMOTE_ENV_LOCKS)}\n'
                f'mkdir -p "$L" || exit {code}\n'
                f'exec 9>>"$L"/{marker} || exit {code}\n'
                f'flock {"-s" if shared else "-x"} 9 || exit {code}\n')

    def mark_environment_used(self, spec, code):
        marker = shlex.quote(environment_stamp_key(spec['image']))
        return (f'U="$HOME"/{shlex.quote(REMOTE_ENV_USED)}\n'
                f'mkdir -p "$U" && [ ! -L "$U"/{marker} ] && touch "$U"/{marker} || exit {code}\n')

    def build_command(self, spec):
        q = shlex.quote
        project, version = spec['project'], spec['envversion']
        image = q(spec['image'])
        return (f'C="$HOME"/{q(self.cache)}\n'
                + self.environment_lock(spec) +
                f'if docker image inspect {image} >/dev/null 2>&1; then\n'
                f'  echo "suite-gate: reusing environment {version}"\n'
                'else\n'
                f'  docker build --label {q("suitegate.project=" + project)} '
                f'--label suitegate.envversion={version} -t {image} "$C/env-context" || exit $?\n'
                'fi\n'
                + self.mark_environment_used(spec, 1) + 'rm -rf "$C/env-context"\n')

    def container_command(self, name, rel, command):
        q = shlex.quote
        uid, gid = self.container_account
        spec = self.environment
        # Pass the host home as an argument to the check without exporting the host environment.
        check = ('test ! -e "$1" && test ! -e "$HOME/.ssh" && '
                 'test ! -e "$HOME/.config" && test ! -e "$HOME/.claude" && '
                 'test ! -e "$HOME/.claude.json" && test ! -e "$HOME/.codex" && '
                 'test ! -e "$HOME/.gemini" && test ! -e "$HOME/.hcom" && '
                 'test ! -e /var/run/docker.sock && test ! -e /run/docker.sock || '
                 '{ echo "suite-gate: container isolation check failed" >&2; exit 125; }\n'
                 'mkdir -p "$HOME" || exit 125\n'
                 f'printf "%s\\n" {CONTAINER_STARTED}\n'
                 'exec /bin/sh -c "$2"')
        mem = int(self.mem_gb * GIB)
        updates = (self.environment_lock(spec, shared=True) + self.mark_environment_used(spec, 125)
                   + 'exec 9>&-\n')
        return (f'C="$HOME"/{q(self.cache)}\n' + updates
                + f'exec docker run --rm --init --name suite-gate-{name} --user {uid}:{gid} '
                '--env HOME=/tmp/suite-gate-home --tmpfs /tmp:exec,nosuid,nodev '
                '--mount "type=bind,source=$C/tree,target=/work" --cap-drop ALL '
                '--security-opt no-new-privileges --pids-limit 2048 '
                '--ulimit core=0:0 '
                f'--memory={mem} --memory-swap={mem} --cpus={self.container_cpus:g} '
                f'--network bridge --workdir {q("/work" if rel == "." else "/work/" + rel)} '
                f'--entrypoint /bin/sh {q(spec["image"])} -c {q(check)} suite-gate "$HOME" {q(command)}')


class ContainerRuns:
    """The container side of an offloaded Gate: its image, and falling back to this host."""

    def prepare_environment(self):
        remote, root = self.remote, self.remote_root
        started = time.monotonic()
        with tempfile.TemporaryDirectory(prefix='suite-gate-env-') as temporary:
            context = Path(temporary) / 'context'
            try:
                spec = environment_spec(root, project_root(root).name, context)
                if spec is None:
                    raise ValueError('Dockerfile disappeared during preparation')
            except ValueError as exc:
                raise ContainerEnvironmentFault('description', str(exc)) from None
            version = spec['envversion']
            remaining = remote.prepare_limit - (time.monotonic() - started)
            why = remote.sync_environment(context, remaining)
            if why:
                raise ContainerEnvironmentFault('context', why, version)
        remaining = remote.prepare_limit - (time.monotonic() - started)
        if remaining <= 0:
            raise ContainerEnvironmentFault('build', 'image preparation timed out', version)
        why = remote.start('.', remote.build_command(spec), remaining, remaining)
        if why:
            raise ContainerEnvironmentFault('build', f'could not start image build: {why}', version)
        try:
            result, _ = follow_step(remote, f'[{remote.host} environment] ')
        except RemoteLost as exc:
            raise ContainerEnvironmentFault('build', f'image build was cut off: {exc}', version) from None
        stopped = remote.stop()
        if stopped:
            raise ContainerEnvironmentFault('build', f'could not stop image build: {stopped}', version)
        if result[0] in ('limit', 'silence'):
            raise ContainerEnvironmentFault('build', f'image build timed out ({result[0]})', version)
        if result[0] != 'exit' or result[1:2] != ['0']:
            detail = ' '.join(result[:2]) if result[0] == 'exit' else result[0]
            raise ContainerEnvironmentFault('build', f'image build failed ({detail})', version)
        remote.environment = spec
        return None

    def fallback_environment(self, fault):
        event = {'id': self.me['id'], 'time': now_iso(), 'project': str(project_root(self.remote_root)),
                 'worktree': str(self.remote_root.resolve()),
                 'host': self.remote.host, 'envversion': fault.envversion,
                 'stage': fault.stage, 'summary': str(fault)}
        append_record(event, ENVIRONMENT_FAULTS)
        self.environment_fault = event
        self.offload = False
        self.drop_remote()
        self.end_claim()
        warn(f"環境故障，改回本機排程 ({event['host']}, {fault.stage}): {fault}")

    def finish_environment(self, code):
        event = self.environment_fault
        if event is None:
            return
        outcome = f'失敗（exit {code}）' if code else '通過'
        message = (f"環境故障，已改本機跑：{outcome}\n"
                   f"{event['project']} · {event['host']} · {event['envversion'] or 'unknown'} "
                   f"· {event['stage']} · {event['summary']}")
        warn(message)
        try:
            notify_environment_fault(event, message)
        except OSError as exc:
            warn(f'could not record the environment notice ({type(exc).__name__})')


def clean_remote_script(me, days, keep):
    skip = ''.join(f'{shlex.quote(c)}) echo "kept $r a run from this host uses it"; continue;; '
                   for c in keep)
    return (f'R="$HOME"/{shlex.quote(REMOTE_CACHE)}\n[ -d "$R" ] || exit 0\n'
            f'now=$(date +%s); limit={int(days) * 86400}\n'
            'for c in "$R"/*/*; do\n'
            '  [ -d "$c" ] && [ -f "$c/owner" ] || continue\n'
            f'  [ "$(cat "$c/owner")" = {shlex.quote(me)} ] || continue\n'
            f'  r=${{c#"$HOME"/}}\n  case "$r" in {skip}esac\n'
            '  used=$(stat -c %Y "$c/used" 2>/dev/null || echo 0); stamp=$(cat "$c/used" '
            '2>/dev/null)\n'
            '  if [ $((now - used)) -le $limit ]; then echo "kept $r used within the limit"; '
            'continue; fi\n'
            '  live=\n  for f in "$c"/job/job-*.pid; do [ -f "$f" ] && '
            'kill -0 "-$(cat "$f")" 2>/dev/null && live=1; done\n'
            '  if [ -n "$live" ]; then echo "kept $r a job there is still running"; continue; fi\n'
            '  gone="${c%/*}/.removing-${c##*/}-$$"\n'
            '  mv "$c" "$gone" && rm -rf "$gone" && echo "removed $r ${stamp:-?}" '
            '|| echo "failed $r"\n'
            '  rmdir "${c%/*}" 2>/dev/null\ndone\nexit 0\n')


def cmd_clean_remote(days):
    config = load_config()
    days = config['remote_cache_days'] if days is None else days
    if days < 1:
        warn('clean-remote: --days must be 1 or more')
        return 2
    if not config['hosts']:
        print('suite-gate clean-remote: the config lists no other hosts; nothing to clean')
        return 0
    me, code = os.uname().nodename, 0
    mark = {'id': uuid.uuid4().hex, 'pid': os.getpid(), 'start': proc_stat(os.getpid())[2]}

    def cleaning(host):
        def change(state):
            state['remote_cleaning'] = [c for c in state.get('remote_cleaning', [])
                                        if gate_alive(c) and c['id'] != mark['id']]
            if host is not None:
                state['remote_cleaning'].append(dict(mark, host=host))
            return [h.get('cache') for h in state['remote']
                    if h.get('host') == host and h.get('cache')]
        return with_state(change)
    for entry in config['hosts']:
        remote = RemoteHost(entry, '', config, 'clean')
        old_mask = signal.pthread_sigmask(signal.SIG_BLOCK, SIGNALS)
        try:
            keep = cleaning(entry['host'])
            status, out, err = remote.script(environment_stamps_script() + clean_remote_script(me, days, keep),
                                             timeout=remote.connect + 600)
            if status == 0:
                remote.clean_environments(out)
        finally:
            cleaning(None)
            signal.pthread_sigmask(signal.SIG_SETMASK, old_mask)
        lines = out.splitlines()
        if status:
            warn(f"clean-remote: {entry['host']}: " + (err.strip().splitlines()[-1]
                                                       if err.strip() else f'exit {status}'))
            code = 1
        removed = [line.split(' ', 2)[1:] for line in lines if line.startswith('removed ')]
        kept = [line.split(' ', 2)[1:] for line in lines if line.startswith('kept ')]
        failed = [line.split(' ', 1)[1] for line in lines if line.startswith('failed ')]
        print(f"{entry['host']}: removed {len(removed)} cache(s) unused for over {days} day(s), "
              f'kept {len(kept)}')
        for path, *used in removed:
            print(f"  removed ~/{path} (last used {used[0] if used else '?'})")
        for path, *why in kept:
            print(f"  kept ~/{path} ({why[0] if why else ''})")
        for path in failed:
            print(f'  could not remove ~/{path}')
            code = 1
    return code
