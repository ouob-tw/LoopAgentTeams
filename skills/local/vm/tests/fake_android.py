"""Stand-in for `ps`, `ss`, `adb`, `kill`, the emulator console and the Android `emulator` in
the vm tests, plus the process folder (VM_PROC) vm reads environments from.

Called as `fake_android.py <role> <args...>`. FAKE_ANDROID_STATE holds
{"procs": {pid: argv}, "env": {pid: {name: value}}, "started": {pid: lstart text},
 "uid": {pid: int}, "next_pid": int,
 "listeners": [{"port": int, "pid": int|null}]  (other programs listening),
 "fail_start": [avd], "crash_after_start": [avd] (the process is gone after the next ps),
 "unregistered": [avd] (never shows up on its adb server), "reregister": bool (emulators
 show up on a restarted server too), "extra_devices": {port: [[serial, ...], ...]} (extra
 serials each `devices` read lists, consumed one read at a time; the last one stays),
 "devices_fail": [port], "server_fail": bool, "console_names": {port: name},
 "console_fail": [port], "ignore_console_kill": [avd], "ignore_term": [avd],
 "ignore_kill": [avd], "ps_fail": bool, "ss_fail": bool, "adb_exit": int}.
Every call except ps and ss is appended to FAKE_EVENTS. Only the exact call shapes vm.py
may use are accepted; anything else fails like a wrong call to the real program would. An adb
client without `-P` fails: it would reach the host's default 5037 server."""
import fcntl
import json
import os
import shutil
import sys
from pathlib import Path

ENGINE = '/fake-sdk/emulator/qemu/linux-x86_64/qemu-system-x86_64-headless'
BOOT = ['-no-window', '-no-audio', '-no-boot-anim', '-gpu', 'swiftshader_indirect']
DEFAULT_START = 'Tue Nov 17 00:00:00 2026'
ISOLATION = {'ADB_USB': '0', 'ADB_MDNS': '0', 'ADB_EMU': '0'}
KEPT_ENV = ('ANDROID_ADB_SERVER_PORT', 'ADB_USB', 'ADB_MDNS', 'ADB_EMU', 'VM_ADB_LEASE')


def fail(text, code=1):
    print(text, file=sys.stderr)
    sys.exit(code)


def avd_of(argv):
    return argv[argv.index('-avd') + 1] if '-avd' in argv else None


def port_of(argv):
    return int(argv[argv.index('-port') + 1]) if '-port' in argv else None


def server_port(argv):
    """The port of a fake adb server process (`adb -L tcp:<port> fork-server server ...`)."""
    if argv[:2] == ['adb', '-L'] and 'fork-server' in argv:
        return int(argv[2].split(':')[1])
    return None


def sync_proc(state, proc_dir):
    """Write <proc_dir>/<pid>/{status,environ} for every fake process; drop the dead ones."""
    proc_dir = Path(proc_dir)
    proc_dir.mkdir(parents=True, exist_ok=True)
    procs = state.get('procs', {})
    for entry in proc_dir.iterdir():
        if entry.name not in procs:
            shutil.rmtree(entry)
    for pid in procs:
        folder = proc_dir / pid
        folder.mkdir(exist_ok=True)
        uid = state.get('uid', {}).get(pid, os.getuid())
        (folder / 'status').write_text(f'Name:\tfake\nPid:\t{pid}\nUid:\t{uid}\t{uid}\t{uid}\t{uid}\n')
        env = state.get('env', {}).get(pid, {})
        (folder / 'environ').write_bytes(b''.join(f'{k}={v}'.encode() + b'\0'
                                                  for k, v in env.items()))


def spawn(state, argv, env):
    pid = str(state.get('next_pid', 4000))
    state['next_pid'] = int(pid) + 1
    state['procs'][pid] = argv
    state.setdefault('env', {})[pid] = env
    return pid


def server_pid(state, port):
    return next((pid for pid, argv in state['procs'].items() if server_port(argv) == port), None)


def listening(state, port):
    """True when anything listens on `port`: a fake server, an emulator or another program."""
    if server_pid(state, port):
        return True
    if any(port_of(a) in (port, port - 1) and avd_of(a) for a in state['procs'].values()):
        return True
    return any(item['port'] == port for item in state.get('listeners', []))


