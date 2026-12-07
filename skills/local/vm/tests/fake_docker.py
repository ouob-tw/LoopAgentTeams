"""Stand-in for `docker` in the vm tests: inspect/start/stop on a JSON state file.

FAKE_DOCKER_STATE holds {"containers": {name: {"running": bool}}, "fail_start": [...],
"fail_stop": [...], "start_delay": seconds, "images": [image], "fail_pull": bool,
"fail_create": bool}. A container may also carry "memory" (bytes, default 16 GiB) and "cpuset"
(default unpinned) for the limits inspect. `create` adds a stopped container that keeps its
arguments and the text of each --env-file it read (a missing file fails like docker does).
Every call is appended to FAKE_EVENTS."""
import fcntl
import json
import os
import sys
import time
from pathlib import Path

state_path = Path(os.environ['FAKE_DOCKER_STATE'])
args = sys.argv[1:]
with open(state_path.with_suffix('.lock'), 'a') as lock:
    fcntl.flock(lock, fcntl.LOCK_EX)
    state = json.loads(state_path.read_text())
    with open(os.environ['FAKE_EVENTS'], 'a') as events:
        events.write(json.dumps(['docker', *args]) + '\n')
# Only the exact call shapes vm.py may use; anything else fails like a wrong docker call.
LIMITS = '{{.HostConfig.Memory}} {{.HostConfig.CpusetCpus}}'
shapes = {'inspect': ['inspect', '-f', '{{.State.Running}}'], 'start': ['start'],
          'stop': ['stop', '-t', '120']}
limits = args[:-1] == ['inspect', '-f', LIMITS]


def save(state):
    with open(state_path.with_suffix('.lock'), 'a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        state_path.write_text(json.dumps(state))


if args[:4] == ['image', 'inspect', '-f', '{{.Id}}'] and len(args) == 5:
    if args[4] in state.get('images', []):
        print('sha256:fake')
        sys.exit(0)
    print(f'Error response from daemon: No such image: {args[4]}', file=sys.stderr)
    sys.exit(1)
if args[:1] == ['pull'] and len(args) == 2:
    if state.get('fail_pull'):
        print(f'Error response from daemon: pull access denied for {args[1]}', file=sys.stderr)
        sys.exit(1)
    state.setdefault('images', []).append(args[1])
    save(state)
    print(f'docker.io/{args[1]}:latest')
    sys.exit(0)
CREATE_FLAGS = {'--name', '--env-file', '-e', '--device', '--cap-add', '-v', '-p', '--memory',
                '--memory-swap', '--cpus', '--cpuset-cpus', '--restart', '--stop-timeout', '--log-opt'}
if args[:1] == ['create']:
    words = args[1:]
    values = {}
    i = 0
    while i < len(words) and words[i].startswith('-'):
        if words[i] not in CREATE_FLAGS:  # docker: unknown flag
            print(f'unknown flag: {words[i]}', file=sys.stderr)
            sys.exit(125)
        values.setdefault(words[i], []).append(words[i + 1])
        i += 2
    name, image = values['--name'][0], words[i]
    if image not in state.get('images', []):
        print(f'Unable to find image {image} locally', file=sys.stderr)
        sys.exit(125)
    if name in state['containers']:
        print(f'Error response from daemon: Conflict. The container name "/{name}" is already in use',
              file=sys.stderr)
        sys.exit(125)
    env_files = []
    for path in values.get('--env-file', []):
        try:
            env_files.append(Path(path).read_text())
        except OSError:
            print(f'open {path}: no such file or directory', file=sys.stderr)
            sys.exit(125)
    if state.get('fail_create'):
        print('Error response from daemon: invalid reference format', file=sys.stderr)
        sys.exit(125)
    state['containers'][name] = {'running': False, 'args': args[1:], 'env_files': env_files,
                                 'memory': int(float(values['--memory'][0].rstrip('g')) * 1024 ** 3),
                                 'cpuset': values.get('--cpuset-cpus', [''])[0]}
    save(state)
    print('f' * 64)
    sys.exit(0)
if len(args) < 2 or not limits and (args[0] not in shapes or args[:-1] != shapes[args[0]]):
    print(f'fake docker: unexpected call {args}', file=sys.stderr)
    sys.exit(125)
container = args[-1]
known = state['containers'].get(container)
if known is None:
    print(f'Error: No such object: {container}', file=sys.stderr)
    sys.exit(1)
if limits:
    print(known.get('memory', 16 * 1024 ** 3), known.get('cpuset', ''))
    sys.exit(0)
if args[0] == 'inspect':
    print('true' if known['running'] else 'false')
    sys.exit(0)
if args[0] == 'start':
    time.sleep(state.get('start_delay', 0))
    if container in state.get('fail_start', []):
        print(f'Error response from daemon: cannot start {container}', file=sys.stderr)
        sys.exit(1)
    running = True
elif args[0] == 'stop':
    if container in state.get('fail_stop', []):
        print(f'Error response from daemon: cannot stop {container}', file=sys.stderr)
        sys.exit(1)
    running = False
with open(state_path.with_suffix('.lock'), 'a') as lock:
    fcntl.flock(lock, fcntl.LOCK_EX)
    state = json.loads(state_path.read_text())
    state['containers'][container]['running'] = running
    state_path.write_text(json.dumps(state))
print(container)
