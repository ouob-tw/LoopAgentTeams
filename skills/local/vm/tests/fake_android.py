"""Stand-in for `ps`, `ss`, `adb`, `kill`, `taskset`, the emulator console and the Android `emulator` in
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
 "ignore_kill": [avd] ("ssh" for every vm tunnel), "hide_tunnels": bool, "ps_fail": bool, "ss_fail": bool, "adb_exit": int}.
Every call except ps and ss is appended to FAKE_EVENTS. Only the exact call shapes vm.py
may use are accepted; anything else fails like a wrong call to the real program would. An adb
client without `-P` fails: it would reach the host's default 5037 server."""
import fcntl
import json
import os
import shlex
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


def tunnel_ports(argv):
    """Local ports of a fake vm tunnel (`ssh ... -L 127.0.0.1:<local>:127.0.0.1:<remote>`)."""
    if argv[:1] != ['ssh']:
        return []
    return [int(argv[i + 1].split(':')[1]) for i in range(len(argv) - 1) if argv[i] == '-L']


def listening(state, port):
    """True when anything listens on `port`: a fake server, an emulator, a tunnel or another
    program."""
    if server_pid(state, port):
        return True
    if any(port in tunnel_ports(a) for a in state['procs'].values()):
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
    if rest in (['devices'], ['devices', '-l']):
        if port in state.get('devices_fail', []):
            fail('adb: error: protocol fault')
        print('List of devices attached')
        hidden = state.get('absent_reads', 0)
        if hidden:  # just dropped: not registered again yet
            state['absent_reads'] = hidden - 1
        for serial in ([] if hidden else own_devices(state, server)):
            tid = state.get('transport', {}).get(serial, 1)
            print(f'{serial}\tdevice' + (f' product:sdk_gphone64_x86_64 model:sdk_gphone64_x86_64 '
                                          f'device:emu64xa transport_id:{tid}' if rest[1:] else ''))
        queue = state.get('extra_devices', {}).get(str(port), [])
        extra = queue.pop(0) if len(queue) > 1 else (queue[0] if queue else [])
        for serial in extra:
            print(f'{serial}\toffline' + (' transport_id:99' if rest[1:] else ''))
        return
    if len(rest) >= 3 and rest[0] == '-s' and rest[1].startswith('emulator-'):
        serial = rest[1]
        if rest[2:3] in (['-s'], ['-P'], ['-H'], ['-L']):
            fail(f'fake adb: global option after the serial {rest}')
        if serial not in own_devices(state, server) or state.get('absent_reads'):
            fail(f"adb: device '{serial}' not found")
        word, words = rest[2], rest[3:]
        if word in ('pull', 'push', 'install'):
            transfer(state, serial, word, words)
            return
        if word == 'shell' and words[:4] == ['stat', '-L', '-c', '%s:%F'] and len(words) == 5:
            path = shlex.split(words[4])[0]
            size = state.get('remote_files', {}).get(path)
            if size is None:
                fail(f"stat: '{path}': No such file or directory")
            print(f'{size}:regular file')
            return
        print(f'fake adb ran {" ".join(rest[2:])} on {serial} via {port}')
        sys.exit(state.get('adb_exit', 0))
    fail(f'fake adb: unexpected call {args}')


def drop(state, serial):
    """The emulator's link to its server breaks: a new transport id once it re-registers,
    unseen for `drop_absent_reads` device reads; optionally the lease is returned meanwhile."""
    state.setdefault('transport', {})[serial] = state.get('transport', {}).get(serial, 1) + 1
    state['absent_reads'] = state.get('drop_absent_reads', 0)
    if state.get('drop_adds_extra'):  # a stranger shows up on the server meanwhile
        state.setdefault('extra_devices', {})[str(state['drop_adds_extra'])] = [['emulator-5554']]
    if state.get('drop_returns_lease'):
        leases_path = Path(os.environ['VM_HOME']) / 'leases.json'
        leases = json.loads(leases_path.read_text())
        leases['leases'] = {k: v for k, v in leases['leases'].items() if v.get('serial') != serial}
        leases_path.write_text(json.dumps(leases))


def take(state, name):
    """Use up one planned event of kind `name` (a counter in state); True when one was left."""
    left = state.get(name, 0)
    if left:
        state[name] = left - 1
    return bool(left)


def progress(path):
    """adb prints transfer progress only to a terminal."""
    if sys.stdout.isatty():
        print(f'[ 50%] {path}')


