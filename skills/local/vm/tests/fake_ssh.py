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
255 like ssh does; any other remote command fails with 127, except on a host with "shell":
true, which also simulates Android there (see below; "home_dir", "bin", "android_state",
"proc")."""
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
    for key, given in (('sdk', words[5]), ('java', words[6])):
        if given:
            lines.append(f'{key}={home + given[1:] if given.startswith("~/") else given}')
    if words[5]:
        lines += [f'android_missing={p}' for p in host.get('android_missing', [])]
    if words[6]:
        lines += [f'java_missing={p}' for p in host.get('java_missing', [])]
    print('\n'.join(lines))
    sys.exit(0)
if not host.get('shell'):
    print(f'fake ssh: unexpected remote command {words}', file=sys.stderr)
    sys.exit(127)

# A host with "shell": its Android side. Programs vm runs there by name (ps, ss, taskset;
# kill is handled here, since a shell would use its own) are shims in host["bin"] that call fake_android.py with this host's own state,
# process folder and call log; the SDK's adb, emulator and avdmanager under host["sdk"] are
# shims too. The process mark and the emulator console are read from that state (never the
# real /proc or a real port); everything else (vm's small scripts, tar, rm, tail) runs in a
# real shell whose HOME is host["home_dir"], so the files land in the test's folder.
lab_env = {**os.environ, 'HOME': host['home_dir'], 'PATH': f"{host['bin']}:{os.environ['PATH']}",
           'FAKE_ANDROID_STATE': host['android_state'], 'FAKE_PROC': host['proc'],
           'FAKE_EVENTS': host['events']}
for name in ('VM_HOME', 'ANDROID_AVD_HOME', 'ANDROID_HOME', 'ANDROID_SDK_ROOT'):
    lab_env.pop(name, None)
def vm_script(constant):
    """The text of a script constant in vm.py (read from the source, not imported)."""
    import ast
    tree = ast.parse((TESTS.parent / 'scripts/vm.py').read_text())
    return next(node.value.value for node in tree.body if isinstance(node, ast.Assign)
                and any(getattr(t, 'id', None) == constant for t in node.targets))


# These three are answered here instead of run; the text must still be vm's exact script (the
# real scripts are run on their own in test_vm.py's RemoteScriptTests).
for name, constant in (('vm-proc-mark', 'PROC_MARK_SCRIPT'), ('vm-console', 'CONSOLE_SCRIPT'),
                       ('vm-emulator-start', 'EMULATOR_START_SCRIPT')):
    if words[3:4] == [name] and words[2] != vm_script(constant):
        print(f'fake ssh: {name} script differs from vm.py {constant}', file=sys.stderr)
        sys.exit(2)
if words[:2] == ['sh', '-c'] and words[3:4] == ['vm-proc-mark'] and len(words) == 5:
    folder = Path(host['proc']) / words[4]
    try:
        uid = next(line.split()[1] for line in (folder / 'status').read_text().splitlines()
                   if line.startswith('Uid:'))
        environ = (folder / 'environ').read_bytes()
    except (OSError, StopIteration):
        sys.exit(1)
    print(f'me={os.getuid()}\nuid={uid}')
    for item in environ.split(b'\0'):
        if item.startswith(b'VM_ADB_LEASE='):
            print(item.decode())
            break
    sys.exit(0)
if words[:1] == ['kill']:  # a shell's own kill could not reach a fake process
    result = subprocess.run([sys.executable, str(TESTS / 'fake_android.py'), 'kill', *words[1:]],
                            env=lab_env)
    sys.exit(result.returncode)
if words[:2] == ['bash', '-c'] and words[3:4] == ['vm-console'] and len(words) == 6:
    result = subprocess.run([sys.executable, str(TESTS / 'fake_android.py'), 'console', *words[4:]],
                            env=lab_env)
    sys.exit(result.returncode)
if words[:2] == ['sh', '-c'] and words[3:4] == ['vm-emulator-start'] and len(words) > 5:
    # Run the command line synchronously (it only records a fake process), its output in the
    # log there; print the PID of the emulator it made, or a PID that does not exist.
    log, argv = words[4], words[5:]
    Path(log).parent.mkdir(parents=True, exist_ok=True)
    state_path = Path(host['android_state'])
    before = set(json.loads(state_path.read_text()).get('procs', {}))
    with open(log, 'w') as out:
        subprocess.run(argv, env=lab_env, stdout=out, stderr=subprocess.STDOUT,
                       stdin=subprocess.DEVNULL)
    made = set(json.loads(state_path.read_text()).get('procs', {})) - before
    print(sorted(made)[0] if made else '999999')
    sys.exit(0)
result = subprocess.run(['sh', '-c', text], env=lab_env, cwd=host['home_dir'])
sys.exit(result.returncode)
