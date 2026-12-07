"""Stand-in for `ssh` in the vm tests: another host, simulated.

FAKE_SSH_STATE holds {"hosts": {alias: {"down": bool, "home": str, "memory_gb": num,
"available_gb": num, "cores": int, "disk_free_gb": num, "kvm": "ok"|"denied"|"missing",
"tun": "ok"|"missing", "docker": "ok"|"denied"|"missing", "android_missing": [path],
"java_missing": [path], "docker_state": path, "events": path, "target": {...}}}}.

`ssh -G <alias>` prints the alias's target (hostname, port, user). Any other call must be
`ssh -T -o ... -- <alias> <one shell text>` with batch mode and a shared control socket; it is
appended to FAKE_EVENTS as ["ssh", alias, text, [options]], the text is split like the remote
shell would, and the words are run on the simulated host: `docker ...` through fake_docker.py
with that host's own state and events files, `cat /proc/meminfo`, `nproc`, and vm's host
probe (`sh -c <script> vm-host-probe <root> <sdk> <java>`). An unknown or down host exits
255 like ssh does; any other remote command fails with 127."""
import json
import os
import shlex
import subprocess
import sys
from pathlib import Path

TESTS = Path(__file__).resolve().parent
state = json.loads(Path(os.environ['FAKE_SSH_STATE']).read_text())
args = sys.argv[1:]

if args[:1] == ['-G'] and len(args) == 2:
    host = state['hosts'].get(args[1])
    if host is None:
        print(f'host {args[1]}\nhostname {args[1]}\nport 22\nuser tester')
        sys.exit(0)
    target = host.get('target', {'hostname': f'{args[1]}.example', 'port': 22, 'user': 'tester'})
    print('\n'.join(f'{k} {v}' for k, v in target.items()))
    sys.exit(0)

if '--' not in args or len(args) != args.index('--') + 3:
    print(f'fake ssh: unexpected call {args}', file=sys.stderr)
    sys.exit(2)
cut = args.index('--')
options, alias, text = args[:cut], args[cut + 1], args[cut + 2]
pairs = {options[i + 1].split('=', 1)[0]: options[i + 1].split('=', 1)[1]
         for i in range(len(options) - 1) if options[i] == '-o' and '=' in options[i + 1]}
with open(os.environ['FAKE_EVENTS'], 'a') as events:
    events.write(json.dumps(['ssh', alias, text, options]) + '\n')
if '-T' not in options or pairs.get('BatchMode') != 'yes' or pairs.get('ControlMaster') != 'auto' \
        or 'ControlPath' not in pairs or 'ControlPersist' not in pairs:
    print(f'fake ssh: missing options {options}', file=sys.stderr)
    sys.exit(2)
host = state['hosts'].get(alias)
if host is None:
    print(f'ssh: Could not resolve hostname {alias}: Name or service not known', file=sys.stderr)
    sys.exit(255)
if host.get('down'):
    print(f'ssh: connect to host {alias} port 22: Connection timed out', file=sys.stderr)
    sys.exit(255)
words = shlex.split(text)
if words[:1] == ['docker']:
    env = {**os.environ, 'FAKE_DOCKER_STATE': host['docker_state'], 'FAKE_EVENTS': host['events']}
    result = subprocess.run([sys.executable, str(TESTS / 'fake_docker.py'), *words[1:]], env=env)
    sys.exit(result.returncode)
if words == ['cat', '/proc/meminfo']:
    print(f"MemTotal: {int(host.get('memory_gb', 31) * 1024 * 1024)} kB\n"
          f"MemAvailable: {int(host.get('available_gb', 28) * 1024 * 1024)} kB")
    sys.exit(0)
if words == ['nproc']:
    print(host.get('cores', 20))
    sys.exit(0)
if words[:2] == ['sh', '-c'] and len(words) == 7 and words[3] == 'vm-host-probe':
    home = host.get('home', '/home/tester')
    root = words[4]
    if root == '~' or root.startswith('~/'):
        root = home + root[1:]
    lines = [f'home={home}', f'root={root}',
             f"mem_total_kb={int(host.get('memory_gb', 31) * 1024 * 1024)}",
             f"mem_available_kb={int(host.get('available_gb', 28) * 1024 * 1024)}",
             f"cores={host.get('cores', 20)}", f"kvm={host.get('kvm', 'ok')}",
             f"tun={host.get('tun', 'ok')}", f"docker={host.get('docker', 'ok')}",
             f"disk_free_kb={int(host.get('disk_free_gb', 279) * 1024 * 1024)}"]
    if words[5]:
        lines += [f'android_missing={p}' for p in host.get('android_missing', [])]
    if words[6]:
        lines += [f'java_missing={p}' for p in host.get('java_missing', [])]
    print('\n'.join(lines))
    sys.exit(0)
print(f'fake ssh: unexpected remote command {words}', file=sys.stderr)
sys.exit(127)