def kept(env):
    return {k: env[k] for k in KEPT_ENV if k in env}


def run_adb(state, args):
    if args[:1] != ['-P'] or len(args) < 3 or not args[1].isdigit():
        fail(f'fake adb: call without -P would reach the default 5037 server: {args}')
    port, rest = int(args[1]), args[2:]
    env = os.environ
    for name, value in ISOLATION.items():
        if env.get(name) != value:
            fail(f'fake adb: {name} is not {value} for an adb call on {port}')
    if env.get('ANDROID_ADB_SERVER_PORT') != str(port) or not env.get('VM_ADB_LEASE'):
        fail(f'fake adb: ANDROID_ADB_SERVER_PORT/VM_ADB_LEASE missing for -P {port}')
    if 'ADB_SERVER_SOCKET' in env or 'ADB_LOCAL_TRANSPORT_MAX_PORT' in env:
        fail('fake adb: server socket or scan range overridden')
    server = server_pid(state, port)
    if server is None:
        if any(item['port'] == port for item in state.get('listeners', [])):
            fail(f'adb: protocol fault (couldn\'t read status): something else is on {port}')
        if state.get('server_fail'):
            fail('* failed to start daemon\nadb: cannot connect to daemon')
        # The client starts its own server, which inherits the client's environment.
        server = spawn(state, ['adb', '-L', f'tcp:{port}', 'fork-server', 'server',
                               '--reply-fd', '4'], kept(env))
        for pid, argv in state['procs'].items():  # emulators re-register when told to
            if avd_of(argv) and state.get('reregister') \
                    and state['env'].get(pid, {}).get('ANDROID_ADB_SERVER_PORT') == str(port):
                state.setdefault('registered', {})[pid] = server
        print('* daemon started successfully', file=sys.stderr)
    if rest == ['start-server']:
        return
    if rest == ['devices']:
        if port in state.get('devices_fail', []):
            fail('adb: error: protocol fault')
        print('List of devices attached')
        for serial in own_devices(state, server):
            print(f'{serial}\tdevice')
        queue = state.get('extra_devices', {}).get(str(port), [])
        extra = queue.pop(0) if len(queue) > 1 else (queue[0] if queue else [])
        for serial in extra:
            print(f'{serial}\toffline')
        return
    if len(rest) >= 3 and rest[0] == '-s' and rest[1].startswith('emulator-'):
        if rest[1] not in own_devices(state, server):
            fail(f"adb: device '{rest[1]}' not found")
        if rest[2:3] in (['-s'], ['-P'], ['-H'], ['-L']):
            fail(f'fake adb: global option after the serial {rest}')
        print(f'fake adb ran {" ".join(rest[2:])} on {rest[1]} via {port}')
        sys.exit(state.get('adb_exit', 0))
    fail(f'fake adb: unexpected call {args}')


def own_devices(state, server):
    """Serials of the emulators registered with server `server`."""
    found = []
    for pid, argv in state['procs'].items():
        if avd_of(argv) and port_of(argv) and state.get('registered', {}).get(pid) == server:
            found.append(f'emulator-{port_of(argv)}')
    return found