def transfer(state, serial, word, words):
    """pull REMOTE LOCAL, push LOCAL REMOTE, install [-r] APK: planned link drops
    (`not_found` before anything is sent, `drops` after it was sent, `short_pull` a pull
    that writes too few bytes), else the real effect on the fake device."""
    files = state.setdefault('remote_files', {})
    if take(state, 'not_found'):
        drop(state, serial)
        fail(f"adb: device '{serial}' not found")
    if word == 'pull':
        if len(words) != 2:
            fail(f'fake adb: unexpected pull {words}')
        remote, local = words
        if os.path.isdir(local):
            local = os.path.join(local, os.path.basename(remote))
        if remote not in files:
            fail(f"adb: error: failed to stat remote object '{remote}': No such file or directory")
        size = files[remote]
        if take(state, 'drops'):
            Path(local).write_bytes(b'x' * (size // 2))
            progress(remote)
            drop(state, serial)
            fail('adb: error: connection to the device was lost (fake)')
        content = state.get('remote_content', {}).get(remote)
        data = bytes.fromhex(content) if content is not None else b'x' * size
        Path(local).write_bytes(data[:-1] if take(state, 'short_pull') else data)
        print(f'{remote}: 1 file pulled, 0 skipped.')
    elif word == 'push':
        if len(words) != 2 or not os.path.isfile(words[0]):
            fail(f'adb: error: cannot stat {words[:1]}: No such file or directory')
        progress(words[1])
        if take(state, 'drops'):
            files[words[1]] = 0  # partly written
            drop(state, serial)
            fail('adb: error: connection to the device was lost (fake)')
        files[words[1]] = os.path.getsize(words[0])
        if files[words[1]] <= 65536:  # small files keep their bytes, so a pull returns them
            state.setdefault('remote_content', {})[words[1]] = Path(words[0]).read_bytes().hex()
        print(f'{words[0]}: 1 file pushed, 0 skipped.')
    else:
        apk = words[-1] if words else ''
        if not apk.endswith('.apk') or any(w not in ('-r', '-t', '-g', '-d') for w in words[:-1]):
            fail(f'fake adb: unexpected install {words}')
        print('Performing Streamed Install')
        installed = state.setdefault('installed', [])
        state.setdefault('installed_bytes', {})[os.path.basename(apk)] = \
            Path(apk).read_bytes().hex() if os.path.isfile(apk) else None
        if take(state, 'drops'):
            installed.append(os.path.basename(apk))  # the device finished; the reply was lost
            drop(state, serial)
            fail('adb: error: connection to the device was lost (fake)')
        if os.path.basename(apk) in installed and '-r' not in words:
            fail(f'adb: failed to install {apk}: Failure [INSTALL_FAILED_ALREADY_EXISTS: '
                 'Attempt to re-install without first uninstalling.]')
        installed.append(os.path.basename(apk))
        print('Success')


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
    if role == 'taskset':  # `taskset -c <cpuset> <program...>`: log it, then run the program
        if len(args) < 3 or args[0] != '-c' or not all(
                part.replace('-', '', 1).isdigit() for part in args[1].split(',')):
            fail(f'fake taskset: unexpected call {args}')
        with open(os.environ['FAKE_EVENTS'], 'a') as events:
            events.write(json.dumps(['taskset', *args[:2]]) + '\n')
        os.environ['FAKE_AFFINITY'] = args[1]
        os.execvp(args[2], args[2:])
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
            if not state.get('hide_tunnels'):  # true: ss cannot see who listens for them
                rows += [(port, pid, 'ssh') for port in tunnel_ports(argv)]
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
        what = avd_of(argv) or server_port(argv) or (argv[0] if tunnel_ports(argv) else None)
        if what not in state.get(ignore, []):  # 'ssh' in the list: tunnels ignore it too
            procs.pop(args[1])
    elif role == 'tunnel':  # fake_ssh.py: a vm tunnel that went to the background
        argv = ['ssh', *args]
        for port in tunnel_ports(argv):
            if listening(state, port):
                fail(f'bind [127.0.0.1]:{port}: Address already in use\n'
                     f'channel_setup_fwd_listener_tcpip: cannot listen to port: {port}\n'
                     'Could not request local forwarding.', 255)
        spawn(state, argv, {})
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
        if os.environ.get('FAKE_AFFINITY'):
            state.setdefault('affinity', {})[pid] = os.environ['FAKE_AFFINITY']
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