def main():
    state_path = Path(os.environ['FAKE_ANDROID_STATE'])
    role, args = sys.argv[1], sys.argv[2:]
    with open(state_path.with_suffix('.lock'), 'a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        state = json.loads(state_path.read_text())
        state.setdefault('procs', {})
        try:
            handle(state, role, args)
        finally:
            state_path.write_text(json.dumps(state))
            sync_proc(state, os.environ['FAKE_PROC'])


def handle(state, role, args):
    procs = state['procs']
    if role not in ('ps', 'ss'):
        with open(os.environ['FAKE_EVENTS'], 'a') as events:
            events.write(json.dumps([role, *args]) + '\n')
    if role == 'ps':
        if args != ['-ww', '-eo', 'pid=,lstart=,args=']:
            fail(f'fake ps: unexpected call {args}')
        if os.environ.get('TZ') != 'UTC' or os.environ.get('LC_ALL') != 'C':
            fail('fake ps: lstart needs TZ=UTC and LC_ALL=C')
        if state.get('ps_fail'):
            fail('ps: cannot read /proc')
        for pid, argv in sorted(procs.items(), key=lambda item: int(item[0])):
            print(f'{int(pid):>7} {state.get("started", {}).get(pid, DEFAULT_START)} '
                  f'{" ".join(argv)}')
        for pid in state.pop('crashing', []):  # an engine that dies right after it shows up
            procs.pop(pid, None)
        return
    if role == 'ss':
        if args != ['-ltnpH']:
            fail(f'fake ss: unexpected call {args}')
        if state.get('ss_fail'):
            fail('ss: netlink error')
        rows = []
        for pid, argv in procs.items():
            if server_port(argv):
                rows.append((server_port(argv), pid, 'adb'))
            elif avd_of(argv) and port_of(argv):
                rows += [(port_of(argv), pid, 'qemu-system-x86'),
                         (port_of(argv) + 1, pid, 'qemu-system-x86')]
        rows += [(item['port'], item.get('pid'), 'other') for item in state.get('listeners', [])]
        for port, pid, name in rows:
            users = f' users:(("{name}",pid={pid},fd=6))' if pid else ''
            print(f'LISTEN 0      4096       127.0.0.1:{port}        0.0.0.0:*{users}')
        return
    if role == 'adb':
        run_adb(state, args)
    elif role == 'console':
        # vm.py calls `console <port> <AVD>`: one session asks the AVD name and sends `kill`
        # only when it matches; it prints the name the console gave.
        if len(args) != 2 or not args[0].isdigit() or not args[1]:
            fail(f'fake console: unexpected call {args}', 2)
        port = int(args[0])
        mine = [pid for pid, argv in procs.items() if port_of(argv) == port and avd_of(argv)]
        if not mine or port in state.get('console_fail', []):
            fail(f'connection refused on {port}')
        avd = avd_of(procs[mine[0]])
        name = state.get('console_names', {}).get(str(port), avd)
        print(name)
        if name == args[1] and avd not in state.get('ignore_console_kill', []):
            for pid in mine:
                procs.pop(pid)
    elif role == 'kill':
        if len(args) != 2 or args[0] not in ('-TERM', '-KILL') or not args[1].isdigit():
            fail(f'fake kill: unexpected call {args}', 2)
        argv = procs.get(args[1])
        if argv is None:
            fail(f'kill: ({args[1]}) - No such process')
        ignore = 'ignore_term' if args[0] == '-TERM' else 'ignore_kill'
        if (avd_of(argv) or server_port(argv)) not in state.get(ignore, []):
            procs.pop(args[1])
    elif role == 'emulator':
        avd = args[1] if args[:1] == ['-avd'] and len(args) > 1 else None
        if not avd or args[2:3] != ['-port'] or len(args) < 4 or not args[3].isdigit() \
                or args[4:4 + len(BOOT)] != BOOT:
            fail(f'fake emulator: unexpected call {args}')
        port = int(args[3])
        home, sdk = os.environ.get('ANDROID_AVD_HOME'), os.environ.get('ANDROID_SDK_ROOT')
        if not home or not (Path(home) / f'{avd}.ini').is_file():
            fail(f'FATAL | Unknown AVD name [{avd}], use -list-avds to see valid list.')
        if not sdk or os.environ.get('ANDROID_HOME') != sdk:
            fail('FATAL | ANDROID_SDK_ROOT is not set')
        if port % 2 or not 5554 <= port <= 65534:
            fail(f'FATAL | invalid port {port}')
        if listening(state, port) or listening(state, port + 1):
            fail(f'FATAL | port {port} is busy')
        if any(avd_of(a) == avd for a in procs.values()):
            fail(f'FATAL | Running multiple emulators with the same AVD [{avd}]')
        if avd in state.get('fail_start', []):
            fail('FATAL | broken system image')
        pid = spawn(state, [ENGINE, *args], kept(os.environ))
        server = os.environ.get('ANDROID_ADB_SERVER_PORT', '5037')
        if avd not in state.get('unregistered', []):
            target = server_pid(state, int(server))
            if target:  # the emulator registers with the server its environment names
                state.setdefault('registered', {})[pid] = target
            else:
                state.setdefault('registered_5037', []).append(pid)
        if avd in state.get('crash_after_start', []):
            state.setdefault('crashing', []).append(pid)
        print(f'INFO | started {avd} on {port}')
    else:
        fail(f'fake android: unknown role {role}', 2)


if __name__ == '__main__':
    main()
