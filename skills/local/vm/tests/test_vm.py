"""vm skill tests: the real vm.py runs as a subprocess against a temporary data root, with
fake docker and hcom programs and a fake meminfo file. No real container is touched."""
import datetime as dt
import fcntl
import importlib.util
import json
import os
import re
import shlex
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
import io
import unittest
from unittest import mock
from pathlib import Path

SKILL = Path(__file__).resolve().parents[1]
SCRIPT = SKILL / 'scripts/vm.py'
TESTS = Path(__file__).resolve().parent
T0 = dt.datetime(2026, 11, 17, 0, 0, tzinfo=dt.timezone.utc)
# A docker-clean keep list shaped like the host's: comments, compose entries, flow lists.
KEEP_LIST = '''version: 1
stopped_days: 7

keep:
  compose:
    # 省略 services 即保留整個 project
    - project: langfuse
      services: [postgres]
  container_names:
    - agentscope
    # vm 技能登記的虛擬機
    - busi-vm-win
    - busi-vm-mac
'''


def load():
    spec = importlib.util.spec_from_file_location('vm', SCRIPT)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


vm = load()
sys.path.insert(0, str(TESTS))
import fake_android  # noqa: E402


def at(minutes=0, hours=0):
    return (T0 + dt.timedelta(minutes=minutes, hours=hours)).isoformat()


class VmCase(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix='vm-test-'))
        self.addCleanup(subprocess.run, ['rm', '-rf', str(self.tmp)])
        self.root = self.tmp / 'vm'
        self.root.mkdir()
        self.events = self.tmp / 'events.jsonl'
        self.events.touch()
        self.docker_state = self.tmp / 'docker.json'
        self.hcom_list = self.tmp / 'hcom-list.json'
        self.meminfo = self.tmp / 'meminfo'
        self.set_memory(100)
        self.set_docker({'busi-vm-win': {'running': False}, 'busi-vm-mac': {'running': False}})
        self.set_present('aaaa', 'bebe')
        machines = {
            'win': {'container': 'busi-vm-win', 'memory_gb': 16,
                    'ports': {'web': 8006, 'rdp': 3389, 'ssh': 2222},
                    'ssh_host': 'vm-win', 'folder': 'win'},
            'mac': {'container': 'busi-vm-mac', 'memory_gb': 16,
                    'ports': {'vnc': 5999, 'ssh': 50922}, 'ssh_host': 'vm-mac',
                    'folder': 'mac'}}
        self.write_machines(machines)
        self.trash = self.tmp / 'trash'
        self.trash.mkdir()
        self.keep_list = self.tmp / 'containers.yaml'
        self.keep_list.write_text(KEEP_LIST)
        self.android_state = self.tmp / 'android.json'
        self.proc = self.tmp / 'proc'
        self.set_android({})
        self.sdk = self.tmp / 'sdk'
        (self.sdk / 'emulator').mkdir(parents=True)
        (self.sdk / 'emulator/emulator').touch()
        (self.sdk / 'system-images/android-35/default/x86_64').mkdir(parents=True)
        self.avd_dirs = [self.tmp / 'avd-a', self.tmp / 'avd-b']
        self.make_avd('pixel', self.avd_dirs[0], 'hw.ramSize=2G')
        self.make_avd('tablet', self.avd_dirs[1], 'hw.ramSize=3072M')
        self.make_avd('bare', self.avd_dirs[1], '')
        self.ssh_state = self.tmp / 'ssh.json'
        self.ssh_state.write_text(json.dumps({'hosts': {}}))

    # ------------------------------------------------------------ fixtures

    def write_machines(self, machines):
        # A generic `linux` kind next to the defaults, for adds that are not about the rules.
        rules = {**vm.DEFAULT_RULES, 'linux': {'min': {'memory_gb': 1}, 'max': {'memory_gb': 64}}}
        (self.root / 'machines.yaml').write_text(vm.yaml_text({'machines': machines,
                                                               'rules': rules}))

    def machines(self):
        return vm.safe_yaml().load((self.root / 'machines.yaml').read_text())['machines']

    def make_avd(self, name, folder, ram, image='system-images/android-35/default/x86_64/'):
        (folder / f'{name}.avd').mkdir(parents=True)
        (folder / f'{name}.ini').write_text(f'avd.ini.encoding=UTF-8\n'
                                            f'path={folder / (name + ".avd")}\n')
        (folder / f'{name}.avd/config.ini').write_text(f'{ram}\nimage.sysdir.1={image}\n')

    def set_android(self, procs, **extra):
        self.write_android({'procs': procs, **extra})

    def write_android(self, state):
        self.android_state.write_text(json.dumps(state))
        fake_android.sync_proc(state, self.proc)

    def android(self):
        return json.loads(self.android_state.read_text())

    def update_android(self, **extra):
        state = self.android()
        state.update(extra)
        self.write_android(state)

    def emulators(self):
        """{AVD: port} of the fake emulators running now."""
        found = {}
        for argv in self.android()['procs'].values():
            if '-avd' in argv:
                found[argv[argv.index('-avd') + 1]] = (int(argv[argv.index('-port') + 1])
                                                       if '-port' in argv else None)
        return found

    def set_memory(self, gb):
        self.meminfo.write_text(f'MemTotal: 150000000 kB\nMemAvailable: {int(gb * 1024 * 1024)} kB\n')

    def set_docker(self, containers, **extra):
        self.docker_state.write_text(json.dumps({'containers': containers, **extra}))

    def docker(self):
        return json.loads(self.docker_state.read_text())

    def update_docker(self, **extra):
        state = self.docker()
        state.update(extra)
        self.docker_state.write_text(json.dumps(state))

    def running(self, container):
        return self.docker()['containers'][container]['running']

    def set_present(self, *names):
        self.hcom_list.write_text(json.dumps(
            [{'name': n, 'base_name': n, 'status': 'listening'} for n in names]))

    def env(self, who='aaaa', when=None):
        env = {k: v for k, v in os.environ.items() if k != 'HCOM_INSTANCE_NAME'}
        env.update(VM_HOME=str(self.root), VM_MEMINFO=str(self.meminfo),
                   VM_DOCKER=shlex.join([sys.executable, str(TESTS / 'fake_docker.py')]),
                   VM_HCOM=shlex.join([sys.executable, str(TESTS / 'fake_hcom.py')]),
                   FAKE_DOCKER_STATE=str(self.docker_state), FAKE_EVENTS=str(self.events),
                   FAKE_HCOM_LIST=str(self.hcom_list), VM_NOW=when or at(),
                   VM_ANDROID_AVD_DIRS=':'.join(map(str, self.avd_dirs)),
                   VM_ANDROID_SDKS=str(self.sdk), VM_ANDROID_STOP_WAIT='0',
                   VM_ANDROID_SETTLE='0', VM_TUNNEL_STOP_WAIT='0',
                   VM_ANDROID_REGISTER_WAIT='0',
                   FAKE_ANDROID_STATE=str(self.android_state), FAKE_PROC=str(self.proc),
                   VM_PROC=str(self.proc),
                   VM_TRASH=shlex.join([sys.executable, str(TESTS / 'fake_trash.py'),
                                        str(self.trash)]),
                   VM_KEEP_LIST=str(self.keep_list), VM_DISK_FREE_GB='500',
                   VM_SSH=shlex.join([sys.executable, str(TESTS / 'fake_ssh.py')]),
                   FAKE_SSH_STATE=str(self.ssh_state), FAKE_SSH_FS=str(self.tmp),
                   VM_CPU_COUNT='32')
        for var in ('HCOM_TOOL', 'ANDROID_ADB_SERVER_PORT', 'ADB_USB', 'ADB_MDNS', 'ADB_EMU', 'VM_ADB_LEASE',
                    'ADB_SERVER_SOCKET', 'ADB_LOCAL_TRANSPORT_MAX_PORT', 'ANDROID_SERIAL'):
            env.pop(var, None)
        for var, role in (('VM_PS', 'ps'), ('VM_SS', 'ss'), ('VM_ADB', 'adb'),
                          ('VM_KILL', 'kill'), ('VM_EMULATOR', 'emulator'),
                          ('VM_CONSOLE', 'console'), ('VM_TASKSET', 'taskset')):
            env[var] = shlex.join([sys.executable, str(TESTS / 'fake_android.py'), role])
        if who:
            env['HCOM_INSTANCE_NAME'] = who
        return env

    def vm(self, *args, who='aaaa', when=None, env_extra=None):
        return subprocess.run([sys.executable, str(SCRIPT), *args],
                              env={**self.env(who, when), **(env_extra or {})},
                              capture_output=True, text=True, timeout=60)

    def spawn(self, *args, who='aaaa', when=None):
        proc = subprocess.Popen([sys.executable, str(SCRIPT), *args], env=self.env(who, when),
                                stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        self.addCleanup(proc.stderr.close)
        self.addCleanup(proc.stdout.close)
        return proc

    def watch(self, when):
        result = self.vm('watch', '--once', who=None, when=when)
        self.assertEqual(result.returncode, 0, result.stderr)
        return result

    def ok(self, *args, **kw):
        result = self.vm(*args, **kw)
        self.assertEqual(result.returncode, 0, result.stderr)
        return result.stdout

    def refused(self, *args, **kw):
        result = self.vm(*args, **kw)
        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
        self.assertTrue(result.stderr.strip())
        return result.stderr

    def leases(self):
        path = self.root / 'leases.json'
        return json.loads(path.read_text())['leases'] if path.exists() else {}

    def log(self):
        path = self.root / 'vm.log'
        if not path.exists():
            return []
        return [json.loads(line) for line in path.read_text().splitlines()]

    def calls(self, kind=None):
        rows = [json.loads(line) for line in self.events.read_text().splitlines()]
        rows = [r for r in rows if not (r[0] == 'docker' and r[1] == 'inspect')]
        return [r for r in rows if kind is None or r[0] == kind]

    def sends(self, to=None):
        return [r for r in self.calls('hcom') if to is None or r[2] == f'@{to}']

    def stops(self):
        return [r for r in self.calls('docker') if r[1] == 'stop']

    def starts(self):
        return [r for r in self.calls('docker') if r[1] == 'start']


class SafetyTests(VmCase):
    """No test may reach the host's real programs (see the #721 incident)."""

    def test_the_test_environment_fakes_every_outside_program(self):
        source = SCRIPT.read_text()
        used = set(re.findall(r"command\('(VM_[A-Z]+)'", source))
        self.assertTrue(used <= set(vm.PROGRAM_VARS), used - set(vm.PROGRAM_VARS))
        env = self.env()
        for var in vm.PROGRAM_VARS:
            self.assertIn('fake_', env.get(var, ''), var)
        self.assertEqual(env['VM_PROC'], str(self.proc))

    def trap_env(self, **extra):
        trap = self.tmp / 'trap'
        trap.mkdir(exist_ok=True)
        self.trapped = self.tmp / 'trapped.txt'
        for name in ('ps', 'ss', 'adb', 'kill', 'docker', 'hcom', 'emulator', 'trash-put'):
            program = trap / name
            program.write_text(f'#!/bin/sh\necho "{name} $*" >> {shlex.quote(str(self.trapped))}'
                               '\nexit 1\n')
            program.chmod(0o755)
        (self.sdk / 'emulator/emulator').write_text((trap / 'emulator').read_text())
        (self.sdk / 'emulator/emulator').chmod(0o755)
        env = {k: v for k, v in self.env().items() if k not in vm.PROGRAM_VARS
               and k not in ('VM_REAL_HOST', 'VM_PROC')}
        env['PATH'] = f"{trap}:{os.environ.get('PATH', '')}"
        env.update(extra)
        return env

    def run_trapped(self, env):
        self.set_docker({'busi-vm-win': {'running': True}, 'busi-vm-mac': {'running': False}})
        for args in (['list'], ['list', 'android'], ['watch', '--once'],
                     ['borrow', 'android', 'x', '--avd', 'pixel'], ['return', 'win'],
                     ['watch', '--once']):
            subprocess.run([sys.executable, str(SCRIPT), *args], env=env, capture_output=True,
                           text=True, timeout=60)
        return self.trapped.read_text() if self.trapped.exists() else ''

    def test_a_temporary_data_root_never_runs_the_real_programs(self):
        self.assertTrue(vm.temporary(self.root))
        self.assertEqual(self.run_trapped(self.trap_env()), '')
        self.assertEqual(self.calls(), [])
        self.assertEqual(self.leases(), {})

    def test_a_temporary_data_root_never_reads_real_processes_or_consoles(self):
        saved = {k: os.environ.pop(k, None) for k in ('VM_PROC', 'VM_CONSOLE', 'VM_REAL_HOST')}
        self.addCleanup(lambda: [os.environ.__setitem__(k, v) for k, v in saved.items() if v])
        vm.ROOT['path'] = str(self.root)
        self.addCleanup(vm.ROOT.__setitem__, 'path', None)
        self.assertIsNone(vm.process_mark(os.getpid()))
        from unittest import mock
        reached = AssertionError('the guard let a test reach a real emulator console')
        with mock.patch.object(vm, 'console_kill', side_effect=reached), \
                self.assertRaises(vm.ConsoleError):
            vm.Android().console_kill(5600, 'no-such-avd-in-tests')

    def test_only_vm_adb_hands_the_words_after_a_double_dash_to_adb(self):
        self.assertTrue(vm.adb_action(['adb', 'android', '--avd', 'x', '--', 'devices']))
        self.assertTrue(vm.adb_action(['--root', '/r', 'adb', 'android', '--', 'devices']))
        self.assertFalse(vm.adb_action(['borrow', 'android', 'adb', '--avd', 'x', '--', '-p']))
        self.assertFalse(vm.adb_action(['adb', 'android']))

    def test_the_guard_is_what_keeps_them_out(self):
        # With the explicit opt-in the same commands reach the (trap) programs on PATH.
        self.assertIn('ps -ww -eo pid=,lstart=,args=',
                      self.run_trapped(self.trap_env(VM_REAL_HOST='1')))


class ListTests(VmCase):
    def test_list_shows_status_borrower_purpose_taipei_expiry_and_remaining(self):
        self.ok('borrow', 'win', '測試安裝程式')
        out = self.ok('list', when=at(minutes=5))
        self.assertIn('win：開機中｜借用者 aaaa｜用途 測試安裝程式｜到期 2026-11-17 11:00（台北）'
                      '（剩 2 小時 55 分）', out)
        self.assertIn('mac：關機｜沒有人借用', out)
        out = self.ok('status', 'win', when=at(minutes=20, hours=1))
        self.assertIn('win：執行中', out)
        self.assertNotIn('mac', out)

    def test_list_marks_a_machine_whose_container_does_not_exist(self):
        self.set_docker({'busi-vm-mac': {'running': False}})
        self.assertIn('win：關機（容器未建立）', self.ok('list'))


class BorrowTests(VmCase):
    def test_second_borrower_sees_first_borrower_purpose_and_expiry(self):
        self.ok('borrow', 'win', '測試安裝程式')
        err = self.refused('borrow', 'win', '別的事', who='bebe')
        self.assertIn('aaaa', err)
        self.assertIn('測試安裝程式', err)
        self.assertIn('2026-11-17 11:00（台北）', err)
        self.assertEqual(self.leases()['win']['borrower'], 'aaaa')

    def test_agent_actions_without_hcom_name_are_refused(self):
        self.ok('borrow', 'win', 'x')
        for args in (['borrow', 'mac', 'x'], ['extend', 'win'], ['return', 'win'],
                     ['start', 'win'], ['add', 'new', '--container', 'c', '--memory-gb', '4',
                                        '--ssh-host', 'h', '--purpose', 'p']):
            self.assertIn('HCOM', self.refused(*args, who=None), args)
        self.assertEqual(list(self.leases()), ['win'])

    def test_a_self_reported_borrower_name_is_not_accepted(self):
        self.ok('borrow', 'win', 'x')
        for args in (['extend', 'win', '--borrower', 'aaaa'], ['return', 'win', '--as', 'aaaa']):
            result = self.vm(*args, who='bebe')
            self.assertEqual(result.returncode, 2, result.stderr)
        self.assertIn('只有借用者', self.refused('extend', 'win', who='bebe'))
        self.assertIn('只有借用者', self.refused('return', 'win', who='bebe'))
        self.assertEqual(self.leases()['win']['expires_at'], '2026-11-17T03:00:00Z')
        self.assertTrue(self.running('busi-vm-win'))

    def test_concurrent_borrows_of_one_machine_let_one_through(self):
        self.update_docker(start_delay=0.5)
        procs = [self.spawn('borrow', 'win', 'x', who=who) for who in ('aaaa', 'bebe')]
        codes = sorted(p.wait(timeout=60) for p in procs)
        self.assertEqual(codes, [0, 1])
        self.assertEqual(len(self.starts()), 1)

    def test_concurrent_borrows_of_two_machines_with_memory_for_one_let_one_through(self):
        self.set_memory(30)  # 16 + 8 fits once; the booting machine's 16 is deducted after
        self.update_docker(start_delay=0.5)
        procs = [self.spawn('borrow', name, 'x', who=who)
                 for name, who in (('win', 'aaaa'), ('mac', 'bebe'))]
        results = [(p.wait(timeout=60), p.stderr.read()) for p in procs]
        self.assertEqual(sorted(code for code, _ in results), [0, 1])
        refusal = next(err for code, err in results if code)
        self.assertIn('已扣掉開機中機器的 16G', refusal)
        self.assertEqual(len(self.leases()), 1)

    def test_two_machines_run_for_two_agents_when_memory_allows(self):
        self.ok('borrow', 'win', 'x', who='aaaa')
        self.ok('borrow', 'mac', 'y', who='bebe')
        self.assertTrue(self.running('busi-vm-win') and self.running('busi-vm-mac'))

    def test_borrow_refused_below_need_plus_reserve(self):
        self.set_memory(23.5)
        err = self.refused('borrow', 'win', 'x')
        self.assertIn('需要 16G＋保留 8G', err)
        self.assertIn('等別的機器歸還', err)
        self.assertEqual(self.leases(), {})
        self.assertEqual(self.starts(), [])

    def test_borrow_refused_while_watcher_holds_its_low_memory_stop(self):
        self.set_memory(4)
        self.watch(at())
        self.set_memory(100)
        self.assertIn('可用記憶體不足', self.refused('borrow', 'win', 'x'))
        self.watch(at(minutes=1))
        self.ok('borrow', 'win', 'x', when=at(minutes=1))

    def test_default_three_hours_and_eight_hour_limits(self):
        self.ok('borrow', 'win', 'x')
        self.assertEqual(self.leases()['win']['expires_at'], '2026-11-17T03:00:00Z')
        self.assertIn('超過現在起 8 小時', self.refused('extend', 'win', '--hours', '5.5'))
        self.ok('extend', 'win', '--hours', '5')
        self.assertEqual(self.leases()['win']['expires_at'], '2026-11-17T08:00:00Z')
        self.assertIn('最多 8 小時', self.refused('borrow', 'mac', 'x', '--hours', '9'))
        self.assertNotIn('mac', self.leases())

    def test_return_stops_gracefully_and_clears_the_lease(self):
        self.ok('borrow', 'win', 'x')
        self.ok('return', 'win')
        self.assertEqual(self.stops(), [['docker', 'stop', '-t', '120', 'busi-vm-win']])
        self.assertEqual(self.leases(), {})
        self.assertFalse(self.running('busi-vm-win'))

    def test_borrow_start_failure_leaves_no_lease(self):
        self.update_docker(fail_start=['busi-vm-win'])
        err = self.refused('borrow', 'win', 'x')
        self.assertIn('借用沒有成立', err)
        self.assertIn('cannot start', err)
        self.assertEqual(self.leases(), {})

    def test_human_flag_borrows_as_the_user(self):
        self.ok('borrow', 'win', '手動測試', '--human', who=None)
        self.assertEqual(self.leases()['win']['borrower'], '使用者')
        self.assertIn('借用者 使用者', self.ok('list'))

    def test_machine_outside_the_list_is_refused_with_the_available_ones(self):
        err = self.refused('borrow', 'linux', 'x')
        self.assertIn('「linux」不在機器清單上', err)
        self.assertIn('mac、win', err)
        self.assertIn('vm add', err)


class ConfigWarningTests(VmCase):
    GIB = 1024 ** 3

    def pin(self, win=None, mac=None, win_memory=16, mac_memory=16):
        self.set_docker({'busi-vm-win': {'running': False, 'memory': win_memory * self.GIB,
                                         'cpuset': win or ''},
                         'busi-vm-mac': {'running': False, 'memory': mac_memory * self.GIB,
                                         'cpuset': mac or ''}})

    def test_matching_memory_and_separate_cores_print_no_warning(self):
        self.pin('0-3', '4-7')
        self.assertNotIn('警告', self.ok('status', 'win'))
        self.assertNotIn('警告', self.ok('borrow', 'win', 'x'))
        self.assertNotIn('警告', self.ok('start', 'win'))

    def test_unpinned_machines_do_not_count_as_overlapping(self):
        self.pin()
        self.assertNotIn('警告', self.ok('status', 'win'))

    def test_status_warns_on_memory_mismatch_with_both_numbers_and_the_fix(self):
        self.pin(win_memory=14)
        out = self.ok('status', 'win')
        self.assertIn('警告', out)
        self.assertIn('16G', out)
        self.assertIn('14G', out)
        self.assertIn('docker update --memory', out)
        self.assertNotIn('警告', self.ok('status', 'mac'))

    def test_a_tiny_memory_difference_still_warns(self):
        self.pin(win_memory=16)
        self.update_docker(containers={'busi-vm-win': {'running': False,
                                                       'memory': 16 * self.GIB - 1024 ** 2,
                                                       'cpuset': ''},
                                       'busi-vm-mac': {'running': False}})
        self.assertIn('警告', self.ok('status', 'win'))

    def test_a_container_with_no_memory_limit_is_a_mismatch(self):
        self.pin(win_memory=0)
        self.assertIn('沒有記憶體上限', self.ok('status', 'win'))

    def test_status_warns_on_shared_cores_for_either_machine(self):
        self.pin('0-3', '2-5')
        for machine in ('win', 'mac'):
            out = self.ok('status', machine)
            self.assertIn('共用核心 2,3', out)
            self.assertIn('docker update --cpuset-cpus', out)

    def test_cpuset_lists_and_ranges_are_compared_by_core(self):
        self.pin('0-1,8', '8-9')
        self.assertIn('共用核心 8', self.ok('status', 'win'))
        self.pin('0-1,8', '2-7,9')
        self.assertNotIn('警告', self.ok('status', 'win'))

    def test_borrow_warns_but_still_boots(self):
        self.pin('0-3', '0-3', win_memory=14)
        out = self.ok('borrow', 'win', 'x')
        self.assertIn('已借用 win', out)
        self.assertIn('14G', out)
        self.assertIn('共用核心 0,1,2,3', out)
        self.assertTrue(self.running('busi-vm-win'))

    def test_start_warns_but_still_boots(self):
        self.pin('0-3', '4-7')
        self.ok('borrow', 'win', 'x')
        self.update_docker(containers={'busi-vm-win': {'running': False, 'memory': 14 * self.GIB,
                                                       'cpuset': '0-3'},
                                       'busi-vm-mac': {'running': False, 'memory': 16 * self.GIB,
                                                       'cpuset': '0-3'}})
        out = self.ok('start', 'win')
        self.assertIn('開機中', out)
        self.assertIn('14G', out)
        self.assertIn('共用核心', out)
        self.assertTrue(self.running('busi-vm-win'))

    def test_start_on_an_already_running_machine_still_warns(self):
        self.pin('0-3', '4-7', win_memory=14)
        self.ok('borrow', 'win', 'x')
        out = self.ok('start', 'win')
        self.assertIn('已經在執行', out)
        self.assertIn('14G', out)

    def test_an_unreadable_container_is_skipped_without_refusing(self):
        self.set_docker({'busi-vm-mac': {'running': False}})
        out = self.ok('status', 'mac')
        self.assertNotIn('警告', out)


def create_command(root, name, memory='16', extra=''):
    return (f'docker create --name c-{name} --device /dev/kvm '
            f'-v {root}/{name}/storage:/storage -p 127.0.0.1:8100:8006 -p 127.0.0.1:2300:22 '
            f'--memory {memory}g --memory-swap {memory}g --cpuset-cpus 8-9 {extra}'
            f'example/image\n')


class AddAndStartTests(VmCase):
    def add(self, name, who='aaaa', memory='16', extra=''):
        self.set_docker({**self.docker()['containers'], f'c-{name}': {'running': False}})
        create = self.tmp / f'create-{name}.sh'
        create.write_text(create_command(self.root, name, memory, extra))
        return self.vm('add', name, '--container', f'c-{name}', '--memory-gb', memory,
                       '--port', 'web=8100', '--port', 'ssh=2300', '--ssh-host', f'vm-{name}',
                       '--purpose', '安裝新系統', '--create-file', str(create),
                       '--kind', 'linux', '--disk-gb', '100', who=who)

    def test_add_registers_the_caller_as_borrower_without_powering_on(self):
        result = self.add('linux')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('docker create', result.stdout)
        self.assertIn(str(self.root / 'linux/create.sh'), result.stdout)
        machine = self.machines()['linux']
        self.assertEqual(machine, {'container': 'c-linux', 'memory_gb': 16.0,
                                   'ports': {'web': 8100, 'ssh': 2300},
                                   'ssh_host': 'vm-linux', 'folder': 'linux',
                                   'kind': 'linux', 'disk_gb': 100.0,
                                   'create': {'image': 'example/image',
                                              'devices': ['/dev/kvm'],
                                              'volumes': {'linux/storage': '/storage'},
                                              'publish': {'web': 8006, 'ssh': 22},
                                              'cpuset': '8-9'}})
        index = json.loads((self.root / 'machines.index.json').read_text())
        self.assertNotIn('create', index['machines']['linux'])
        self.assertEqual(index['machines']['linux']['container'], 'c-linux')
        self.assertTrue((self.root / 'linux').is_dir())
        lease = self.leases()['linux']
        self.assertEqual((lease['borrower'], lease['powered_on_at']), ('aaaa', None))
        self.assertEqual(lease['expires_at'], '2026-11-17T03:00:00Z')
        self.assertEqual(self.starts(), [])

    def test_start_is_for_the_borrower_only_and_checks_memory(self):
        self.add('linux')
        self.assertIn('只有借用者', self.refused('start', 'linux', who='bebe'))
        self.set_memory(20)
        self.assertIn('記憶體不夠', self.refused('start', 'linux'))
        self.set_memory(100)
        self.ok('start', 'linux')
        self.assertTrue(self.running('c-linux'))

    def test_start_failure_keeps_the_lease(self):
        self.add('linux')
        self.update_docker(fail_start=['c-linux'])
        self.assertIn('借用保留', self.refused('start', 'linux'))
        self.assertEqual(self.leases()['linux']['borrower'], 'aaaa')
        self.assertFalse(self.running('c-linux'))

    def test_concurrent_starts_with_memory_for_one_let_one_through(self):
        self.add('one', who='aaaa')
        self.add('two', who='bebe')
        self.set_memory(30)
        self.update_docker(start_delay=0.5)
        procs = [self.spawn('start', name, who=who) for name, who in (('one', 'aaaa'),
                                                                      ('two', 'bebe'))]
        self.assertEqual(sorted(p.wait(timeout=60) for p in procs), [0, 1])
        self.assertEqual(len(self.starts()), 1)


class WatchTests(VmCase):
    def test_reminds_once_ten_minutes_before_expiry_then_stops_and_clears(self):
        self.ok('borrow', 'win', 'x')
        self.watch(at(minutes=169))
        self.assertEqual(self.sends(), [])
        self.watch(at(minutes=170))
        self.watch(at(minutes=171))  # a new watcher process: the reminder is not repeated
        self.assertEqual(len(self.sends('aaaa')), 1)
        self.assertIn('vm extend win', self.sends('aaaa')[0][-1])
        self.watch(at(hours=3))
        self.assertEqual(self.stops(), [['docker', 'stop', '-t', '120', 'busi-vm-win']])
        self.assertEqual(self.leases(), {})

    def test_human_leases_get_no_reminder(self):
        self.ok('borrow', 'win', 'x', '--human', who=None)
        self.watch(at(minutes=175))
        self.assertEqual(self.sends(), [])

    def test_extension_that_wins_the_lock_keeps_the_machine_running(self):
        self.ok('borrow', 'win', 'x')
        lock = open(self.root / '.lock', 'a')
        fcntl.flock(lock, fcntl.LOCK_EX)
        watcher = self.spawn('watch', '--once', who=None, when=at(hours=3, minutes=1))
        time.sleep(1)
        self.assertIsNone(watcher.poll(), 'the watcher should be waiting for the lock')
        # The borrower's extend holds the lock now and finishes first.
        leases = json.loads((self.root / 'leases.json').read_text())
        leases['leases']['win']['expires_at'] = '2026-11-17T05:00:00Z'
        (self.root / 'leases.json').write_text(json.dumps(leases))
        fcntl.flock(lock, fcntl.LOCK_UN)
        lock.close()
        self.assertEqual(watcher.wait(timeout=60), 0, watcher.stderr.read())
        self.assertTrue(self.running('busi-vm-win'))
        self.assertEqual(self.stops(), [])
        self.assertIn('win', self.leases())

    def test_extend_through_the_command_also_resets_the_reminder(self):
        self.ok('borrow', 'win', 'x')
        self.watch(at(minutes=175))
        self.ok('extend', 'win', '--hours', '1', when=at(minutes=176))
        self.assertFalse(self.leases()['win']['warned'])
        self.watch(at(hours=3, minutes=1))
        self.assertEqual(self.stops(), [])

    def test_failed_stop_keeps_lease_marks_it_and_retries_each_round(self):
        self.ok('borrow', 'win', 'x')
        self.update_docker(fail_stop=['busi-vm-win'])
        self.watch(at(hours=3))
        self.assertIn('win', self.leases())
        self.assertIn('win：關機失敗｜借用者 aaaa', self.ok('list', when=at(hours=3)))
        self.assertEqual(len(self.sends('aaaa')), 1)  # the failure
        self.watch(at(hours=3, minutes=1))
        self.watch(at(hours=3, minutes=11))
        actions = [e['action'] for e in self.log()]
        self.assertEqual(actions.count('retry-stop'), 2)
        self.assertEqual(actions.count('stop-failed'), 3)
        self.assertEqual(len(self.sends('aaaa')), 2)  # re-notified after 10 minutes
        self.assertEqual(len(self.stops()), 3)
        self.update_docker(fail_stop=[])
        self.watch(at(hours=3, minutes=12))
        self.assertEqual(self.leases(), {})
        self.assertFalse(self.running('busi-vm-win'))

    def test_failed_return_keeps_the_lease(self):
        self.ok('borrow', 'win', 'x')
        self.update_docker(fail_stop=['busi-vm-win'])
        self.assertIn('借用保留', self.refused('return', 'win'))
        self.assertEqual(self.leases()['win']['stop_failed']['reason'], '歸還')

    def test_human_stop_failure_is_only_logged(self):
        self.ok('borrow', 'win', 'x', '--human', who=None)
        self.update_docker(fail_stop=['busi-vm-win'])
        self.watch(at(hours=3))
        self.assertEqual(self.sends(), [])
        self.assertIn('stop-failed', [e['action'] for e in self.log()])

    def test_watcher_restart_resumes_from_files(self):
        self.ok('borrow', 'win', 'x')
        self.watch(at(minutes=1))
        # Every watch --once is a fresh process; nothing is carried in memory.
        self.watch(at(hours=3, minutes=5))
        self.assertEqual(len(self.stops()), 1)
        self.assertEqual(self.leases(), {})

    def test_borrower_gone_from_hcom_over_30_minutes_is_reclaimed(self):
        self.ok('borrow', 'win', 'x')
        self.set_present('bebe')
        self.watch(at(minutes=10))
        self.watch(at(minutes=40))
        self.assertEqual(self.stops(), [])
        self.watch(at(minutes=41))
        self.assertEqual(self.stops(), [['docker', 'stop', '-t', '120', 'busi-vm-win']])
        self.assertEqual(self.leases(), {})

    def test_borrower_back_on_hcom_resets_the_absence(self):
        self.ok('borrow', 'win', 'x')
        self.set_present('bebe')
        self.watch(at(minutes=10))
        self.set_present('aaaa')
        self.watch(at(minutes=20))
        self.set_present('bebe')
        self.watch(at(minutes=45))
        self.assertEqual(self.stops(), [])

    def test_hcom_failure_or_human_lease_never_counts_as_absence(self):
        self.ok('borrow', 'win', 'x')
        self.ok('borrow', 'mac', 'y', '--human', who=None)
        self.set_present()
        self.watch(at(minutes=10))
        self.hcom_list.unlink()
        self.watch(at(minutes=50))
        self.assertIn('win', self.leases())
        self.set_present()
        self.watch(at(minutes=51))  # absent since minute 10: 41 minutes
        self.assertNotIn('win', self.leases())
        self.assertIn('mac', self.leases())

    def test_running_machine_without_a_lease_is_stopped(self):
        self.set_docker({'busi-vm-win': {'running': True}, 'busi-vm-mac': {'running': False},
                         'other': {'running': True}})
        self.watch(at())
        self.assertEqual(self.stops(), [['docker', 'stop', '-t', '120', 'busi-vm-win']])

    def test_low_memory_stops_every_listed_machine_and_tells_borrowers(self):
        self.ok('borrow', 'win', 'x', who='aaaa')
        self.ok('borrow', 'mac', 'y', '--human', who=None)
        self.set_memory(7)
        self.watch(at(minutes=30))
        self.assertEqual(sorted(s[-1] for s in self.stops()), ['busi-vm-mac', 'busi-vm-win'])
        self.assertTrue(all(s[2:4] == ['-t', '120'] for s in self.stops()))
        self.assertEqual(len(self.sends('aaaa')), 1)
        self.assertIn('記憶體不足', self.sends('aaaa')[0][-1])
        self.assertEqual(len(self.sends()), 1)
        self.assertEqual(sorted(self.leases()), ['mac', 'win'])  # leases are kept
        self.assertIn('可用記憶體不足', self.refused('start', 'win', when=at(minutes=31)))


class HcomClaimTests(VmCase):
    """What hcom is told about who holds which machine (`hcom scope sync --source vm`)."""

    def claims(self):
        path = self.tmp / 'claims.json'
        return {c['id']: c for c in json.loads(path.read_text())} if path.exists() else None

    def hcom_mode(self, mode):
        (self.tmp / 'hcom-mode').write_text(mode)

    def test_borrow_extend_and_return_show_at_once(self):
        self.ok('borrow', 'win', '測試安裝程式')
        self.assertEqual(self.claims(), {'win': {
            'id': 'win', 'agent': 'aaaa', 'session_id': None, 'resource': 'win',
            'host': socket.gethostname(), 'purpose': '測試安裝程式',
            'until': '2026-11-17T03:00:00Z', 'ends_at': '2026-11-17T03:00:00Z'}})
        self.ok('borrow', 'mac', '別的事', who='bebe', env_extra={
            'HCOM_TOOL': 'codex', 'CODEX_THREAD_ID': 'mine', 'CLAUDE_CODE_SESSION_ID': 'starter'})
        self.assertEqual(self.claims()['mac']['session_id'], 'mine')
        self.ok('extend', 'win', '--hours', '2', when=at(hours=1))
        self.assertEqual({k: (c['agent'], c['until']) for k, c in self.claims().items()},
                         {'win': ('aaaa', '2026-11-17T05:00:00Z'),
                          'mac': ('bebe', '2026-11-17T03:00:00Z')})
        self.ok('return', 'win', when=at(hours=1))
        self.assertEqual(set(self.claims()), {'mac'})

    def test_reclaim_and_expiry_show_at_once(self):
        self.ok('borrow', 'win', 'x')
        self.ok('borrow', 'mac', 'y')
        self.ok('reclaim', 'win', '--to-human', who=None)
        self.assertEqual(self.claims()['win']['agent'], '使用者')
        self.ok('reclaim', 'win', '--stop', who=None)
        self.assertEqual(set(self.claims()), {'mac'})
        self.watch(at(hours=3, minutes=1))
        self.assertEqual(self.claims(), {})

    def test_a_machine_on_another_host_names_that_host(self):
        machines = self.machines()
        machines['far'] = dict(machines['win'], host='lab')
        (self.root / 'machines.index.json').write_text(json.dumps(vm.index_of(machines)))
        lease = vm.new_lease('aaaa', 'x', T0, 3, None)
        (self.root / 'leases.json').write_text(json.dumps({'leases': {
            'far': lease, 'android:lab-a35': dict(lease, host='lab')}}))
        found = vm.lease_claims(self.root, T0)
        self.assertEqual([(c['resource'], c['host']) for c in found],
                         [('android:lab-a35', 'lab'), ('far', 'lab')])

    def test_a_machine_that_could_not_be_stopped_stays_claimed_past_its_expiry(self):
        self.ok('borrow', 'win', 'x')
        self.update_docker(fail_stop=['busi-vm-win'])
        self.watch(at(hours=3, minutes=1))
        self.assertIn('stop_failed', self.leases()['win'])
        claim = self.claims()['win']
        self.assertEqual(claim['ends_at'], '2026-11-17T03:00:00Z')
        self.assertGreater(claim['until'], '2026-11-17T03:10:00Z')

    def test_a_failing_hanging_or_older_hcom_never_fails_an_action_and_the_watcher_repairs(self):
        self.ok('borrow', 'mac', 'z')
        for mode in ('fail', 'hang', 'old'):
            with self.subTest(mode):
                self.hcom_mode(mode)
                started = time.monotonic()
                result = self.vm('borrow', 'win', 'x')
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertLess(time.monotonic() - started, 8)
                self.assertEqual('hcom' in result.stderr, mode != 'old', result.stderr)
                self.assertEqual(set(self.claims()), {'mac'})
                self.hcom_mode('')
                self.watch(at(minutes=1))
                self.assertEqual(set(self.claims()), {'mac', 'win'})
                self.hcom_mode(mode)  # returned while hcom does not answer
                self.ok('return', 'win')
                self.assertEqual(set(self.claims()), {'mac', 'win'})
                self.hcom_mode('')
                self.watch(at(minutes=2))
                self.assertEqual(set(self.claims()), {'mac'})

    def test_the_watcher_repairs_while_another_action_holds_the_vm_lock(self):
        def wait_for(names):
            deadline = time.monotonic() + 15
            while set(self.claims() or {'none yet'}) != names and time.monotonic() < deadline:
                time.sleep(0.05)
            self.assertEqual(set(self.claims()), names)

        self.ok('borrow', 'win', 'x')
        self.hcom_mode('fail')
        self.ok('borrow', 'mac', 'y')
        self.hcom_mode('')
        watcher = self.spawn('watch', '--interval', '0.2', who=None)
        try:
            wait_for({'win', 'mac'})
            with open(self.root / '.lock', 'a') as lock:  # e.g. a two-minute shutdown
                fcntl.flock(lock, fcntl.LOCK_EX)
                leases = self.leases()  # returned, with the report to hcom missed
                leases.pop('mac')
                (self.root / 'leases.json').write_text(json.dumps({'leases': leases}))
                wait_for({'win'})
        finally:
            watcher.kill()
            watcher.wait()


class HungHcomTests(VmCase):
    """An hcom that does not answer never keeps other vm actions waiting for the vm lock."""

    def hcom_mode(self, mode):
        (self.tmp / 'hcom-mode').write_text(mode)

    def while_hanging(self, command, *action, when=None, who=None):
        """Run the action; while its `hcom <command>` hangs, another agent borrows and returns."""
        mark = self.tmp / f'hanging-{command}'
        proc = self.spawn(*action, when=when, who=who)
        try:
            deadline = time.monotonic() + 20
            while not mark.exists() and time.monotonic() < deadline:
                time.sleep(0.02)
            self.assertTrue(mark.exists(), f'hcom {command} was not called')
            with open(self.root / '.lock', 'a') as lock:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)  # raises when it is held
            self.ok('borrow', 'mac', 'y', who='bebe')
            self.ok('return', 'mac', who='bebe')
            self.assertIsNone(proc.poll(), f'hcom {command} no longer hung')
        finally:
            proc.kill()
            proc.wait()

    def test_the_report_of_a_borrow(self):
        self.hcom_mode('hang-scope')
        proc = self.spawn('borrow', 'win', 'x')
        mark = self.tmp / 'hanging-scope'
        while not mark.exists() and proc.poll() is None:
            time.sleep(0.01)
        with open(self.root / '.lock', 'a') as lock:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            self.assertIsNone(proc.poll())
        self.assertEqual(set(self.leases()), {'win'})
        self.assertEqual(proc.wait(), 0)

    def test_the_watchers_agent_list(self):
        self.ok('borrow', 'win', 'x')
        self.hcom_mode('hang')
        self.while_hanging('list', 'watch', '--once')

    def test_the_watchers_reminder(self):
        self.ok('borrow', 'win', 'x')
        self.hcom_mode('hang-send')
        self.while_hanging('send', 'watch', '--once', when=at(hours=2, minutes=55))
        self.assertTrue(self.leases()['win']['warned'])

    def test_the_notice_of_a_reclaim(self):
        self.ok('borrow', 'win', 'x')
        self.hcom_mode('hang-send')
        self.while_hanging('send', 'reclaim', 'win', '--stop')
        self.assertEqual(set(self.leases()), {'win'})  # stopped only after the notice

    def in_process(self, when):
        patched = mock.patch.dict(os.environ, self.env(None, when), clear=True)
        patched.start()
        self.addCleanup(patched.stop)
        self.addCleanup(vm.ROOT.__setitem__, 'path', None)
        return vm.Vm(self.root)

    def test_a_reclaim_leaves_a_lease_that_changed_hands_during_the_notice(self):
        self.ok('borrow', 'win', 'x')
        found = self.in_process(at(minutes=1))

        def meanwhile(name, text):
            self.ok('return', 'win', who='aaaa')
            self.ok('borrow', 'win', 'mine now', who='bebe', when=at(minutes=1))
        with mock.patch.object(found.hcom, 'send', side_effect=meanwhile), \
                self.assertRaises(vm.Refused):
            found.reclaim('win', False, None, None)
        self.assertEqual(self.leases()['win']['borrower'], 'bebe')
        self.assertTrue(self.running('busi-vm-win'))

    def test_an_agent_list_read_long_before_the_lock_takes_nothing_back(self):
        self.ok('borrow', 'win', 'x', '--hours', '5')
        self.set_present('bebe')
        self.watch(at(minutes=1))
        found = self.in_process(at(minutes=40))
        with mock.patch.object(vm, 'PRESENT_SECONDS', -1):
            found.watch_once()
        self.assertEqual(set(self.leases()), {'win'})
        found.watch_once()
        self.assertEqual(self.leases(), {})


class ReviewFixTests(VmCase):
    def test_low_memory_does_not_pause_expiry(self):
        self.ok('borrow', 'win', 'x')
        self.set_memory(4)
        self.watch(at(minutes=30))
        self.watch(at(hours=3))
        self.assertEqual(self.leases(), {})
        self.assertIn('到期', [e['reason'] for e in self.log() if e['action'] == 'release'])

    def test_low_memory_stop_keeps_a_pending_return_release(self):
        self.ok('borrow', 'win', 'x')
        self.update_docker(fail_stop=['busi-vm-win'])
        self.refused('return', 'win')
        self.update_docker(fail_stop=[])
        self.set_memory(4)
        self.watch(at(minutes=5))
        self.assertEqual(self.leases(), {})
        self.assertIn('借用已清除', self.sends('aaaa')[-1][-1])

    def test_failed_low_memory_stop_is_tried_once_per_round(self):
        self.ok('borrow', 'win', 'x')
        self.update_docker(fail_stop=['busi-vm-win'])
        self.set_memory(4)
        self.watch(at(minutes=5))
        self.assertEqual(len(self.stops()), 1)
        self.watch(at(minutes=6))
        self.assertEqual(len(self.stops()), 2)
        self.assertEqual(self.leases()['win']['stop_failed']['release'], False)

    def test_extending_a_failed_stop_lease_keeps_it_after_the_retry(self):
        self.ok('borrow', 'win', 'x')
        self.update_docker(fail_stop=['busi-vm-win'])
        self.watch(at(hours=3))
        self.ok('extend', 'win', '--hours', '2', when=at(hours=3, minutes=1))
        self.update_docker(fail_stop=[])
        self.watch(at(hours=3, minutes=2))
        self.assertEqual(self.leases()['win']['borrower'], 'aaaa')
        self.assertNotIn('stop_failed', self.leases()['win'])

    def test_running_machine_without_a_lease_cannot_be_borrowed_until_stopped(self):
        self.set_docker({'busi-vm-win': {'running': True}, 'busi-vm-mac': {'running': False}})
        self.assertIn('看守程式會把它關機', self.refused('borrow', 'win', 'x'))
        self.watch(at())
        self.ok('borrow', 'win', 'x')


class ReclaimTests(VmCase):
    def test_reclaim_notifies_first_then_hands_to_the_user(self):
        self.ok('borrow', 'win', 'x')
        self.ok('reclaim', 'win', '--to-human', who=None, when=at(minutes=5))
        self.assertEqual(self.calls()[-1][:3], ['hcom', 'send', '@aaaa'])
        self.assertIn('強制收回', self.calls()[-1][-1])
        lease = self.leases()['win']
        self.assertEqual((lease['borrower'], lease['human']), ('使用者', True))
        self.assertTrue(self.running('busi-vm-win'))

    def test_reclaim_notifies_first_then_stops(self):
        self.ok('borrow', 'win', 'x')
        self.ok('reclaim', 'win', '--stop', who=None)
        kinds = [c[:2] for c in self.calls()]
        self.assertLess(kinds.index(['hcom', 'send']), kinds.index(['docker', 'stop']))
        self.assertEqual(self.leases(), {})
        self.assertFalse(self.running('busi-vm-win'))


class LogTests(VmCase):
    def test_every_watcher_action_is_logged_with_utc_time_machine_borrower_reason(self):
        self.ok('borrow', 'win', 'x', who='aaaa')
        self.ok('borrow', 'mac', 'y', who='bebe')
        self.set_present('aaaa')
        self.watch(at(minutes=1))
        self.watch(at(minutes=32))  # bebe gone over 30 minutes
        self.watch(at(minutes=171))  # reminder for aaaa
        self.update_docker(fail_stop=['busi-vm-win'])
        self.watch(at(hours=3))  # expiry, stop fails
        self.watch(at(hours=3, minutes=1))  # retry
        self.update_docker(fail_stop=[])
        self.set_memory(5)
        self.ok('reclaim', 'win', '--to-human', who=None, when=at(hours=3, minutes=2))
        self.ok('start', 'win', '--human', who=None, when=at(hours=3, minutes=2))
        self.watch(at(hours=3, minutes=3))  # low memory
        watcher = [e for e in self.log() if e['by'] == 'watch']
        actions = {e['action'] for e in watcher}
        self.assertTrue({'absent', 'stop', 'remind', 'stop-failed', 'retry-stop',
                         'low-memory'} <= actions, actions)
        reasons = ' '.join(e['reason'] for e in watcher)
        for word in ('離開 HCOM 超過 30 分鐘', '到期', '10 分鐘後到期', '低於 8G'):
            self.assertIn(word, reasons)
        for entry in watcher:
            self.assertRegex(entry['time'], r'^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$')
            self.assertIn('machine', entry)
            self.assertIn('borrower', entry)
            self.assertTrue(entry['reason'])
        stopped = [e for e in watcher if e['action'] == 'stop']
        self.assertTrue(all(e['machine'] and e['borrower'] for e in stopped))


class FailureMessageTests(VmCase):
    def test_every_refusal_exits_nonzero_with_a_reason_and_a_next_step(self):
        self.ok('borrow', 'win', 'x')
        cases = [
            (['borrow', 'win', 'y'], {'who': 'bebe'}, '借用中', 'vm list'),
            (['borrow', 'win', 'y'], {}, '你已經借了', 'vm extend'),
            (['borrow', 'nope', 'y'], {}, '不在機器清單上', 'vm add'),
            (['borrow', 'mac', ' '], {}, '用途是空的', 'vm borrow'),
            (['borrow', 'mac', 'y', '--hours', '0'], {}, '最多 8 小時', '--hours'),
            (['extend', 'mac'], {}, '沒有人借用', 'vm borrow'),
            (['extend', 'win', '--hours', '8'], {}, '超過現在起 8 小時', '--hours'),
            (['return', 'win'], {'who': 'bebe'}, '只有借用者', 'vm '),
            (['start', 'mac'], {}, '沒有人借用', 'vm borrow'),
            (['borrow', 'mac', 'y'], {'who': None}, 'HCOM_INSTANCE_NAME', 'HCOM 下執行'),
            (['reclaim', 'mac', '--stop'], {'who': None}, '沒有人借用', 'vm borrow --human'),
            (['add', 'Bad!', '--container', 'c', '--memory-gb', '1', '--ssh-host', 'h',
              '--purpose', 'p'], {}, '機器名只能用', '換個名字'),
            (['add', 'win', '--container', 'c', '--memory-gb', '1', '--ssh-host', 'h',
              '--purpose', 'p'], {}, '已經在機器清單上', 'vm borrow'),
            (['add', 'new', '--container', 'busi-vm-mac', '--memory-gb', '1', '--ssh-host',
              'h', '--purpose', 'p'], {}, '已經登記給別的機器', '換一個'),
        ]
        for args, kw, reason, step in cases:
            err = self.refused(*args, **kw)
            self.assertIn(reason, err, args)
            self.assertIn(step, err, args)
        self.set_docker({'busi-vm-win': {'running': True}})
        out = self.ok('borrow', 'mac', 'y', who='bebe')  # mac's container is gone: lease only
        self.assertIn('不存在', out)
        self.assertIn('create.sh', out)
        self.assertIn('vm start mac', out)
        self.assertEqual(self.leases()['mac']['borrower'], 'bebe')
        self.assertIsNone(self.leases()['mac']['powered_on_at'])
        self.assertNotIn(['docker', 'start', 'busi-vm-mac'], self.starts())
        err = self.refused('borrow', 'mac', 'z')
        self.assertIn('bebe', err)
        self.assertIn('create.sh', self.refused('start', 'mac', who='bebe'))
        self.set_docker({'busi-vm-win': {'running': True}, 'busi-vm-mac': {'running': False}})
        self.ok('start', 'mac', who='bebe')  # after docker create from create.sh
        self.assertTrue(self.running('busi-vm-mac'))


ENGINE = '/fake-sdk/emulator/qemu/linux-x86_64/qemu-system-x86_64-headless'
ISOLATED = {'ADB_USB': '0', 'ADB_MDNS': '0', 'ADB_EMU': '0'}


class AndroidCase(VmCase):
    def tearDown(self):
        # vm never reaches the default 5037 server: every adb call names a lease's own server.
        for call in self.calls('adb'):
            self.assertEqual(call[1], '-P', call)
            self.assertIn(int(call[2]), vm.ADB_SERVER_PORTS, call)
        self.assertEqual(self.android().get('registered_5037', []), [])

    def running_emulator(self, pid, avd, port=None, env=None):
        """A fake emulator process the vm did not start."""
        state = self.android()
        state['procs'][str(pid)] = [ENGINE, '-avd', avd] + (['-port', str(port)] if port else [])
        state.setdefault('env', {})[str(pid)] = env or {}
        self.write_android(state)

    def add_process(self, pid, argv, env=None, port=None):
        """Another program; `port` makes it listen there."""
        state = self.android()
        state['procs'][str(pid)] = argv
        state.setdefault('env', {})[str(pid)] = env or {}
        if port:
            state.setdefault('listeners', []).append({'port': port, 'pid': pid})
        self.write_android(state)

    def drop_process(self, pid):
        state = self.android()
        state['procs'].pop(str(pid))
        state['listeners'] = [i for i in state.get('listeners', []) if i.get('pid') != pid]
        self.write_android(state)

    def servers(self):
        """{port: (pid, env)} of the fake adb servers running now."""
        state = self.android()
        return {fake_android.server_port(argv): (int(pid), state['env'].get(pid, {}))
                for pid, argv in state['procs'].items() if fake_android.server_port(argv)}

    def emulator_env(self, avd):
        state = self.android()
        return next(state['env'].get(pid, {}) for pid, argv in state['procs'].items()
                    if fake_android.avd_of(argv) == avd)

    def registered(self):
        """{AVD: adb server port it is registered with}."""
        state = self.android()
        ports = {str(pid): port for port, (pid, _) in self.servers().items()}
        return {fake_android.avd_of(state['procs'][pid]): ports.get(server)
                for pid, server in state.get('registered', {}).items() if pid in state['procs']}

    def adb(self):
        """adb calls other than vm's own server start and device reads."""
        return [r for r in self.calls('adb')
                if r[3:] not in (['devices'], ['devices', '-l'], ['start-server'])]

    def device_reads(self, port):
        return [r for r in self.calls('adb') if r[1:4] == ['-P', str(port), 'devices']]

    def consoles(self):
        return self.calls('console')

    def kills(self):
        return self.calls('kill')

    def in_process(self, who='aaaa'):
        """A Vm object in this process, wired to the same fakes as the subprocess runs."""
        saved = dict(os.environ)
        self.addCleanup(lambda: (os.environ.clear(), os.environ.update(saved)))
        os.environ.clear()
        os.environ.update(self.env(who))
        self.addCleanup(vm.ROOT.__setitem__, 'path', None)
        return vm.Vm(self.root)

    def vm_adb(self, *args, who='aaaa', avd='pixel'):
        return self.vm('adb', 'android', '--avd', avd, '--', *args, who=who)

    def lease(self, avd='pixel'):
        return self.leases()[f'android:{avd}']


class AndroidBorrowTests(AndroidCase):
    def test_borrow_starts_an_isolated_server_then_the_avd_registered_only_with_it(self):
        out = self.ok('borrow', 'android', '測試登入', '--avd', 'pixel')
        self.assertIn('模擬器名稱 emulator-5600', out)
        self.assertIn('vm adb android --avd pixel -- install app.apk', out)
        self.assertNotIn('adb -s', out)
        self.assertEqual(self.calls('emulator'), [['emulator', '-avd', 'pixel', '-port', '5600',
                                                   '-no-window', '-no-audio', '-no-boot-anim',
                                                   '-gpu', 'swiftshader_indirect']])
        lease = self.lease()
        self.assertRegex(lease['lease_id'], r'^[0-9a-f]{16}$')
        pid, env = self.servers()[5700]
        self.assertEqual(env, {**ISOLATED, 'ANDROID_ADB_SERVER_PORT': '5700',
                               'VM_ADB_LEASE': lease['lease_id']})
        self.assertEqual(self.emulator_env('pixel'), env)  # its own adb calls stay isolated too
        self.assertEqual((lease['adb_port'], lease['adb_pid'], lease['adb_started_at']),
                         (5700, pid, '2026-11-17T00:00:00Z'))
        self.assertNotIn('starting', lease)
        self.assertEqual((lease['borrower'], lease['purpose'], lease['serial'], lease['port']),
                         ('aaaa', '測試登入', 'emulator-5600', 5600))
        self.assertEqual(self.registered(), {'pixel': 5700})
        self.assertEqual(self.calls('adb')[0], ['adb', '-P', '5700', 'start-server'])
        self.assertGreaterEqual(len(self.device_reads(5700)), 2)  # after the server, after boot
        self.assertIn('android:pixel：開機中', self.ok('list', when=at(minutes=5)))
        out = self.ok('list', when=at(minutes=20))
        self.assertIn('android:pixel：執行中｜借用者 aaaa｜用途 測試登入｜到期 2026-11-17 11:00（台北）'
                      '（剩 2 小時 40 分）｜模擬器名稱 emulator-5600', out)
        out = self.ok('status', 'android', '--avd', 'pixel', when=at(minutes=20))
        self.assertIn('vm adb android --avd pixel -- <adb 參數>', out)
        self.assertIn('模擬器名稱 emulator-5600', out)
        self.assertNotIn('adb -s', out)
        self.assertNotIn('win', out)

    def test_two_borrows_get_their_own_ports_servers_and_marks(self):
        self.ok('borrow', 'android', 'x', '--avd', 'pixel')
        err = self.refused('borrow', 'android', 'y', '--avd', 'pixel', who='bebe')
        self.assertIn('aaaa 借用中', err)
        self.ok('borrow', 'android', 'y', '--avd', 'tablet', who='bebe')
        self.assertEqual(self.emulators(), {'pixel': 5600, 'tablet': 5602})
        self.assertEqual(self.registered(), {'pixel': 5700, 'tablet': 5701})
        marks = {port: env['VM_ADB_LEASE'] for port, (_, env) in self.servers().items()}
        self.assertEqual(marks, {5700: self.lease()['lease_id'],
                                 5701: self.lease('tablet')['lease_id']})
        self.assertNotEqual(marks[5700], marks[5701])
        self.assertIn('你已經借了', self.refused('borrow', 'android', 'z', '--avd', 'pixel'))

    def test_ports_in_use_are_skipped_without_asking_any_adb_server(self):
        self.add_process(800, ['/usr/bin/headscale'], port=5601)  # the adb port of console 5600
        self.add_process(801, ['/usr/bin/other'], port=5700)
        self.ok('borrow', 'android', 'x', '--avd', 'pixel', who='bebe')
        self.assertEqual(self.emulators()['pixel'], 5602)
        self.assertEqual(self.lease()['adb_port'], 5701)
        self.assertEqual(self.kills(), [])

    def test_unknown_avd_is_refused_with_the_borrowable_names(self):
        err = self.refused('borrow', 'android', 'x', '--avd', 'nexus')
        self.assertIn('找不到模擬器「nexus」', err)
        self.assertIn('bare、pixel、tablet', err)
        self.assertIn(str(self.avd_dirs[0]), err)
        self.assertIn('--avd', self.refused('borrow', 'android', 'x'))
        self.assertEqual(self.leases(), {})
        out = self.ok('list', 'android')
        for name in ('android:bare：關機｜沒有人借用', 'android:pixel：關機', 'android:tablet：關機'):
            self.assertIn(name, out)

    def test_an_avd_in_two_folders_or_without_its_image_is_refused(self):
        self.make_avd('pixel', self.avd_dirs[1], 'hw.ramSize=2G')
        self.assertIn('分不出', self.refused('borrow', 'android', 'x', '--avd', 'pixel'))
        self.make_avd('old', self.avd_dirs[0], '', image='system-images/android-29/x/')
        err = self.refused('borrow', 'android', 'x', '--avd', 'old')
        self.assertIn('system-images/android-29/x/', err)
        self.assertIn('sdkmanager', err)
        self.assertEqual(self.calls('emulator'), [])

    def test_extra_emulator_args_are_passed_but_vm_owned_ones_are_refused(self):
        err = self.refused('borrow', 'android', 'x', '--avd', 'pixel',
                           '--emulator-args', '-port 5600')
        self.assertIn('-port', err)
        self.ok('borrow', 'android', 'x', '--avd', 'pixel', '--emulator-args', '-cores 2')
        self.assertEqual(self.calls('emulator')[-1][-2:], ['-cores', '2'])
        self.assertEqual(self.lease()['emulator_args'], ['-cores', '2'])

    def test_the_lease_key_form_works_for_extend_and_return(self):
        self.ok('borrow', 'android', 'x', '--avd', 'pixel')
        self.ok('extend', 'android:pixel', '--hours', '1')
        self.assertEqual(self.lease()['expires_at'], '2026-11-17T04:00:00Z')
        self.assertIn('只有借用者', self.refused('return', 'android', '--avd', 'pixel', who='bebe'))
        self.ok('return', 'android:pixel')
        self.assertEqual(self.emulators(), {})
        self.assertEqual(self.servers(), {})
        self.assertEqual(self.leases(), {})

    def test_start_reboots_a_borrowed_emulator_that_is_off(self):
        self.ok('borrow', 'android', 'x', '--avd', 'pixel', '--emulator-args', '-cores 2')
        self.set_android({})  # emulator and server both gone
        out = self.ok('start', 'android', '--avd', 'pixel')
        self.assertIn('emulator-5600', out)
        self.assertIn('vm adb android --avd pixel', out)
        self.assertEqual(self.calls('emulator')[-1][-2:], ['-cores', '2'])
        self.assertEqual(self.registered(), {'pixel': 5700})
        self.assertIn('已經在執行', self.ok('start', 'android', '--avd', 'pixel'))

    def test_at_words_and_avd_equals_are_read_like_the_emulator_reads_them(self):
        self.assertEqual(vm.emulator_avd(['/sdk/emulator/emulator', '@pixel']), 'pixel')
        self.assertEqual(vm.emulator_avd([ENGINE, '-avd=pixel']), 'pixel')
        self.assertIsNone(vm.emulator_avd(['/usr/bin/qemu-system-x86_64', '-name', '@win']))
        self.assertIsNone(vm.emulator_avd(['/sdk/emulator/emulator', '-x', '@pixel']))


class AndroidBootFailureTests(AndroidCase):
    def assert_retryable(self, avd='pixel'):
        lease = self.lease(avd)
        self.assertIsNone(lease['powered_on_at'])
        self.assertNotIn('starting', lease)
        self.assertNotIn('stop_failed', lease)
        self.assertNotIn(avd, self.emulators())
        self.assertNotIn(lease['adb_port'], self.servers())

    def test_an_emulator_that_will_not_start_leaves_a_retryable_lease_and_no_server(self):
        self.update_android(fail_start=['pixel'])
        err = self.refused('borrow', 'android', 'x', '--avd', 'pixel')
        self.assertIn('借用保留', err)
        self.assertIn('broken system image', err)
        self.assertIn('vm start android --avd pixel', err)
        self.assert_retryable()
        self.assertIn('boot-failed', [e['action'] for e in self.log()])
        self.update_android(fail_start=[])
        self.ok('start', 'android', '--avd', 'pixel')
        self.assertEqual(self.registered(), {'pixel': 5700})

    def test_an_emulator_that_dies_right_after_it_appears_is_cleaned_up(self):
        self.update_android(crash_after_start=['pixel'])
        self.assertIn('隨即結束', self.refused('borrow', 'android', 'x', '--avd', 'pixel'))
        self.assert_retryable()
        failed = [e for e in self.log() if e['action'] == 'boot-failed'][-1]
        self.assertEqual(failed['route'], 'not-running')

    def test_no_own_emulator_on_the_server_after_the_wait_is_a_failed_boot(self):
        self.update_android(unregistered=['pixel'])
        err = self.refused('borrow', 'android', 'x', '--avd', 'pixel')
        self.assertIn('仍沒有自己的模擬器 emulator-5600', err)
        self.assert_retryable()
        self.assertIn('仍沒有自己的模擬器', self.sends('aaaa')[0][-1])
        self.assertEqual(self.consoles(), [['console', '5600', 'pixel']])

    def test_an_interrupted_boot_is_recognised_by_the_mark_and_cleaned_by_start(self):
        self.ok('borrow', 'android', 'x', '--avd', 'pixel')
        old_server = self.servers()[5700][0]
        leases = self.leases()  # killed after the server started, before its PID was written
        leases['android:pixel'].update(starting=True, adb_pid=None, adb_started_at=None)
        (self.root / 'leases.json').write_text(json.dumps({'leases': leases}))
        self.ok('start', 'android', '--avd', 'pixel')
        self.assertIn(['kill', '-TERM', str(old_server)], self.kills())
        self.assertEqual(self.consoles(), [['console', '5600', 'pixel']])
        lease = self.lease()
        self.assertNotIn('starting', lease)
        self.assertNotEqual(lease['adb_pid'], old_server)
        self.assertEqual(self.registered(), {'pixel': 5700})

    def test_the_watcher_cleans_an_interrupted_boot_and_tells_the_borrower(self):
        self.ok('borrow', 'android', 'x', '--avd', 'pixel')
        leases = self.leases()
        leases['android:pixel'].update(starting=True, adb_pid=None)
        (self.root / 'leases.json').write_text(json.dumps({'leases': leases}))
        self.watch(at(minutes=1))
        self.assert_retryable()
        self.assertIn('開機中途被中斷', self.sends('aaaa')[0][-1])

    def test_an_unmarked_program_on_the_old_server_port_is_left_alone_on_retry(self):
        self.ok('borrow', 'android', 'x', '--avd', 'pixel')
        self.set_android({})
        self.add_process(777, ['adb', '-L', 'tcp:5700', 'fork-server', 'server'],
                         env={'ADB_USB': '0'}, port=5700)  # someone else's server, no mark
        self.ok('start', 'android', '--avd', 'pixel')
        self.assertIn('777', self.android()['procs'])
        self.assertEqual(self.kills(), [])
        self.assertEqual(self.lease()['adb_port'], 5701)
        self.assertEqual(self.registered(), {'pixel': 5701})

    def test_a_client_started_server_after_the_check_is_still_recognised_and_ended(self):
        self.ok('borrow', 'android', 'x', '--avd', 'pixel')
        recorded = self.lease()['adb_pid']
        self.drop_process(recorded)
        # A client (e.g. the emulator's own adb) starts a server by itself: same port, same mark.
        env = {**os.environ, **ISOLATED, 'ANDROID_ADB_SERVER_PORT': '5700',
               'VM_ADB_LEASE': self.lease()['lease_id'], 'FAKE_ANDROID_STATE':
               str(self.android_state), 'FAKE_EVENTS': str(self.tmp / 'other-events'),
               'FAKE_PROC': str(self.proc)}
        subprocess.run([sys.executable, str(TESTS / 'fake_android.py'), 'adb', '-P', '5700',
                        'start-server'], env=env, check=True, capture_output=True)
        newcomer = self.servers()[5700][0]
        self.assertNotEqual(newcomer, recorded)
        self.ok('return', 'android', '--avd', 'pixel')
        self.assertIn(['kill', '-TERM', str(newcomer)], self.kills())
        self.assertEqual(self.servers(), {})
        self.assertEqual(self.leases(), {})


class AndroidAdbTests(AndroidCase):
    def test_vm_adb_adds_the_own_server_and_serial_and_returns_the_adb_exit_code(self):
        self.ok('borrow', 'android', 'x', '--avd', 'pixel')
        result = self.vm_adb('shell', 'pm', 'list', 'packages')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('fake adb ran shell pm list packages on emulator-5600 via 5700', result.stdout)
        self.assertEqual(self.adb(), [['adb', '-P', '5700', '-s', 'emulator-5600', 'shell', 'pm',
                                       'list', 'packages']])
        self.assertEqual(self.vm_adb('shell', 'ls', '-s', '-e').returncode, 0)  # after the command
        self.update_android(adb_exit=3)
        self.assertEqual(self.vm_adb('shell', 'false').returncode, 3)

    def test_vm_adb_refuses_the_listed_commands_and_options_with_the_reason(self):
        self.ok('borrow', 'android', 'x', '--avd', 'pixel')
        before = len(self.calls('adb'))
        cases = {('connect', '10.0.0.5:5555'): '網路', ('pair', 'x'): '配對',
                 ('disconnect',): '網路連線', ('tcpip', '5555'): '網路連線', ('mdns', 'check'): '網路',
                 ('kill-server',): 'vm 自己管理', ('start-server',): 'vm 自己管理',
                 ('-d', 'shell'): 'USB', ('-e', 'shell'): '模擬器',
                 ('-s', 'R58M123', 'shell'): '模擬器名稱', ('-sR58M123', 'shell'): '模擬器名稱',
                 ('-P', '5037', 'devices'): '服務埠', ('-P5037', 'devices'): '服務埠',
                 ('-H', 'host', 'devices'): '別台主機', ('-L', 'tcp:5037', 'devices'): '別的 adb',
                 ('-a', 'shell'): '所有網路介面'}
        for args, reason in cases.items():
            result = self.vm_adb(*args)
            self.assertEqual(result.returncode, 1, args)
            self.assertIn(reason, result.stderr, args)
            self.assertIn('vm adb 不接受', result.stderr, args)
        self.assertIn('沒有 adb 參數', self.vm_adb().stderr)
        self.assertEqual(len(self.calls('adb')), before)

    def test_vm_adb_is_for_the_borrower_of_a_running_emulator_only(self):
        self.assertIn('沒有人借用', self.vm_adb('devices').stderr)
        self.ok('borrow', 'android', 'x', '--avd', 'pixel')
        self.assertIn('只有借用者', self.vm_adb('devices', who='bebe').stderr)
        self.assertIn('只用在 Android', self.vm('adb', 'win', '--', 'devices').stderr)
        self.set_android({})
        self.assertIn('vm start android --avd pixel', self.vm_adb('devices').stderr)
        self.assertEqual(self.adb(), [])

    def test_vm_adb_restarts_a_vanished_server_isolated_before_the_command(self):
        self.ok('borrow', 'android', 'x', '--avd', 'pixel')
        self.update_android(reregister=True)
        old = self.lease()['adb_pid']
        self.drop_process(old)
        result = self.vm_adb('install', 'app.apk')
        self.assertEqual(result.returncode, 0, result.stderr)
        pid, env = self.servers()[5700]
        self.assertEqual(env, {**ISOLATED, 'ANDROID_ADB_SERVER_PORT': '5700',
                               'VM_ADB_LEASE': self.lease()['lease_id']})
        self.assertEqual(self.lease()['adb_pid'], pid)
        self.assertIn('adb-restart', [e['action'] for e in self.log()])

    def test_a_restarted_server_the_emulator_does_not_rejoin_fails_like_a_boot(self):
        self.ok('borrow', 'android', 'x', '--avd', 'pixel')
        self.drop_process(self.lease()['adb_pid'])
        result = self.vm_adb('install', 'app.apk')
        self.assertEqual(result.returncode, 1)
        self.assertIn('仍沒有自己的模擬器', result.stderr)
        self.assertEqual(self.emulators(), {})
        self.assertEqual(self.servers(), {})
        self.assertIsNone(self.lease()['powered_on_at'])
        self.assertIn('仍沒有自己的模擬器', self.sends('aaaa')[0][-1])
        self.assertEqual(self.adb(), [])

    def test_another_program_on_the_server_port_is_left_alone_and_reported_once(self):
        self.ok('borrow', 'android', 'x', '--avd', 'pixel')
        self.drop_process(self.lease()['adb_pid'])
        self.add_process(777, ['/usr/bin/nc', '-l', '5700'], port=5700)
        for _ in range(2):
            result = self.vm_adb('devices')
            self.assertEqual(result.returncode, 1)
            self.assertIn('被別的程式占用（pid 777）', result.stderr)
        self.assertIn('777', self.android()['procs'])
        self.assertEqual(self.kills(), [])
        self.assertEqual(self.adb(), [])
        self.assertEqual(len(self.sends('aaaa')), 1)

    def test_a_port_taken_at_boot_is_left_alone_and_reported(self):
        self.ok('borrow', 'android', 'x', '--avd', 'pixel')
        self.set_android({})  # emulator and server gone; another program wins the port race
        self.add_process(777, ['/usr/bin/nc', '-l', '5700'], port=5700)
        machine = self.in_process()
        leases = machine.store.leases()
        error = machine._boot_steps('android:pixel', leases, leases['android:pixel'], 5600, [],
                                    'aaaa')
        self.assertIn('被別的程式占用（pid 777）', error)
        self.assertIn('被別的程式占用', self.sends('aaaa')[-1][-1])
        self.assertIn('777', self.android()['procs'])
        self.assertEqual(self.kills(), [])
        self.assertEqual(self.calls('emulator')[1:], [])

    def test_an_old_lease_without_its_own_server_is_refused(self):
        self.running_emulator(900, 'pixel', 5554)
        leases = {'android:pixel': {**vm.new_lease('aaaa', 'x', T0, 3, None), 'kind': 'android',
                                    'avd': 'pixel', 'avd_home': str(self.avd_dirs[0]),
                                    'sdk': str(self.sdk), 'memory_gb': 4.0, 'port': 5554,
                                    'serial': 'emulator-5554', 'emulator_args': []}}
        (self.root / 'leases.json').write_text(json.dumps({'leases': leases}))
        self.assertIn('舊借用', self.vm_adb('devices').stderr)
        self.assertIn('vm return 後重借', self.ok('status', 'android', '--avd', 'pixel'))


class AndroidAdbRetryTests(AndroidCase):
    """D6: pull/push/install after the emulator's link to its adb server dropped."""

    def setUp(self):
        super().setUp()
        self.ok('borrow', 'android', 'x', '--avd', 'pixel')
        self.update_android(remote_files={'/sdcard/big.bin': 1000})
        self.out = self.tmp / 'out.bin'

    def runs(self, word):
        return [r for r in self.adb() if r[5:6] == [word]]

    def retry_lines(self, result):
        return [line for line in result.stderr.splitlines() if '次重試' in line]

    def test_a_dropped_pull_is_retried_once_and_checked_by_size(self):
        self.update_android(drops=1)
        result = self.vm_adb('pull', '/sdcard/big.bin', str(self.out))
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.out.stat().st_size, 1000)
        self.assertEqual(len(self.runs('pull')), 2)
        lines = self.retry_lines(result)
        self.assertEqual(len(lines), 1)
        self.assertIn('transport 1→2', lines[0])
        self.assertIn('第 1/2 次重試 pull', lines[0])
        self.assertTrue(any(r[5:7] == ['shell', 'stat'] for r in self.adb()))
        self.assertIn('1 file pulled', result.stdout)  # adb's output still comes through

    def test_a_pull_that_keeps_dropping_stops_after_two_retries(self):
        self.update_android(drops=5)
        result = self.vm_adb('pull', '/sdcard/big.bin', str(self.out))
        self.assertEqual(result.returncode, 1)
        self.assertEqual(len(self.runs('pull')), 3)
        self.assertEqual(len(self.retry_lines(result)), 2)
        self.assertIn('重試 2 次仍失敗', result.stderr)

    def test_a_pull_that_wrote_too_few_bytes_is_retried(self):
        self.update_android(short_pull=1)
        result = self.vm_adb('pull', '/sdcard/big.bin', str(self.tmp))  # into a folder
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('999 位元組，裝置上是 1000 位元組', self.retry_lines(result)[0])
        self.assertEqual((self.tmp / 'big.bin').stat().st_size, 1000)

    def test_the_emulator_coming_back_late_is_waited_for(self):
        self.update_android(drops=1, drop_absent_reads=3)
        result = self.vm_adb('pull', '/sdcard/big.bin', str(self.out))
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(len(self.runs('pull')), 2)

    def test_an_emulator_not_back_within_five_seconds_is_not_retried(self):
        self.update_android(drops=1, drop_absent_reads=1000)
        result = self.vm_adb('pull', '/sdcard/big.bin', str(self.out))
        self.assertEqual(result.returncode, 1)
        self.assertEqual(len(self.runs('pull')), 1)
        self.assertIn('5 秒內沒有重新出現', result.stderr)

    def test_push_and_install_are_retried_only_when_nothing_was_sent(self):
        apk = self.tmp / 'app.apk'
        apk.write_bytes(b'apk' * 10)
        self.update_android(not_found=1)  # the very first request found no device
        result = self.vm_adb('push', str(apk), '/sdcard/app.apk')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(len(self.runs('push')), 2)
        self.assertEqual(len(self.retry_lines(result)), 1)
        self.update_android(not_found=1)
        self.assertEqual(self.vm_adb('install', str(apk)).returncode, 0)
        self.assertEqual(len(self.runs('install')), 2)

    def test_a_drop_after_push_or_install_was_sent_is_reported_uncertain(self):
        apk = self.tmp / 'app.apk'
        apk.write_bytes(b'apk' * 10)
        self.update_android(drops=1)
        result = self.vm_adb('install', str(apk))
        self.assertEqual(result.returncode, 1)
        self.assertEqual(len(self.runs('install')), 1)
        self.assertIn('結果不確定', result.stderr)
        self.assertEqual(self.retry_lines(result), [])
        # Why: on this fake (as on devices that refuse a plain reinstall) repeating it fails.
        again = self.vm_adb('install', str(apk))
        self.assertIn('INSTALL_FAILED_ALREADY_EXISTS', again.stderr)
        self.update_android(drops=1)
        result = self.vm_adb('push', str(apk), '/sdcard/app.apk')
        self.assertEqual((result.returncode, len(self.runs('push'))), (1, 1))
        self.assertIn('結果不確定', result.stderr)

    def test_other_commands_and_adb_errors_are_not_retried(self):
        result = self.vm_adb('pull', '/sdcard/missing.bin', str(self.out))
        self.assertEqual(result.returncode, 1)
        self.assertEqual(len(self.runs('pull')), 1)
        self.assertNotIn('vm：', result.stderr)
        self.update_android(drops=1, adb_exit=1)
        result = self.vm_adb('shell', 'cat', '/sdcard/big.bin')
        self.assertEqual(result.returncode, 1)
        self.assertEqual(len(self.runs('shell')), 1)
        self.assertEqual(self.retry_lines(result), [])

    def test_a_failed_size_check_never_ends_with_exit_code_zero(self):
        self.update_android(short_pull=3)
        result = self.vm_adb('pull', '/sdcard/big.bin', str(self.out))
        self.assertEqual(result.returncode, 1)  # adb said 0 three times, the size never matched
        self.assertIn('重試 2 次仍失敗', result.stderr)
        self.update_android(short_pull=1)  # a check that refuses the retry still exits 1
        machine = self.in_process()
        real = machine.android.server

        def taken_on_retry(lease, calls=[]):
            calls.append(1)
            return real(lease) if len(calls) <= 2 else ('foreign', [777])
        machine.android.server = taken_on_retry
        sink = io.TextIOWrapper(io.BytesIO())
        with mock.patch.object(sys, 'stdout', sink):
            code = machine.adb('android', ['pull', '/sdcard/big.bin', str(self.out)], False,
                               'pixel')
        self.assertEqual(code, 1)

    def test_install_multiple_is_not_retried(self):
        self.update_android(adb_exit=1)
        result = self.vm_adb('install-multiple', 'a.apk', 'b.apk')
        self.assertEqual(result.returncode, 1)
        self.assertEqual(len(self.runs('install-multiple')), 1)
        self.assertEqual(self.retry_lines(result), [])

    def test_a_lease_that_changes_between_attempts_stops_the_retries(self):
        self.update_android(drops=1, drop_returns_lease=True)
        result = self.vm_adb('pull', '/sdcard/big.bin', str(self.out))
        self.assertEqual(result.returncode, 1)
        self.assertEqual(len(self.runs('pull')), 1)
        self.assertIn('不再重試', result.stderr)

    def test_a_stranger_on_the_server_before_a_retry_stops_the_lease(self):
        self.update_android(drops=1, drop_adds_extra=5700)
        result = self.vm_adb('pull', '/sdcard/big.bin', str(self.out))
        self.assertEqual(result.returncode, 1)
        self.assertEqual(len(self.runs('pull')), 1)
        self.assertIn('多出不明裝置', result.stderr)
        self.assertEqual(self.emulators(), {})
        self.assertEqual(self.servers(), {})
        self.assertIn('adb-halted', [e['action'] for e in self.log()])

    def test_a_port_held_by_another_program_before_a_retry_sends_nothing(self):
        self.update_android(drops=1)
        machine = self.in_process()
        real = machine.android.server

        def taken_on_retry(lease, calls=[]):
            calls.append(1)
            return real(lease) if len(calls) == 1 else ('foreign', [777])
        machine.android.server = taken_on_retry
        self.vm_stderr = io.TextIOWrapper(io.BytesIO(), encoding='utf-8')
        with mock.patch.object(sys, 'stdout', io.TextIOWrapper(io.BytesIO())), \
                mock.patch.object(sys, 'stderr', self.vm_stderr):
            code = machine.adb('android', ['pull', '/sdcard/big.bin', str(self.out)], False,
                               'pixel')
        self.assertEqual(code, 1)
        self.assertEqual(len(self.runs('pull')), 1)
        self.vm_stderr.flush()
        self.assertIn('不是這筆借用的 adb 服務', self.vm_stderr.buffer.getvalue().decode())


class AndroidDeviceCheckTests(AndroidCase):
    def set_hcom_agents(self, *agents):
        self.hcom_list.write_text(json.dumps(
            [{'name': n, 'base_name': n, 'status': 'listening', 'tag': t} for n, t in agents]))

    def test_an_extra_device_that_is_gone_on_a_reread_is_a_misread(self):
        self.update_android(extra_devices={'5700': [['emulator-5554'], []]})
        self.ok('borrow', 'android', 'x', '--avd', 'pixel')
        self.assertEqual(self.registered(), {'pixel': 5700})
        self.assertEqual(self.sends(), [])

    def test_an_extra_device_that_stays_stops_only_that_lease_and_tells_borrower_and_boss(self):
        self.set_hcom_agents(('aaaa', 'boss-qa'), ('bebe', None), ('boss', None))
        self.ok('borrow', 'android', 'y', '--avd', 'tablet', who='bebe')
        self.update_android(extra_devices={'5701': [['emulator-5554']]})
        err = self.refused('borrow', 'android', 'x', '--avd', 'pixel')
        self.assertIn('多出不明裝置 emulator-5554', err)
        self.assertGreaterEqual(len(self.device_reads(5701)), 1 + len(vm.DEVICE_REREAD_SECONDS))
        self.assertLess(sum(vm.DEVICE_REREAD_SECONDS), 1)
        self.assertNotIn('pixel', self.emulators())
        self.assertNotIn(5701, self.servers())
        self.assertIsNone(self.lease()['powered_on_at'])
        self.assertIn('多出不明裝置', self.sends('aaaa')[0][-1])
        self.assertIn('借用者 aaaa', self.sends('boss')[0][-1])
        self.assertEqual(self.emulators(), {'tablet': 5600})  # the other lease is untouched
        self.assertIn(5700, self.servers())

    def test_an_extra_device_showing_up_after_boot_stops_the_lease(self):
        self.update_android(extra_devices={'5700': [[], ['emulator-5554']]})
        err = self.refused('borrow', 'android', 'x', '--avd', 'pixel')
        self.assertIn('多出不明裝置', err)
        self.assertEqual(self.emulators(), {})
        self.assertEqual(self.servers(), {})

    def test_an_unreadable_device_list_stops_adb_work_but_not_the_return(self):
        self.update_android(devices_fail=[5700])
        err = self.refused('borrow', 'android', 'x', '--avd', 'pixel')
        self.assertIn('讀不到 adb 服務（埠 5700）的裝置清單', err)
        self.assertIn('歸還與收尾不受影響', self.sends('aaaa')[0][-1])
        self.ok('return', 'android', '--avd', 'pixel')
        self.assertEqual(self.leases(), {})

    def test_an_extra_device_before_a_return_is_reported_but_the_return_goes_on(self):
        self.ok('borrow', 'android', 'x', '--avd', 'pixel')
        self.update_android(extra_devices={'5700': [['emulator-5554']]})
        self.ok('return', 'android', '--avd', 'pixel')
        self.assertEqual(self.leases(), {})
        self.assertEqual(self.emulators(), {})
        self.assertIn('adb-extra-device', [e['action'] for e in self.log()])
        notice = self.sends('aaaa')[0][-1]
        self.assertIn('歸還照常進行', notice)
        self.assertNotIn('vm start', notice)

    def test_an_unreadable_list_from_a_vanished_server_restarts_it_isolated_then_rereads(self):
        self.ok('borrow', 'android', 'y', '--avd', 'tablet', who='bebe')
        lease = self.lease('tablet')
        self.drop_process(lease['adb_pid'])
        self.update_android(reregister=True)
        machine = self.in_process()
        devices = machine.android.devices
        calls = []

        def first_read_fails(leased):
            calls.append(1)
            return None if len(calls) == 1 else devices(leased)
        machine.android.devices = first_read_fails
        leases = machine.store.leases()
        self.assertEqual(machine.check_devices('android:tablet', leases, 'bebe'), ('ok', True))
        pid, env = self.servers()[5700]
        self.assertEqual(env, {**ISOLATED, 'ANDROID_ADB_SERVER_PORT': '5700',
                               'VM_ADB_LEASE': lease['lease_id']})
        self.assertEqual(self.lease('tablet')['adb_pid'], pid)


class AndroidStopTests(AndroidCase):
    def test_return_ends_the_emulator_by_console_then_only_its_own_server(self):
        self.add_process(600, ['adb', '-L', 'tcp:5037', 'fork-server', 'server'], port=5037)
        self.ok('borrow', 'android', 'x', '--avd', 'pixel')
        self.ok('borrow', 'android', 'y', '--avd', 'tablet', who='bebe')
        mine = self.lease()['adb_pid']
        self.ok('return', 'android', '--avd', 'pixel')
        self.assertEqual(self.consoles(), [['console', '5600', 'pixel']])
        self.assertEqual(self.kills(), [['kill', '-TERM', str(mine)]])
        self.assertEqual(self.adb(), [])
        self.assertEqual(self.log()[-1]['route'], 'console-kill')
        self.assertIn('600', self.android()['procs'])  # the user's 5037 server is untouched
        self.assertEqual(self.emulators(), {'tablet': 5602})
        self.assertEqual(set(self.servers()), {5037, 5701})

    def test_a_dead_server_does_not_stop_the_return(self):
        self.ok('borrow', 'android', 'x', '--avd', 'pixel')
        self.drop_process(self.lease()['adb_pid'])
        count = len(self.calls('adb'))
        self.ok('return', 'android', '--avd', 'pixel')
        self.assertEqual(len(self.calls('adb')), count)  # no adb server was needed or started
        self.assertEqual(self.log()[-1]['route'], 'console-kill')
        self.assertEqual(self.emulators(), {})
        self.assertEqual(self.servers(), {})
        self.assertEqual(self.leases(), {})

    def test_a_reused_server_pid_is_never_signalled(self):
        self.ok('borrow', 'android', 'x', '--avd', 'pixel')
        recorded = self.lease()['adb_pid']
        self.drop_process(recorded)
        self.add_process(recorded, ['/usr/bin/vim', 'notes.txt'])  # same PID, someone else
        state = self.android()
        state.setdefault('started', {})[str(recorded)] = 'Tue Nov 17 01:00:00 2026'
        self.write_android(state)
        self.ok('return', 'android', '--avd', 'pixel')
        self.assertNotIn(['kill', '-TERM', str(recorded)], self.kills())
        self.assertIn(str(recorded), self.android()['procs'])
        self.assertEqual(self.leases(), {})

    def test_a_server_left_after_its_emulator_died_is_still_ended_on_return(self):
        self.ok('borrow', 'android', 'x', '--avd', 'pixel')
        state = self.android()
        state['procs'] = {pid: argv for pid, argv in state['procs'].items()
                          if not fake_android.avd_of(argv)}
        self.write_android(state)
        self.ok('return', 'android', '--avd', 'pixel')
        self.assertEqual(self.servers(), {})
        self.assertEqual(self.leases(), {})

    def test_only_the_emulator_processes_pinned_at_the_first_read_are_signalled(self):
        from unittest import mock
        android = vm.Android()
        first = {'pid': 700, 'started': '2026-11-17T00:00:00Z', 'avd': 'pixel', 'port': None}
        newcomer = {'pid': 701, 'started': '2026-11-17T00:05:00Z', 'avd': 'pixel', 'port': None}
        reused = {'pid': 700, 'started': '2026-11-17T00:06:00Z', 'avd': 'pixel', 'port': None}
        # pin 700; TERM round sees it; it is still there after TERM; the KILL round then
        # finds PID 700 back with another start time, which is not the pinned process.
        reads = iter([[first], [first, newcomer], [first, newcomer], [reused, newcomer]])
        signalled = []
        with mock.patch.object(android, 'processes', side_effect=lambda: next(reads)), \
                mock.patch.object(android, '_run', side_effect=lambda var, default, args, **kw:
                                  signalled.append(args) or subprocess.CompletedProcess(args, 0)), \
                mock.patch.dict(os.environ, {'VM_ANDROID_STOP_WAIT': '0'}):
            self.assertIsNone(android.stop('pixel'))  # 700 restarted as a new process: not ours
            self.assertEqual(list(reads), [])
        self.assertEqual(signalled, [['-TERM', '700']])

    def test_a_console_answering_another_avd_falls_back_to_signals(self):
        self.ok('borrow', 'android', 'x', '--avd', 'pixel')
        emulator = next(pid for pid, argv in self.android()['procs'].items()
                        if fake_android.avd_of(argv) == 'pixel')
        self.update_android(console_names={'5600': 'tablet'})
        self.ok('return', 'android', '--avd', 'pixel')
        self.assertEqual(self.consoles(), [['console', '5600', 'pixel']])
        self.assertEqual(self.kills()[0], ['kill', '-TERM', emulator])
        self.assertEqual(self.log()[-1]['route'], 'sigterm')
        self.assertEqual(self.emulators(), {})

    def test_an_emulator_that_ignores_the_console_kill_is_terminated(self):
        self.ok('borrow', 'android', 'x', '--avd', 'pixel')
        self.update_android(ignore_console_kill=['pixel'])
        self.ok('return', 'android', '--avd', 'pixel')
        self.assertEqual([k[1] for k in self.kills()], ['-TERM', '-TERM'])  # emulator, server
        self.update_android(ignore_console_kill=['tablet'], ignore_term=['tablet'])
        self.ok('borrow', 'android', 'x', '--avd', 'tablet')
        self.ok('return', 'android', '--avd', 'tablet')
        self.assertEqual([k[1] for k in self.kills()][2:], ['-TERM', '-KILL', '-TERM'])
        self.assertEqual([e.get('route') for e in self.log() if e['action'] == 'stop'],
                         ['sigterm', 'sigkill'])
        self.assertEqual(self.emulators(), {})
        self.assertEqual(self.servers(), {})

    def test_an_unreachable_console_falls_back_to_signals(self):
        self.ok('borrow', 'android', 'x', '--avd', 'pixel')
        self.update_android(console_fail=[5600])
        self.ok('return', 'android', '--avd', 'pixel')
        self.assertEqual(self.consoles(), [['console', '5600', 'pixel']])
        self.assertEqual(self.emulators(), {})

    def test_an_old_lease_is_stopped_without_any_adb_server(self):
        self.running_emulator(900, 'pixel', 5554)
        leases = {'android:pixel': {**vm.new_lease('aaaa', 'x', T0, 3, None), 'kind': 'android',
                                    'avd': 'pixel', 'avd_home': str(self.avd_dirs[0]),
                                    'sdk': str(self.sdk), 'memory_gb': 4.0, 'port': 5554,
                                    'serial': 'emulator-5554', 'emulator_args': []}}
        (self.root / 'leases.json').write_text(json.dumps({'leases': leases}))
        self.assertIn('舊借用', self.ok('start', 'android', '--avd', 'pixel'))
        self.ok('return', 'android', '--avd', 'pixel')
        self.assertEqual(self.consoles(), [['console', '5554', 'pixel']])
        self.assertEqual(self.calls('adb'), [])
        self.assertEqual(self.leases(), {})

    def test_an_old_lease_boots_under_its_own_server_next_time(self):
        leases = {'android:pixel': {**vm.new_lease('aaaa', 'x', T0, 3, None), 'kind': 'android',
                                    'avd': 'pixel', 'avd_home': str(self.avd_dirs[0]),
                                    'sdk': str(self.sdk), 'memory_gb': 4.0, 'port': 5554,
                                    'serial': 'emulator-5554', 'emulator_args': []}}
        (self.root / 'leases.json').write_text(json.dumps({'leases': leases}))
        self.ok('start', 'android', '--avd', 'pixel')
        lease = self.lease()
        self.assertEqual((lease['port'], lease['adb_port']), (5600, 5700))
        self.assertTrue(lease['lease_id'])
        self.assertEqual(self.registered(), {'pixel': 5700})

    def test_console_kill_checks_the_name_and_kills_in_one_session(self):
        import socket
        import threading
        home = self.tmp / 'home'
        home.mkdir()
        (home / '.emulator_console_auth_token').write_text('sekret\n')
        server = socket.socket()
        server.bind(('127.0.0.1', 0))
        server.listen(2)
        self.addCleanup(server.close)
        heard = []

        def serve():
            for _ in range(2):
                conn, _ = server.accept()
                with conn:
                    out = conn.makefile('rwb')
                    out.write(b"Android Console: Authentication required\r\nAndroid Console: type "
                              b"'auth <auth_token>' to authenticate\r\nOK\r\n")
                    out.flush()
                    for line in out:
                        text = line.decode().strip()
                        heard.append(text)
                        replies = {'auth sekret': b"Android Console: type 'help'\r\nOK\r\n",
                                   'avd name': b'pixel\r\nOK\r\n',
                                   'kill': b'OK: killing emulator, bye bye\r\n'}
                        out.write(replies.get(text, b'KO: unknown command\r\n'))
                        out.flush()
                        if text == 'kill':
                            break
                        if text == 'avd name' and len(heard) > 3:
                            break  # the second session ends once vm has the name

        thread = threading.Thread(target=serve, daemon=True)
        thread.start()
        old_home = os.environ.get('HOME')
        os.environ['HOME'] = str(home)
        try:
            port = server.getsockname()[1]
            self.assertEqual(vm.console_kill(port, 'pixel'), 'pixel')
            self.assertEqual(vm.console_kill(port, 'tablet'), 'pixel')  # another AVD: no kill
        finally:
            os.environ['HOME'] = old_home
        thread.join(5)
        self.assertEqual(heard, ['auth sekret', 'avd name', 'kill', 'auth sekret', 'avd name'])


class AndroidMemoryTests(AndroidCase):
    def test_need_is_the_avd_ram_plus_overhead_or_a_default(self):
        self.set_memory(11.9)  # pixel: 2G + 2G overhead + 8G reserve = 12G
        err = self.refused('borrow', 'android', 'x', '--avd', 'pixel')
        self.assertIn('需要 4G＋保留 8G', err)
        self.assertIn('需要 4G＋保留 8G', self.refused('borrow', 'android', 'x', '--avd', 'bare'))
        self.set_memory(12.9)
        self.assertIn('需要 5G＋保留 8G', self.refused('borrow', 'android', 'x', '--avd', 'tablet'))
        self.assertEqual(self.calls('emulator'), [])
        self.assertEqual(self.leases(), {})

    def test_a_booting_emulator_counts_against_the_next_start(self):
        self.set_memory(20)
        self.ok('borrow', 'android', 'x', '--avd', 'pixel')
        err = self.refused('borrow', 'win', 'y', who='bebe')  # 20 - 4 booting < 16 + 8
        self.assertIn('已扣掉開機中機器的 4G', err)
        self.set_memory(17)
        self.ok('borrow', 'android', 'y', '--avd', 'tablet', who='bebe',
                when=at(minutes=11))  # pixel is past its boot window

    def test_low_memory_stops_emulator_and_server_and_start_brings_a_new_server(self):
        self.ok('borrow', 'android', 'x', '--avd', 'pixel')
        first = self.lease()['adb_pid']
        self.set_memory(7)
        self.watch(at(minutes=30))
        self.assertEqual(self.emulators(), {})
        self.assertEqual(self.servers(), {})
        self.assertIn('android:pixel', self.leases())
        self.assertIn('記憶體不足', self.sends('aaaa')[0][-1])
        self.assertIn('vm start android --avd pixel', self.sends('aaaa')[0][-1])
        self.assertIn('可用記憶體不足', self.refused('start', 'android', '--avd', 'pixel',
                                              when=at(minutes=31)))
        self.set_memory(100)
        self.watch(at(minutes=32))
        self.ok('start', 'android', '--avd', 'pixel', when=at(minutes=32))
        self.assertEqual(self.emulators(), {'pixel': 5600})
        pid, env = self.servers()[5700]
        self.assertNotEqual(pid, first)
        self.assertEqual(self.lease()['adb_pid'], pid)
        self.assertEqual(env['VM_ADB_LEASE'], self.lease()['lease_id'])


class AndroidWatchTests(AndroidCase):
    def test_reminder_then_expiry_stops_emulator_and_server_and_clears(self):
        self.ok('borrow', 'android', 'x', '--avd', 'pixel')
        self.watch(at(minutes=170))
        self.assertIn('vm extend android --avd pixel', self.sends('aaaa')[0][-1])
        self.watch(at(hours=3))
        self.assertEqual(self.consoles(), [['console', '5600', 'pixel']])
        self.assertEqual(self.adb(), [])
        self.assertEqual(self.servers(), {})
        self.assertEqual(self.leases(), {})

    def test_borrower_gone_from_hcom_loses_the_emulator_and_server(self):
        self.ok('borrow', 'android', 'x', '--avd', 'pixel')
        self.set_present('bebe')
        self.watch(at(minutes=10))
        self.watch(at(minutes=41))
        self.assertEqual(self.emulators(), {})
        self.assertEqual(self.servers(), {})
        self.assertEqual(self.leases(), {})

    def test_reclaim_ends_emulator_and_server_or_hands_both_to_the_user(self):
        self.ok('borrow', 'android', 'x', '--avd', 'pixel')
        lease_id = self.lease()['lease_id']
        self.ok('reclaim', 'android', '--avd', 'pixel', '--to-human', who=None)
        self.assertEqual((self.lease()['borrower'], self.lease()['lease_id']), ('使用者', lease_id))
        self.ok('reclaim', 'android', '--avd', 'pixel', '--stop', who=None)
        self.assertEqual(self.emulators(), {})
        self.assertEqual(self.servers(), {})

    def test_an_emulator_or_server_that_cannot_be_stopped_follows_the_stop_failed_flow(self):
        self.ok('borrow', 'android', 'x', '--avd', 'pixel')
        self.update_android(ignore_console_kill=['pixel'], ignore_term=['pixel'],
                            ignore_kill=['pixel'])
        self.watch(at(hours=3))
        lease = self.lease()
        self.assertEqual(lease['stop_failed']['reason'], '到期')
        self.assertIn('結束不了', lease['stop_failed']['error'])
        self.assertIn('android:pixel：關機失敗', self.ok('list', when=at(hours=3)))
        self.assertEqual(len(self.sends('aaaa')), 1)
        self.update_android(ignore_console_kill=[], ignore_term=[5700],
                            ignore_kill=[5700])  # the emulator goes, its server holds on
        self.watch(at(hours=3, minutes=1))
        self.assertIn('retry-stop', [e['action'] for e in self.log()])
        self.assertIn('adb 服務', self.lease()['stop_failed']['error'])
        failed = [e for e in self.log() if e['action'] == 'stop-failed'][-1]
        self.assertEqual(failed['route'], 'console-kill')  # the emulator went; its server did not
        self.update_android(ignore_kill=[], ignore_term=[])
        self.watch(at(hours=3, minutes=2))
        self.assertEqual(self.leases(), {})
        self.assertEqual(self.servers(), {})

    def test_an_emulator_kept_at_the_first_round_cannot_be_borrowed_even_by_its_owner(self):
        self.running_emulator(900, 'pixel', 5570)
        out = self.ok('list')
        self.assertIn('android:pixel：執行中｜沒有人借用（首次巡查保留中', out)
        self.watch(at())
        self.watch(at(hours=5))
        self.assertEqual(self.emulators(), {'pixel': 5570})
        baseline = [e for e in self.log() if e['action'] == 'baseline']
        self.assertEqual([(e['machine'], e['by']) for e in baseline], [('android:pixel', 'watch')])
        err = self.refused('borrow', 'android', '我的測試', '--avd', 'pixel', when=at(hours=5))
        self.assertIn('保留中不能借用', err)
        self.assertIn('也不能接手', err)
        self.assertEqual(self.leases(), {})
        self.assertEqual(self.emulators(), {'pixel': 5570})
        self.assertEqual(self.consoles() + self.kills() + self.calls('emulator'), [])

    def test_an_unleased_emulator_outside_the_baseline_is_stopped_then_booted_anew(self):
        self.watch(at())  # the rollout baseline: nothing was running
        self.running_emulator(901, 'tablet', 5560)
        self.assertIn('會先關掉它', self.ok('list', when=at(minutes=1)))
        self.ok('borrow', 'android', 'x', '--avd', 'tablet', when=at(minutes=1))
        self.assertEqual(self.consoles(), [['console', '5560', 'tablet']])
        self.assertEqual(self.emulators(), {'tablet': 5600})
        stop = [e for e in self.log() if e['action'] == 'stop'][-1]
        self.assertEqual((stop['reason'], stop['route']), ('借用前先關掉沒有借用的模擬器', 'console-kill'))
        self.assertEqual(self.registered(), {'tablet': 5700})

    def test_an_emulator_started_later_without_a_lease_is_stopped_after_the_grace(self):
        self.watch(at())
        self.running_emulator(901, 'tablet', 5560)
        self.watch(at(minutes=1))
        self.assertIn('unleased', [e['action'] for e in self.log()])
        self.assertIn('10 分鐘後會關機', self.ok('list', when=at(minutes=2)))
        self.watch(at(minutes=10))
        self.assertEqual(self.emulators(), {'tablet': 5560})
        self.watch(at(minutes=11))
        self.assertEqual(self.emulators(), {})
        self.assertEqual(self.consoles(), [['console', '5560', 'tablet']])
        self.assertEqual(self.calls('adb'), [])
        stop = [e for e in self.log() if e['action'] == 'stop'][-1]
        self.assertEqual((stop['machine'], stop['reason'], stop['by'], stop['route']),
                         ('android:tablet', '沒有借用卻在執行', 'watch', 'console-kill'))
        self.assertNotIn('android_unleased', {k for k, v in json.loads(
            (self.root / 'watch-state.json').read_text()).items() if v})

    def test_the_watcher_ends_marked_servers_whose_lease_is_gone_and_nothing_else(self):
        self.ok('borrow', 'android', 'x', '--avd', 'pixel')
        self.ok('return', 'android', '--avd', 'pixel')
        self.add_process(990, ['adb', '-L', 'tcp:5700', 'fork-server', 'server'],
                         env={**ISOLATED, 'VM_ADB_LEASE': 'deadbeefdeadbeef'}, port=5700)
        self.add_process(991, ['adb', '-L', 'tcp:5701', 'fork-server', 'server'],
                         env={'ADB_USB': '0'}, port=5701)  # unmarked: someone else's
        self.add_process(992, ['adb', '-L', 'tcp:5037', 'fork-server', 'server'],
                         env={'VM_ADB_LEASE': 'deadbeefdeadbeef'}, port=5037)  # not a lease port
        self.watch(at(minutes=1))
        procs = self.android()['procs']
        self.assertNotIn('990', procs)
        self.assertIn('991', procs)
        self.assertIn('992', procs)
        self.assertIn('orphan-server', [e['action'] for e in self.log()])

    def test_an_unleased_emulator_without_a_port_is_terminated(self):
        self.watch(at())
        self.running_emulator(902, 'bare')
        self.watch(at(minutes=1))
        self.watch(at(minutes=12))
        self.assertEqual(self.consoles(), [])
        self.assertEqual(self.kills(), [['kill', '-TERM', '902']])
        self.assertEqual([e['route'] for e in self.log() if e['action'] == 'stop'], ['sigterm'])

    def test_only_real_avd_emulators_are_touched(self):
        self.watch(at())
        state = self.android()
        state['procs'].update({
            '950': ['/usr/bin/qemu-system-x86_64', '-name', 'windows', '-m', '16G'],
            '951': ['/fake-sdk/emulator/crashpad_handler', '--database=/tmp/x'],
            '952': ['/usr/bin/python3', 'notes.py', '-avd', 'pixel'],
            '953': ['/fake-sdk/emulator/netsimd', '--host-dns=1.1.1.1']})
        self.write_android(state)
        self.set_memory(4)
        self.watch(at(minutes=1))
        self.watch(at(minutes=30))
        self.assertEqual(self.consoles() + self.kills(), [])
        self.assertEqual(len(self.android()['procs']), 4)
        self.assertNotIn('android', self.ok('list').split('Android 模擬器')[0])

    def test_a_failed_process_list_stops_nothing_and_return_waits(self):
        self.ok('borrow', 'android', 'x', '--avd', 'pixel')
        self.update_android(ps_fail=True)
        self.watch(at(hours=4))
        self.assertIn('android:pixel', self.leases())
        self.assertEqual(self.consoles() + self.kills(), [])
        self.assertIn('ps 失敗', self.refused('return', 'android', '--avd', 'pixel'))
        self.update_android(ps_fail=False)
        self.watch(at(hours=4, minutes=1))
        self.assertEqual(self.leases(), {})


# The hand-written create.sh of the host's two machines before #829, with the data root
# written as {root}. Their generated replacements must pass docker the same arguments.
OLD_WIN_CREATE = '''#!/bin/bash
# Recreates container busi-vm-win (hand-written).
set -euo pipefail
docker create --name busi-vm-win \\
  --env-file "{root}/ssh/windows.env" \\
  -e VERSION=11e -e RAM_SIZE=12G -e CPU_CORES=4 -e DISK_SIZE=100G -e PORTS=22 \\
  --device /dev/kvm --device /dev/net/tun --cap-add NET_ADMIN \\
  -v "{root}/win/storage:/storage" -v "{root}/win/oem:/oem" \\
  -p 127.0.0.1:15530:8006 -p 127.0.0.1:15531:3389/tcp -p 127.0.0.1:15531:3389/udp \\
  -p 127.0.0.1:15532:22 \\
  --memory 14g --memory-swap 14g --cpus 4 --cpuset-cpus 0-3 \\
  --restart no --stop-timeout 120 --log-opt max-size=10m --log-opt max-file=3 \\
  dockurr/windows
'''
OLD_MAC_CREATE = '''#!/bin/bash
set -euo pipefail
docker create --name busi-vm-mac \\
  -e SMP=4 -e CORES=4 \\
  -e CPUID_FLAGS=kvm=on,vendor=GenuineIntel,+invtsc,vmware-cpuid-freq=on \\
  -e SHORTNAME=sonoma -e RAM=8 -e AUDIO_DRIVER=none \\
  -e IMAGE_PATH=/storage/mac_hdd_ng.img -e CPU=Haswell-noTSX \\
  -e 'EXTRA=-display none -vnc 0.0.0.0:99 -monitor unix:/tmp/mac-monitor.sock,server,nowait' \\
  --device /dev/kvm \\
  -v "{root}/mac:/storage" \\
  -p 127.0.0.1:15534:5999 -p 127.0.0.1:15535:10022 \\
  --memory 10g --memory-swap 10g --cpus 4 --cpuset-cpus 4-7 \\
  --restart no --stop-timeout 120 --log-opt max-size=10m --log-opt max-file=3 \\
  sickcodes/docker-osx:latest /bin/bash /storage/start.sh
'''
HOST_MACHINES = {'machines': {
    'win': {'container': 'busi-vm-win', 'memory_gb': 14.0,
            'ports': {'web': 15530, 'rdp': 15531, 'ssh': 15532},
            'ssh_host': 'busi-win', 'folder': 'win'},
    'mac': {'container': 'busi-vm-mac', 'memory_gb': 10.0,
            'ports': {'vnc': 15534, 'ssh': 15535}, 'ssh_host': 'busi-mac', 'folder': 'mac'}}}


class MachineListTests(VmCase):
    """machines.yaml, the migration from machines.json, generated create.sh and the keep list
    (#829)."""

    def setUp(self):
        super().setUp()
        self.bin = self.tmp / 'bin'
        self.bin.mkdir()
        echo = self.bin / 'docker'  # prints its arguments; only create.sh runs it
        echo.write_text(f'#!{sys.executable}\nimport json, sys\nprint(json.dumps(sys.argv[1:]))\n')
        echo.chmod(0o755)

    def old_host(self, win=OLD_WIN_CREATE, mac=OLD_MAC_CREATE):
        (self.root / 'machines.yaml').unlink()
        (self.root / 'machines.json').write_text(json.dumps(HOST_MACHINES, indent=2))
        (self.root / 'ssh').mkdir()
        (self.root / 'ssh/windows.env').write_text('USERNAME=me\nPASSWORD=hunter2-secret\n')
        for name, text in (('win', win), ('mac', mac)):
            (self.root / name).mkdir()
            (self.root / name / 'create.sh').write_text(text.replace('{root}', str(self.root)))

    def docker_args(self, script):
        env = {**os.environ, 'PATH': f'{self.bin}:{os.environ["PATH"]}'}
        result = subprocess.run(['bash', str(script)], env=env, capture_output=True, text=True,
                                timeout=30)
        self.assertEqual(result.returncode, 0, result.stderr)
        return json.loads(result.stdout)

    def test_first_run_moves_machines_json_to_yaml_with_the_same_values(self):
        self.old_host()
        old = {n: self.docker_args(self.root / n / 'create.sh') for n in ('win', 'mac')}
        result = self.vm('list')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('machines.yaml', result.stderr)
        self.assertFalse((self.root / 'machines.json').exists())
        self.assertTrue((self.trash / 'vm-machines.json').exists())
        machines = self.machines()
        for name, machine in HOST_MACHINES['machines'].items():
            self.assertEqual({k: v for k, v in machines[name].items() if k != 'create'}, machine)
            self.assertEqual(self.docker_args(self.root / name / 'create.sh'), old[name], name)
            self.assertTrue((self.trash / f'{name}-create.sh').exists())
            self.assertIn('產生的檔案', (self.root / name / 'create.sh').read_text())
        self.assertEqual(machines['win']['create']['env_files'], ['ssh/windows.env'])
        text = (self.root / 'machines.yaml').read_text()
        self.assertNotIn('hunter2', text)
        self.assertNotRegex(text, r'(?i)password')
        self.assertIn('restart: "no"', text)
        index = json.loads((self.root / 'machines.index.json').read_text())
        self.assertEqual(index['machines'], HOST_MACHINES['machines'])
        self.assertIn('不要手改', index['generated_by'])
        self.assertEqual([e['action'] for e in self.log()], ['migrate'])
        self.ok('borrow', 'win', 'x')  # the commands work as before on the new list
        self.assertEqual(self.starts(), [['docker', 'start', 'busi-vm-win']])
        self.assertIn('busi-vm-win', self.ok('status', 'win'))

    def test_a_failed_migration_keeps_machines_json_and_says_why(self):
        self.old_host()
        before = (self.root / 'machines.json').read_text()
        env = self.env()
        env['FAKE_TRASH_FAIL'] = '1'
        result = subprocess.run([sys.executable, str(SCRIPT), 'list'], env=env,
                                capture_output=True, text=True, timeout=60)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('沒有把', result.stderr)
        self.assertIn('垃圾桶', result.stderr)
        self.assertIn('win：關機', result.stdout)  # vm keeps working from the old file
        self.assertEqual((self.root / 'machines.json').read_text(), before)
        self.assertFalse((self.root / 'machines.yaml').exists())
        self.assertIn('Recreates container busi-vm-win', (self.root / 'win/create.sh').read_text())
        self.assertIn('還沒轉成', self.refused('add', 'new', '--container', 'c-new',
                                              '--memory-gb', '4', '--ssh-host', 'h',
                                              '--purpose', 'p', env_extra={'FAKE_TRASH_FAIL': '1'}))
        (self.root / 'machines.json').write_text('{not json')
        err = self.refused('list')
        self.assertIn('machines.json', err)
        self.assertEqual((self.root / 'machines.json').read_text(), '{not json')

    def test_a_create_sh_vm_cannot_regenerate_is_left_alone(self):
        self.old_host(mac=OLD_MAC_CREATE.replace('--device /dev/kvm', '--device /dev/kvm --privileged'))
        result = self.vm('list')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('--privileged', result.stderr)
        self.assertNotIn('create', self.machines()['mac'])
        self.assertIn('--privileged', (self.root / 'mac/create.sh').read_text())
        self.assertIn('create', self.machines()['win'])

    def test_passwords_never_get_into_machines_yaml(self):
        self.old_host(win=OLD_WIN_CREATE.replace(
            '-e VERSION=11e', '-e "PASSWORD=$(cat {root}/ssh/pw)" -e VERSION=11e'))
        result = self.vm('list')
        self.assertIn('密碼', result.stderr)
        self.assertNotIn('create', self.machines()['win'])
        create = self.tmp / 'c.sh'
        create.write_text(create_command(self.root, 'lin', extra='-e ADMIN_PASSWORD=x '))
        err = self.refused('add', 'lin', '--container', 'c-lin', '--memory-gb', '16', '--port',
                           'web=8100', '--port', 'ssh=2300', '--ssh-host', 'h', '--purpose', 'p',
                           '--create-file', str(create))
        self.assertIn('env_files', err)
        self.assertNotIn('lin', self.machines())
        machines = self.machines()
        for key in ('VNC_PW', 'ROOT_PWD'):
            self.assertRaises(vm.ConfigError, vm.check_create, 'mac', machines['mac'],
                              {'image': 'x', 'env': {key: 'abc'}})
        machines['mac']['create'] = {'image': 'x', 'env': {'API_KEY': 'abc'}}
        self.write_machines(machines)
        self.assertIn('API_KEY', self.ok('list'))
        self.assertNotIn('API_KEY', (self.root / 'mac/create.sh').read_text())

    def test_hand_edits_are_kept_and_regenerate_create_sh_and_the_index(self):
        machines = self.machines()
        machines['win']['create'] = {'image': 'dockurr/windows', 'cpuset': '0-3'}
        self.write_machines(machines)
        path = self.root / 'machines.yaml'
        path.write_text('# 我的筆記\n' + path.read_text().replace(
            'memory_gb: 16', 'memory_gb: 12  # 少給一點'))
        self.ok('status')
        self.assertIn('--memory 12g', (self.root / 'win/create.sh').read_text())
        index = json.loads((self.root / 'machines.index.json').read_text())
        self.assertEqual(index['machines']['win']['memory_gb'], 12)
        add = AddAndStartTests.add
        result = add(self, 'linux')
        self.assertEqual(result.returncode, 0, result.stderr)
        text = path.read_text()
        self.assertTrue(text.startswith('# 我的筆記\n'), text)
        self.assertIn('memory_gb: 12  # 少給一點', text)
        self.assertIn('linux', json.loads((self.root / 'machines.index.json').read_text())['machines'])
        self.assertEqual(self.docker_args(self.root / 'linux/create.sh')[:3],
                         ['create', '--name', 'c-linux'])

    def test_a_broken_machines_yaml_is_refused_with_the_place_to_fix(self):
        (self.root / 'machines.yaml').write_text('machines:\n  win: [oops\n')
        err = self.refused('list')
        self.assertIn('machines.yaml', err)
        self.assertIn('line', err)
        (self.root / 'machines.yaml').write_text('machines:\n  win: {container: c}\n')
        self.assertIn('memory_gb', self.refused('borrow', 'win', 'x'))

    def test_a_typo_in_machines_yaml_does_not_stop_lending_or_the_watcher(self):
        self.ok('borrow', 'win', 'x')
        good = (self.root / 'machines.yaml').read_text()
        (self.root / 'machines.yaml').write_text(good.replace('memory_gb: 16', 'memory_gb: [16'))
        out = self.ok('list')
        self.assertIn('win：', out)
        self.assertIn('沿用上次讀到的機器清單', out)
        self.assertIn('machines.yaml', self.vm('extend', 'win').stderr)
        self.assertIn('machines.yaml', self.refused('add', 'new', '--container', 'c-new',
                                                    '--memory-gb', '4', '--ssh-host', 'h',
                                                    '--purpose', 'p', '--create-file', 'x'))
        self.watch(at(hours=8))
        self.assertEqual(self.stops(), [['docker', 'stop', '-t', '120', 'busi-vm-win']])
        self.assertEqual(self.leases(), {})

    def test_a_hand_written_create_sh_is_never_overwritten(self):
        self.old_host()
        trash = self.tmp / 'picky-trash'  # moves machines.json, refuses create.sh
        trash.write_text('#!/bin/sh\ncase "$1" in *create.sh) exit 1;; esac\n'
                         f'mv "$1" {shlex.quote(str(self.trash))}/\n')
        trash.chmod(0o755)
        result = self.vm('list', env_extra={'VM_TRASH': str(trash)})
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('create', self.machines()['win'])
        for _ in range(2):
            out = self.ok('status')
            self.assertIn('不是 vm 產生的', out)
            self.assertIn('Recreates container busi-vm-win',
                          (self.root / 'win/create.sh').read_text())
        (self.root / 'win/create.sh').unlink()
        self.ok('status')
        self.assertIn('產生的檔案', (self.root / 'win/create.sh').read_text())

    def test_add_puts_the_container_on_the_keep_list_once_and_changes_nothing_else(self):
        add = AddAndStartTests.add
        before = self.keep_list.read_text()
        result = add(self, 'linux')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('保留清單', result.stdout)
        after = self.keep_list.read_text()
        self.assertEqual(after, before.replace('    - busi-vm-mac\n',
                                               '    - busi-vm-mac\n    - c-linux\n'))
        self.ok('return', 'linux')
        self.machines_without('linux')
        self.ok('add', 'linux', '--container', 'c-linux', '--memory-gb', '16', '--port',
                'web=8100', '--port', 'ssh=2300', '--ssh-host', 'h', '--purpose', 'p',
                '--create-file', str(self.tmp / 'create-linux.sh'), '--kind', 'linux',
                '--disk-gb', '100')
        self.assertEqual(self.keep_list.read_text(), after)
        self.assertEqual(vm.keep_list_names(self.keep_list).count('c-linux'), 1)

    def machines_without(self, name):
        machines = self.machines()
        del machines[name]
        self.write_machines(machines)

    def test_keep_list_shapes(self):
        cases = {
            'keep:\n  container_names:\n  - a\n': 'keep:\n  container_names:\n  - a\n  - new\n',
            'keep:\n  container_names:\n': 'keep:\n  container_names:\n    - new\n',
            'version: 1\nkeep:\n  compose: []\n': 'version: 1\nkeep:\n  compose: []\n'
                                                  '  container_names:\n    - new\n',
            'version: 1\n': 'version: 1\nkeep:\n  container_names:\n    - new\n',
            'keep:\n  container_names:\n    - a  # x\n# end\nother: 1\n':
                'keep:\n  container_names:\n    - a  # x\n    - new\n# end\nother: 1\n'}
        for before, after in cases.items():
            with self.subTest(before):
                self.keep_list.write_text(before)
                self.assertTrue(vm.keep_list_add(self.keep_list, 'new'))
                self.assertEqual(self.keep_list.read_text(), after)
                self.assertFalse(vm.keep_list_add(self.keep_list, 'new'))
        self.keep_list.write_text('keep:\n  container_names: [a, b]\n')
        with self.assertRaises(vm.ConfigError):
            vm.keep_list_add(self.keep_list, 'new')
        self.assertEqual(self.keep_list.read_text(), 'keep:\n  container_names: [a, b]\n')

    def test_status_warns_about_machines_missing_from_the_keep_list(self):
        self.assertNotIn('保留清單', self.ok('status'))
        self.keep_list.write_text(KEEP_LIST.replace('    - busi-vm-mac\n', ''))
        out = self.ok('status')
        self.assertIn('警告：mac 的容器 busi-vm-mac 不在 docker-clean 保留清單', out)
        self.assertNotIn('win 的容器', out)
        self.assertIn('busi-vm-mac 不在', self.ok('status', 'mac'))
        self.assertNotIn('保留清單', self.ok('status', 'win'))
        self.keep_list.unlink()
        self.assertIn('找不到 docker-clean 保留清單', self.ok('status'))

    def test_a_temporary_root_never_touches_the_real_keep_list_or_trash(self):
        self.old_host()
        env = {k: v for k, v in self.env().items() if k not in ('VM_TRASH', 'VM_KEEP_LIST')}
        result = subprocess.run([sys.executable, str(SCRIPT), 'status'], env=env,
                                capture_output=True, text=True, timeout=60)
        self.assertIn('VM_TRASH', result.stderr)
        self.assertIn('VM_KEEP_LIST', result.stdout)
        self.assertTrue((self.root / 'machines.json').exists())
        self.assertEqual(self.calls('trash-put'), [])

    @unittest.skipIf(shutil.which('uv') is None or subprocess.run(
        ['/usr/bin/python3', '-c', 'import ruamel.yaml'], capture_output=True).returncode == 0,
        'needs uv and a python without ruamel.yaml')
    def test_started_without_the_yaml_package_it_reruns_itself_through_uv(self):
        result = subprocess.run(['/usr/bin/python3', str(SCRIPT), 'list'], env=self.env(),
                                capture_output=True, text=True, timeout=300)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('win：關機', result.stdout)


# The host's machines.yaml as #829 left it (no rules section), quotes and comments included.
HOST_YAML = '''# vm 機器清單：每台機器的資源、連接埠，以及重建容器用的設定（create）。
# 使用者可直接修改；Agent 用 vm 指令（vm add）。
machines:
  win:
    container: busi-vm-win
    memory_gb: 14.0
    ports: {web: 15530, rdp: 15531, ssh: 15532}
    ssh_host: busi-win
    folder: win
    create:
      image: "dockurr/windows"
      env_files: [ssh/windows.env]
      env:
        VERSION: 11e
        CPU_CORES: '4'
        DISK_SIZE: 100G
      devices: [/dev/kvm, /dev/net/tun]
      volumes:
        win/storage: /storage
      publish: {web: 8006, rdp: [3389/tcp, 3389/udp], ssh: 22}
      cpus: 4
      cpuset: "0-3"
      restart: "no"
  mac:
    container: busi-vm-mac
    memory_gb: 10.0
    ports: {vnc: 15534, ssh: 15535}
    ssh_host: busi-mac
    folder: mac
    create:
      image: "sickcodes/docker-osx:latest"
      command: [/bin/bash, /storage/start.sh]
      devices: [/dev/kvm]
      volumes:
        mac: /storage
      publish: {vnc: 5999, ssh: 10022}
      cpus: 4
      cpuset: "4-7"
      restart: "no"
'''


def windows_create(root, name, memory=16, disk=None, cpuset='8-11', image='dockurr/windows',
                   extra_env=''):
    env = (f'-e DISK_SIZE={disk}G ' if disk else '') + extra_env
    pin = f'--cpuset-cpus {cpuset} ' if cpuset else ''
    return (f'docker create --name c-{name} {env}--device /dev/kvm '
            f'-v {root}/{name}/storage:/storage -p 127.0.0.1:8100:8006 '
            f'--memory {memory:g}g --memory-swap {memory:g}g {pin}{image}\n')


OSX = 'sickcodes/docker-osx:latest'


class ResourceRuleTests(VmCase):
    """Per-kind minimum/maximum resources, host disk and memory/core checks (#830)."""

    def setUp(self):
        super().setUp()  # start without a rules section, as the host does before #830
        (self.root / 'machines.yaml').write_text(vm.yaml_text({'machines': self.machines()}))

    def add(self, name='new', memory=16, disk=100, cpuset='8-11', human=False, kind=None,
            image='dockurr/windows', disk_flag=True, env_disk=None, free=None, extra_env=''):
        env_disk = disk if env_disk is None else env_disk  # False: no DISK_SIZE at all
        self.set_docker({**self.docker()['containers'], f'c-{name}': {'running': False}})
        create = self.tmp / f'create-{name}.sh'
        create.write_text(windows_create(self.root, name, memory, env_disk, cpuset, image,
                                         extra_env))
        args = ['add', name, '--container', f'c-{name}', '--memory-gb', f'{memory:g}',
                '--port', 'web=8100', '--ssh-host', f'vm-{name}', '--purpose', '安裝',
                '--create-file', str(create)]
        if disk_flag:
            args += ['--disk-gb', f'{disk:g}']
        if kind:
            args += ['--kind', kind]
        if human:
            args.append('--human')
        return self.vm(*args, env_extra={'VM_DISK_FREE_GB': str(free)} if free else None)

    def assert_not_added(self, result, *needles):
        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
        for needle in needles:
            self.assertIn(needle, result.stderr)
        self.assertNotIn('new', self.machines())
        self.assertNotIn('new', self.leases())
        self.assertFalse((self.root / 'new/create.sh').exists())

    def test_rules_are_appended_once_to_a_yaml_without_them_keeping_every_byte(self):
        (self.root / 'machines.yaml').write_text(HOST_YAML)
        self.ok('status')
        text = (self.root / 'machines.yaml').read_text()
        self.assertTrue(text.startswith(HOST_YAML))
        rules = vm.safe_yaml().load(text)['rules']
        self.assertEqual(rules, vm.DEFAULT_RULES)
        self.assertEqual(rules['windows'], {'min': {'memory_gb': 10, 'disk_gb': 60},
                                            'max': {'cores': 8, 'memory_gb': 32,
                                                    'disk_gb': 150}})
        self.assertEqual(rules['android'], {'min': {'memory_gb': 4, 'disk_gb': 15},
                                            'max': {'cores': 4, 'memory_gb': 12,
                                                    'disk_gb': 50}})
        self.ok('status')
        self.assertEqual((self.root / 'machines.yaml').read_text(), text)  # only once
        crlf = HOST_YAML.replace('\n', '\r\n').encode()
        (self.root / 'machines.yaml').write_bytes(crlf)
        self.ok('status')
        raw = (self.root / 'machines.yaml').read_bytes()
        self.assertTrue(raw.startswith(crlf))
        self.assertNotIn(b'\n', raw.replace(b'\r\n', b''))
        index = json.loads((self.root / 'machines.index.json').read_text())
        self.assertEqual(set(index), {'generated_by', 'machines'})
        self.assertEqual(set(index['machines']), {'win', 'mac'})
        self.assertEqual(index['machines']['win']['container'], 'busi-vm-win')

    def test_add_refuses_below_minimum_or_above_maximum_naming_the_item(self):
        self.assert_not_added(self.add(memory=8), '記憶體 8G 低於最低 10G', 'rules.windows')
        self.assert_not_added(self.add(disk=40), '硬碟 40G 低於最低 60G')
        self.assert_not_added(self.add(memory=40), '記憶體 40G 超過最高 32G', '--human')
        self.assert_not_added(self.add(disk=200), '硬碟 200G 超過最高 150G')
        self.assert_not_added(self.add(cpuset='0-11'), '核心 12 核心 超過最高 8 核心')
        self.assert_not_added(self.add(memory=8, disk=200), '記憶體 8G 低於最低 10G')
        self.assert_not_added(self.add(cpuset=None), '--cpuset-cpus')
        self.assert_not_added(self.add(disk_flag=False), '少了 --disk-gb')
        self.assert_not_added(self.add(env_disk=64), 'DISK_SIZE=64G', '--disk-gb 100')
        self.assert_not_added(self.add(image='example/image'), '--kind', 'windows、macos')
        self.assert_not_added(self.add(image='example/image', kind='android'), '--kind')
        self.assert_not_added(self.add(env_disk=False), '沒有設定 DISK_SIZE', '64G',
                              '-e DISK_SIZE=100G')
        self.assert_not_added(self.add(memory=8, kind='macos'), '是 windows', '--kind macos')
        self.assertEqual([vm.image_kind(i) for i in (
            'dockurr/windows', 'docker.io/dockurr/windows:latest', 'sickcodes/docker-osx:latest',
            'linux:windows-build', 'example/windows-tools', 'me/osx-utils:1',
            'example/docker-osx-builder')],
            ['windows', 'windows', 'macos', None, None, None, None])
        self.assertEqual(self.calls('docker'), [])

    def test_human_may_go_above_the_maximum_but_never_below_the_minimum(self):
        self.assert_not_added(self.add(memory=8, human=True), '低於最低', '不能免除')
        result = self.add(memory=40, disk=200, cpuset='0-11', human=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        machine = self.machines()['new']
        self.assertEqual((machine['kind'], machine['memory_gb'], machine['disk_gb']),
                         ('windows', 40.0, 200.0))
        self.assertEqual(self.leases()['new']['borrower'], '使用者')

    def test_disk_size_may_come_from_an_env_file(self):
        (self.root / 'ssh').mkdir()
        (self.root / 'ssh/win.env').write_text('\ufeffDISK_SIZE=100G\nPASSWORD=x\n'
                                               '# DISK_SIZE=1G\n  DISK_SIZE=64G\n')
        create = self.tmp / 'create-new.sh'
        self.set_docker({**self.docker()['containers'], 'c-new': {'running': False}})
        args = ['add', 'new', '--container', 'c-new', '--memory-gb', '16', '--port', 'web=8100',
                '--ssh-host', 'h', '--purpose', 'p', '--create-file', str(create)]
        create.write_text(windows_create(self.root, 'new').replace(
            '--device', f'--env-file {self.root}/ssh/win.env --device'))
        self.assert_not_added(self.vm(*args, '--disk-gb', '100'), 'DISK_SIZE=64G')
        result = self.vm(*args, '--disk-gb', '64')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertNotIn('PASSWORD', result.stdout + result.stderr)
        self.ok('return', 'new')
        machines = self.machines()
        del machines['new']
        self.write_machines(machines)
        (self.root / 'ssh/win.env').write_text('DISK_SIZE=64G\nDISK_SIZE =120G\n')
        self.assertIn('空白', self.vm(*args, '--disk-gb', '64').stderr)
        (self.root / 'ssh/win.env').write_text('DISK_SIZE=64G\nDISK_SIZE\n')
        result = self.vm(*args, '--disk-gb', '64')
        self.assertEqual(result.returncode, 1)
        self.assertIn('沒有寫值', result.stderr)
        self.assertNotIn('new', self.machines())

    def test_within_the_rules_the_kind_comes_from_the_image_or_kind(self):
        result = self.add(env_disk=100)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.machines()['new']['kind'], 'windows')
        self.ok('return', 'new')
        self.mac_image('mac2', 50)
        result = self.add('mac2', memory=8, disk=50, env_disk=False, image=OSX,
                          extra_env='-e IMAGE_PATH=/storage/mac.img -e IMAGE_FORMAT=raw ')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.machines()['mac2']['kind'], 'macos')

    def mac_image(self, name, gb, qcow2=False):
        """A sparse disk image at <root>/<name>/storage/mac.img of `gb` G (qcow2: header only)."""
        path = self.root / name / 'storage/mac.img'
        path.parent.mkdir(parents=True, exist_ok=True)
        size = int(gb * 1024 ** 3)
        if qcow2:
            path.write_bytes(b'QFI\xfb' + (3).to_bytes(4, 'big') + bytes(16)
                             + size.to_bytes(8, 'big') + bytes(480))
        else:
            with open(path, 'wb') as handle:
                handle.truncate(size)
        return path

    def add_mac(self, disk, human=False, free=None,
                image_env='-e IMAGE_PATH=/storage/mac.img -e IMAGE_FORMAT=raw '):
        return self.add(memory=8, disk=disk, env_disk=False, image=OSX, human=human, free=free,
                        extra_env=image_env)

    def test_macos_disk_cap_is_the_real_image_size(self):
        self.mac_image('new', 200)  # raw image bigger than the macOS maximum
        self.assert_not_added(self.add_mac(100), '實際大小是 200G', '--disk-gb 100',
                              '--disk-gb 200')
        self.assert_not_added(self.add_mac(200), '硬碟 200G 超過最高 150G')
        self.assert_not_added(self.add_mac(200, human=True, free=249), '剩 249.0G',
                              '200G＋保留 50G')
        qcow2 = '-e IMAGE_PATH=/storage/mac.img '  # Docker-OSX's default format
        self.assert_not_added(self.add_mac(200, image_env=qcow2), '不是 qcow2',
                              'IMAGE_FORMAT=raw')
        self.mac_image('new', 120, qcow2=True)  # qcow2: the header's virtual size counts
        self.assert_not_added(self.add_mac(60, image_env=qcow2), '實際大小是 120G')
        self.assert_not_added(self.add_mac(120, free=169, image_env=qcow2), '剩 169.0G',
                              '120G＋保留 50G')
        self.assert_not_added(self.add_mac(120, image_env=qcow2 + '-e IMAGE_FORMAT=vmdk '),
                              'vmdk')
        result = self.add_mac(120, image_env=qcow2)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.machines()['new']['disk_gb'], 120.0)

    def test_the_size_hint_round_trips_and_image_path_may_come_from_an_env_file(self):
        path = self.mac_image('new', 100)
        with open(path, 'r+b') as handle:
            handle.truncate(100 * 1024 ** 3 + 1024 ** 2)  # grown by 1 MiB
        err = self.add_mac(90).stderr
        self.assertIn('--disk-gb 100 再登記', err)
        (self.root / 'ssh').mkdir()
        (self.root / 'ssh/mac.env').write_text('IMAGE_PATH=/storage/mac.img\nIMAGE_FORMAT=raw\n')
        result = self.add_mac(100, image_env=f'--env-file {self.root}/ssh/mac.env ')
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_the_real_size_decides_the_minimum_and_the_format_is_case_exact(self):
        self.mac_image('new', 49.995)
        self.assert_not_added(self.add_mac(50), '低於最低 50G')
        self.mac_image('new', 60)
        self.assert_not_added(self.add_mac(60, image_env='-e IMAGE_PATH=/storage/mac.img '
                                                     '-e IMAGE_FORMAT=RAW '), 'IMAGE_FORMAT=RAW')

    def test_a_fifo_as_the_image_is_refused_without_waiting(self):
        path = self.root / 'new/storage/mac.img'
        path.parent.mkdir(parents=True)
        os.mkfifo(path)
        self.assert_not_added(self.add_mac(100), '不是一般檔案')

    def test_an_unreadable_macos_image_is_refused_unless_human(self):
        self.assert_not_added(self.add_mac(100), '讀不到', '--human')  # file missing
        self.assert_not_added(self.add_mac(100, image_env=''), 'IMAGE_PATH', '--human')
        self.assert_not_added(self.add_mac(100, image_env='-e IMAGE_PATH=/elsewhere/a.img '),
                              '不在任何 -v 掛載')
        result = self.add_mac(100, human=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.machines()['new']['disk_gb'], 100.0)

    def test_editing_the_rule_numbers_takes_effect_on_the_next_command(self):
        self.ok('status')
        path = self.root / 'machines.yaml'
        path.write_text(path.read_text().replace(
            'max: {cores: 8, memory_gb: 32, disk_gb: 150}\n  macos',
            'max: {cores: 8, memory_gb: 12, disk_gb: 150}\n  macos'))
        self.assert_not_added(self.add(memory=16), '記憶體 16G 超過最高 12G')
        path.write_text(path.read_text().replace('memory_gb: 12, disk_gb: 150}\n  macos',
                                                 'memory_gb: 20, disk_gb: 150}\n  macos'))
        self.assertEqual(self.add(memory=16).returncode, 0)

    def test_a_broken_rules_section_names_the_place_to_fix(self):
        self.ok('status')
        path = self.root / 'machines.yaml'
        good = path.read_text()
        path.write_text(good.replace('min: {memory_gb: 10, disk_gb: 60}',
                                     'min: {memory_gb: 40, disk_gb: 60}'))
        self.assert_not_added(self.add(), 'rules.windows', 'memory_gb')
        path.write_text(good.replace('max: {cores: 8, memory_gb: 32, disk_gb: 150}\n  macos',
                                     'max: {ram: 8}\n  macos'))
        self.assert_not_added(self.add(), 'rules.windows.max', 'ram')

    def test_add_refuses_when_free_disk_is_short_of_the_cap_plus_50g(self):
        self.assert_not_added(self.add(disk=100, free=149.99), '剩 149.9G', '100G＋保留 50G')
        self.assert_not_added(self.add(disk=100, free=149), '剩 149.0G')
        result = self.add(disk=100, free=150)
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_a_temporary_root_without_a_disk_fake_is_refused(self):
        result = self.vm('add', 'new', '--container', 'c-new', '--memory-gb', '16', '--ssh-host',
                         'h', '--purpose', 'p', '--disk-gb', '100', '--create-file',
                         str(self.tmp / 'x'), env_extra={'VM_DISK_FREE_GB': ''})
        self.assertEqual(result.returncode, 1)
        (self.tmp / 'x').write_text(windows_create(self.root, 'new', disk=100))
        self.set_docker({**self.docker()['containers'], 'c-new': {'running': False}})
        self.assert_not_added(self.vm('add', 'new', '--container', 'c-new', '--memory-gb', '16',
                                      '--port', 'web=8100', '--ssh-host', 'h', '--purpose', 'p',
                                      '--disk-gb', '100', '--create-file', str(self.tmp / 'x'),
                                      env_extra={'VM_DISK_FREE_GB': ''}), 'VM_DISK_FREE_GB')

    def pin(self, win='0-3', mac='4-7', win_running=False, mac_running=False):
        gib = 1024 ** 3
        self.set_docker({'busi-vm-win': {'running': win_running, 'memory': 16 * gib,
                                         'cpuset': win},
                         'busi-vm-mac': {'running': mac_running, 'memory': 16 * gib,
                                         'cpuset': mac}})

    def test_borrow_refuses_cores_shared_with_a_running_vm_and_keeps_no_lease(self):
        self.pin('0-3', '2-5')
        self.ok('borrow', 'mac', 'x', who='bebe')
        err = self.refused('borrow', 'win', 'y')
        self.assertIn('共用核心 2,3', err)
        self.assertIn('mac', err)
        self.assertIn('沒有開機', err)
        self.assertNotIn('win', self.leases())
        self.assertFalse(self.running('busi-vm-win'))
        self.assertNotIn('borrow', [e['action'] for e in self.log() if e['machine'] == 'win'])
        self.ok('return', 'mac', who='bebe')
        self.ok('borrow', 'win', 'y')  # the other VM is off now
        self.assertTrue(self.running('busi-vm-win'))

    def test_start_refuses_cores_shared_with_a_running_vm_and_keeps_the_lease(self):
        self.pin('0-3', '0-3')
        self.ok('borrow', 'win', 'x')
        self.update_docker(containers={**self.docker()['containers'],
                                       'busi-vm-win': {'running': False, 'cpuset': '0-3'}})
        self.ok('borrow', 'mac', 'y', who='bebe')
        err = self.refused('start', 'win')
        self.assertIn('共用核心 0,1,2,3', err)
        self.assertEqual(self.leases()['win']['borrower'], 'aaaa')
        self.assertFalse(self.running('busi-vm-win'))

    def test_borrow_and_start_refuse_memory_short_of_need_plus_8g_saying_how_much(self):
        self.set_memory(20)
        err = self.refused('borrow', 'win', 'x')
        self.assertIn('還缺 4.0G', err)
        self.assertNotIn('win', self.leases())
        self.assertEqual(self.starts(), [])

    def test_start_refuses_just_below_need_plus_8g_and_boots_at_it(self):
        self.ok('borrow', 'win', 'x')
        self.update_docker(containers={'busi-vm-win': {'running': False},  # it powered off
                                       'busi-vm-mac': {'running': False}})
        self.set_memory(23.9)  # win needs 16G + 8G
        err = self.refused('start', 'win', when=at(minutes=20))
        self.assertIn('還缺 0.1G', err)
        self.assertIn('需要 16G＋保留 8G', err)
        self.assertFalse(self.running('busi-vm-win'))
        self.assertEqual(self.leases()['win']['borrower'], 'aaaa')
        self.set_memory(24)
        self.assertIn('開機中', self.ok('start', 'win', when=at(minutes=21)))
        self.assertTrue(self.running('busi-vm-win'))

    def test_the_host_machines_and_three_avds_still_borrow_and_boot(self):
        (self.root / 'machines.yaml').write_text(HOST_YAML)
        self.pin('0-3', '4-7')
        avds = self.tmp / 'avd-host'
        for name in ('hehe-impl789-api35', 'hehe-qa789-api35', 'levute-ob-api35'):
            self.make_avd(name, avds, 'hw.ramSize=2G\nhw.cpu.ncore=4\n'
                                      'disk.dataPartition.size=10G')
        self.avd_dirs.append(avds)
        self.set_memory(14 + 10 + 3 * 4 + 8 + 1)
        when = at(minutes=11)  # every earlier boot is past its booting window
        self.ok('borrow', 'win', 'x')
        self.ok('borrow', 'mac', 'x', who='bebe', when=when)
        for i, name in enumerate(('hehe-impl789-api35', 'hehe-qa789-api35', 'levute-ob-api35')):
            self.set_memory((3 - i) * 4 + 8 + 1)  # each running emulator took its 4G
            self.ok('borrow', 'android', 'x', '--avd', name, when=at(minutes=22 + 11 * i))
        self.assertTrue(self.running('busi-vm-win') and self.running('busi-vm-mac'))
        self.assertEqual(len(self.emulators()), 3)
        self.ok('return', 'win')
        self.set_memory(100)
        self.ok('borrow', 'win', 'again', when=at(minutes=60))


LAB = {'ssh': 'lab', 'vm_root': '/home/kiwi/vm',
       'limits': {'memory_gb': 23, 'cores': 16, 'disk_gb': 200}, 'kinds': ['android', 'windows']}
LAB_TARGET = {'hostname': 'lab.example', 'port': 1004, 'user': 'kiwi'}


def lab_machine(container, memory, folder, disk=None, **extra):
    machine = {'container': container, 'memory_gb': memory, 'ports': {'web': 15530},
               'ssh_host': f'{folder}-ssh', 'folder': folder, 'host': 'lab', **extra}
    if disk:
        machine['disk_gb'] = disk
    return machine


class HostCase(VmCase):
    """Machines on another host (#843): a fake ssh simulates the host `lab`, with its own docker
    state and call log; nothing reaches a real host."""

    def setUp(self):
        super().setUp()
        self.set_host('lab')

    def set_host(self, alias, **fields):
        state = json.loads(self.ssh_state.read_text())
        host = state['hosts'].get(alias) or {
            'docker_state': str(self.tmp / f'docker-{alias}.json'),
            'events': str(self.tmp / f'events-{alias}.jsonl'), 'home': '/home/kiwi',
            'memory_gb': 31, 'available_gb': 28, 'cores': 20, 'disk_free_gb': 279,
            'target': LAB_TARGET}
        host.update(fields)
        state['hosts'][alias] = host
        self.ssh_state.write_text(json.dumps(state))
        if not Path(host['docker_state']).exists():
            Path(host['docker_state']).write_text(json.dumps({'containers': {}}))
        Path(host['events']).touch()

    def lab_vm_root(self):
        """The lab's vm_root inside the test folder (its home is set there too), for actions
        that run vm's scripts on lab."""
        home = self.tmp / 'lab-home'
        home.mkdir(exist_ok=True)
        self.set_host('lab', home=str(home))
        return str(home / 'vm')

    def set_lab_docker(self, containers):
        Path(self.tmp / 'docker-lab.json').write_text(json.dumps({'containers': containers}))

    def lab_docker(self):
        return json.loads((self.tmp / 'docker-lab.json').read_text())['containers']

    def lab_calls(self):
        rows = [json.loads(line) for line in (self.tmp / 'events-lab.jsonl').read_text().splitlines()]
        return [r for r in rows if r[1] != 'inspect']

    def write_hosts(self, hosts):
        (self.root / 'host.yaml').write_text(vm.yaml_text({'hosts': hosts}))

    def hosts(self):
        return vm.safe_yaml().load((self.root / 'host.yaml').read_text())['hosts']

    def lab_setup(self, extra_machines=None, lab=LAB):
        """win and mac here as before, plus lwin (12G, cores 0-3) and lmid (6G, cores 4-7) on lab."""
        self.write_hosts({'lab': lab})
        machines = self.machines()
        machines.update(lwin=lab_machine('lab-vm-win', 12, 'lwin', disk=100),
                        lmid=lab_machine('lab-vm-mid', 6, 'lmid', disk=40),
                        **(extra_machines or {}))
        self.write_machines(machines)
        self.set_lab_docker({'lab-vm-win': {'running': False, 'cpuset': '0-3',
                                            'memory': 12 * 1024 ** 3},
                             'lab-vm-mid': {'running': False, 'cpuset': '4-7',
                                            'memory': 6 * 1024 ** 3}})

    def in_process(self, who='aaaa'):
        saved = dict(os.environ)
        self.addCleanup(lambda: (os.environ.clear(), os.environ.update(saved)))
        os.environ.clear()
        os.environ.update(self.env(who))
        self.addCleanup(vm.ROOT.__setitem__, 'path', None)
        return vm.Vm(self.root)


class HostAddTests(HostCase):
    def add_lab(self, *extra, **kw):
        return self.vm('host', 'add', 'lab', '--memory-gb', '23', '--cores', '16',
                       '--disk-gb', '200', *extra, **kw)

    def test_host_add_checks_then_writes_host_yaml_and_the_index(self):
        result = self.add_lab('--kinds', 'android,windows')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('已登記主機 lab', result.stdout)
        self.assertEqual(self.hosts()['lab'], LAB)
        self.assertIn('vm host add', (self.root / 'host.yaml').read_text())  # header for people
        index = json.loads((self.root / 'hosts.index.json').read_text())
        self.assertEqual(index['hosts']['lab'], {**LAB, 'ssh_target': LAB_TARGET})
        probes = [c for c in self.calls('ssh') if 'vm-host-probe' in c[2]]
        self.assertEqual(len(probes), 1)
        self.assertEqual(shlex.split(probes[0][2])[3:], ['vm-host-probe', '~/vm', '', ''])
        self.assertEqual(self.log()[-1]['action'], 'host-add')

    def test_missing_limits_get_the_suggested_values_and_say_so(self):
        out = self.ok('host', 'add', 'lab')
        self.assertEqual(self.hosts()['lab']['limits'],
                         {'memory_gb': 23, 'cores': 18, 'disk_gb': 229})
        self.assertIn('建議值', out)
        self.assertIn('記憶體 23G、核心 18、硬碟 229G', out)

    def test_a_host_missing_kvm_docker_tun_or_disk_is_refused_naming_what(self):
        cases = {'kvm': ({'kvm': 'denied'}, '/dev/kvm'), 'docker': ({'docker': 'denied'}, 'Docker'),
                 'tun': ({'tun': 'missing'}, '/dev/net/tun'),
                 'disk': ({'disk_free_gb': 249}, '硬碟剩 249.0G')}
        for name, (fields, needle) in cases.items():
            with self.subTest(name):
                self.set_host('lab', kvm='ok', docker='ok', tun='ok', disk_free_gb=279)
                self.set_host('lab', **fields)
                err = self.refused('host', 'add', 'lab', '--memory-gb', '23', '--cores', '16',
                                   '--disk-gb', '200')
                self.assertIn(needle, err)
                self.assertFalse((self.root / 'host.yaml').exists())
        self.set_host('lab', kvm='denied', docker='missing', tun='missing', disk_free_gb=100)
        err = self.refused('host', 'add', 'lab', '--disk-gb', '200')
        for needle in ('/dev/kvm', 'Docker', '/dev/net/tun', '硬碟剩 100.0G'):
            self.assertIn(needle, err)  # every missing item at once

    def test_limits_above_the_real_totals_or_an_unreachable_host_are_refused(self):
        self.assertIn('超過主機實際', self.refused('host', 'add', 'lab', '--memory-gb', '40'))
        self.assertIn('超過主機實際', self.refused('host', 'add', 'lab', '--cores', '24'))
        self.set_host('lab', down=True)
        self.assertIn('SSH 免密碼連不上', self.refused('host', 'add', 'lab'))
        self.assertFalse((self.root / 'host.yaml').exists())

    def test_android_tools_missing_are_noted_but_not_refused(self):
        self.set_host('lab', android_missing=['/home/kiwi/sdk/emulator/emulator'],
                      java_missing=['/home/kiwi/jdk/bin/java'])
        out = self.ok('host', 'add', 'lab', '--kinds', 'android', '--android-sdk',
                      '/home/kiwi/sdk', '--java-home', '/home/kiwi/jdk')
        self.assertIn('Android 環境缺 /home/kiwi/sdk/emulator/emulator', out)
        self.assertIn('/home/kiwi/jdk/bin/java', out)
        self.assertEqual(self.hosts()['lab']['android_sdk'], '/home/kiwi/sdk')
        self.assertIn('沒有給 --android-sdk', self.ok('host', 'add', 'lab2', '--ssh', 'lab',
                                                     '--kinds', 'android'))

    def test_android_paths_starting_with_a_tilde_are_resolved_on_that_host(self):
        self.ok('host', 'add', 'lab', '--kinds', 'android', '--android-sdk', '~/android/sdk',
                '--java-home', '~/android/jdk-17')
        self.assertEqual((self.hosts()['lab']['android_sdk'], self.hosts()['lab']['java_home']),
                         ('/home/kiwi/android/sdk', '/home/kiwi/android/jdk-17'))

    def test_adding_twice_or_ssh_for_local_is_refused(self):
        self.add_lab()
        self.assertIn('已經登記', self.refused('host', 'add', 'lab'))
        self.assertIn('只能給上限', self.refused('host', 'add', 'local', '--ssh', 'x'))
        out = self.ok('host', 'add', 'local', '--memory-gb', '100')
        self.assertEqual(self.hosts()['local'], {'limits': {'memory_gb': 100, 'cores': 30,
                                                            'disk_gb': 450}})
        self.assertIn('已登記主機 local', out)

    def test_host_check_reruns_the_checks(self):
        self.add_lab()
        self.assertIn('檢查通過', self.ok('host', 'check', 'lab'))
        self.set_host('lab', kvm='denied')
        self.assertIn('/dev/kvm', self.refused('host', 'check', 'lab'))
        self.set_host('lab', down=True)
        self.assertIn('連不上', self.refused('host', 'check', 'lab'))
        self.set_host('lab', down=False, kvm='ok')
        self.assertIn('上限（host.yaml）：記憶體 23G、核心 16、硬碟 200G', self.ok('host', 'check', 'lab'))
        self.assertIn('不在 host.yaml', self.refused('host', 'check', 'nowhere'))

    def test_host_list_shows_limits_and_usage(self):
        self.lab_setup()
        state = self.lab_docker()
        state['lab-vm-win']['running'] = True
        self.set_lab_docker(state)
        out = self.ok('host', 'list')
        self.assertIn('lab：ssh lab｜上限：記憶體 23G、核心 16、硬碟 200G｜'
                      '用量：記憶體 12G、核心 4（0,1,2,3）、硬碟 140G｜種類 android、windows', out)
        self.assertIn('local：這台中控主機｜上限：記憶體 135.05G、核心 30（預設', out)
        self.set_host('lab', down=True)
        self.assertIn('lab：ssh lab｜上限：記憶體 23G、核心 16、硬碟 200G｜主機連不上',
                      self.ok('host', 'list'))


class HostMachineTests(HostCase):
    def test_machines_without_host_stay_here_and_lab_machines_go_over_ssh(self):
        self.lab_setup()
        self.ok('borrow', 'lwin', '測試')
        self.ok('borrow', 'win', '測試', who='bebe')
        self.assertTrue(self.lab_docker()['lab-vm-win']['running'])
        self.assertEqual(self.lab_calls(), [['docker', 'start', 'lab-vm-win']])
        self.assertEqual(self.starts(), [['docker', 'start', 'busi-vm-win']])  # here: win only
        self.ok('return', 'lwin')
        self.assertEqual(self.lab_calls()[-1], ['docker', 'stop', '-t', '120', 'lab-vm-win'])
        self.assertFalse(self.lab_docker()['lab-vm-win']['running'])
        self.assertNotIn('lwin', self.leases())
        self.assertNotIn('lab-vm-win', json.dumps(self.calls('docker')))
        out = self.ok('list')
        self.assertIn('lwin：關機｜沒有人借用｜主機 lab', out)
        self.assertIn('win：開機中｜借用者 bebe｜用途 測試｜到期 2026-11-17 11:00（台北）（剩 3 小時 0 分）\n', out)

    def test_every_ssh_call_shares_one_connection_per_host(self):
        self.lab_setup()
        self.ok('borrow', 'lwin', '測試')
        self.ok('list')
        self.ok('return', 'lwin')
        calls = self.calls('ssh')
        self.assertGreater(len(calls), 3)
        control = f"ControlPath={self.root / '.ssh-ctl'}/%C"
        for call in calls:
            options = call[3]
            for needed in ('BatchMode=yes', 'ControlMaster=auto', control,
                           f'ControlPersist={vm.SSH_PERSIST_SECONDS}',
                           f'ConnectTimeout={vm.SSH_CONNECT_TIMEOUT_SECONDS}'):
                self.assertIn(needed, options)
        self.assertEqual(stat_mode(self.root / '.ssh-ctl'), 0o700)

    def test_remote_words_reach_the_remote_shell_exactly(self):
        odd = ["it's", 'a b', '$HOME', '`id`', 'x;y', '{{.State.Running}}', '"q"']
        text = vm.Host.remote_text('docker', odd, env={'VM_ADB_LEASE': 'a b'})
        self.assertEqual(shlex.split(text), ['env', 'VM_ADB_LEASE=a b', 'docker', *odd])
        self.lab_setup()
        machine = self.in_process()
        host = machine.host('lab')
        result = host.run('VM_DOCKER', 'docker', ['inspect', '-f', '{{.State.Running}}', 'x y'])
        self.assertIn('No such object: x y', result.stderr)  # one word, spaces and all
        sent = [shlex.split(c[2]) for c in self.calls('ssh')]
        self.assertIn(['docker', 'inspect', '-f', '{{.State.Running}}', 'x y'], sent)

    def test_the_indexes_carry_each_machines_host_for_host_guard(self):
        self.lab_setup()
        self.ok('list')
        machines = json.loads((self.root / 'machines.index.json').read_text())['machines']
        self.assertEqual(machines['lwin']['host'], 'lab')
        self.assertNotIn('host', machines['win'])
        hosts = json.loads((self.root / 'hosts.index.json').read_text())['hosts']
        self.assertEqual(hosts['lab']['ssh_target'], LAB_TARGET)
        self.assertEqual(hosts['lab']['limits'], LAB['limits'])

    def test_a_machine_on_a_host_missing_from_host_yaml_is_refused_with_the_fix(self):
        machines = self.machines()
        machines['lx'] = lab_machine('lab-x', 12, 'lx')
        self.write_machines(machines)
        err = self.refused('list')
        self.assertIn('lab', err)
        self.assertIn('vm host add', err)

    def test_a_broken_host_yaml_falls_back_to_the_last_good_index(self):
        self.lab_setup()
        self.ok('borrow', 'lwin', '測試')
        (self.root / 'host.yaml').write_text('hosts: [broken\n')
        out = self.ok('list')
        self.assertIn('沿用上次讀到的主機清單', out)
        self.assertIn('lwin：', out)
        self.ok('return', 'lwin')
        self.assertFalse(self.lab_docker()['lab-vm-win']['running'])

    def test_a_failing_docker_on_lab_is_not_taken_for_a_stopped_machine(self):
        self.lab_setup()
        self.ok('borrow', 'lwin', '測試')
        good = (self.tmp / 'docker-lab.json').read_text()
        (self.tmp / 'docker-lab.json').write_text('not json: the daemon is broken')
        self.watch(at(hours=3, minutes=1))  # expired, but lab's docker cannot say
        self.assertIn('lwin', self.leases())
        self.assertIn('主機連不上', self.ok('list'))
        self.assertIn('lwin', [e['machine'] for e in self.log() if e['action'] == 'host-down-deferred'])
        (self.tmp / 'docker-lab.json').write_text(good)
        self.watch(at(hours=3, minutes=2))
        self.assertNotIn('lwin', self.leases())
        self.assertFalse(self.lab_docker()['lab-vm-win']['running'])

    def add_lab(self, name, disk, cpuset='12-15'):
        create = self.tmp / f'create-{name}.sh'
        create.write_text(windows_create(self.lab_vm_root(), name, 12, disk, cpuset))
        return self.vm('add', name, '--host', 'lab', '--container', f'c-{name}',
                       '--memory-gb', '12', '--disk-gb', f'{disk:g}', '--port', 'web=8100',
                       '--ssh-host', f'vm-{name}', '--purpose', '安裝', '--create-file',
                       str(create))

    def test_add_on_a_host_fits_its_disk_limit_and_free_disk_and_kinds(self):
        lab = {**LAB, 'vm_root': self.lab_vm_root()}
        self.lab_setup(lab=lab)  # lwin 100G + lmid 40G registered on lab, limit 200G
        result = self.add_lab('lnew', 60)  # 140 + 60 = 200: exactly the limit
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.machines()['lnew']['host'], 'lab')
        script = (self.root / 'lnew/create.sh').read_text()
        self.assertIn(f'ROOT={self.lab_vm_root()}', script)
        self.assertIn('已在主機 lab 建立容器 c-lnew', result.stdout)
        self.assertIn('c-lnew', self.lab_docker())
        self.assertNotIn('c-lnew', self.keep_list.read_text())  # this host's keep list only
        result = self.add_lab('lmore', 60)  # 200 + 60 > 200
        self.assertEqual(result.returncode, 1)
        self.assertIn('200G＋lmore 的 60G＝260G', result.stderr)
        self.write_hosts({'lab': {**lab, 'limits': {**LAB['limits'], 'disk_gb': 400}}})
        self.set_host('lab', disk_free_gb=109)
        result = self.add_lab('lmore', 60)  # needs 60 + 50 free on lab
        self.assertIn('主機 lab 的硬碟不夠登記 lmore：剩 109.0G', result.stderr)
        self.write_hosts({'lab': {**lab, 'kinds': ['android']}})
        self.set_host('lab', disk_free_gb=279)
        self.assertIn('只放 android', self.add_lab('lmore', 60).stderr)
        self.assertNotIn('lmore', self.machines())
        self.assertIn('不在 host.yaml', self.vm('add', 'lz', '--host', 'nowhere', '--container',
                                                 'c-lz', '--memory-gb', '12', '--ssh-host', 'x',
                                                 '--purpose', 'p').stderr)


def stat_mode(path):
    return os.stat(path).st_mode & 0o777


class HostLimitTests(HostCase):
    """The limits and usage of host.yaml, with the Spec's example (lab memory_gb 23)."""

    def run_lab(self, *containers):
        state = self.lab_docker()
        for container in containers:
            state[container]['running'] = True
        self.set_lab_docker(state)

    def test_the_specs_example_exactly_at_the_limit_passes_and_over_it_is_refused(self):
        extra = {'l5': lab_machine('lab-5', 5, 'l5'), 'l6': lab_machine('lab-6', 6, 'l6')}
        self.lab_setup(extra)
        state = self.lab_docker()
        state.update({'lab-5': {'running': False, 'cpuset': '8-9'},
                      'lab-6': {'running': False, 'cpuset': '10-11'}})
        self.set_lab_docker(state)
        self.run_lab('lab-vm-win', 'lab-vm-mid')  # 12G + 6G = 18G running on lab
        err = self.refused('borrow', 'l6', '測試')
        self.assertIn('正在執行的 18G＋這台 6G＝24G，上限 23G', err)
        self.assertNotIn('l6', self.leases())
        self.set_host('lab', available_gb=12.9)  # 18 + 5 = 23 fits, but 5G + 8G is not free
        self.assertIn('記憶體不夠開 l5：主機 lab 可用 12.9G', self.refused('borrow', 'l5', '測試'))
        self.set_host('lab', available_gb=13)
        self.ok('borrow', 'l5', '測試')  # 18 + 5 = 23: exactly the limit
        self.assertTrue(self.lab_docker()['lab-5']['running'])

    def test_core_overlap_and_core_counts_only_look_at_the_same_host(self):
        extra = {'lx': lab_machine('lab-x', 4, 'lx'), 'lbig': lab_machine('lab-big', 4, 'lbig')}
        self.lab_setup(extra)
        state = self.lab_docker()
        state.update({'lab-x': {'running': False, 'cpuset': '2-5'},
                      'lab-big': {'running': False, 'cpuset': '8-16'}})
        self.set_lab_docker(state)
        self.run_lab('lab-vm-win', 'lab-vm-mid')  # cores 0-3 and 4-7 on lab
        self.set_docker({'busi-vm-win': {'running': False, 'cpuset': '0-3'},
                         'busi-vm-mac': {'running': False}})
        self.ok('borrow', 'win', '這台的 0-3 不和 lab 的 0-3 衝突')
        err = self.refused('borrow', 'lx', '測試')
        self.assertIn('lwin（核心 0-3）共用核心 2,3', err)
        self.assertNotIn('win（核心 0-3）', err.replace('lwin（核心 0-3）', ''))
        err = self.refused('borrow', 'lbig', '測試')  # 8 running + 9 = 17 > 16
        self.assertIn('共 17 核，上限 16 核', err)

    def test_emulator_cores_are_the_lowest_free_ones_or_refused(self):
        self.lab_setup()
        self.run_lab('lab-vm-win', 'lab-vm-mid')
        machine = self.in_process()
        units = machine.units(machine.store.machines(), {})
        self.assertEqual(machine.cores_for(units, 'android:a2', 'lab', 4), [8, 9, 10, 11])
        self.set_host('lab', cores=10)  # only 8 and 9 left, though the limit (16) is not reached
        machine._hosts = {}
        with self.assertRaises(vm.Refused) as caught:
            machine.cores_for(units, 'android:a2', 'lab', 4)
        self.assertIn('沒有 4 個空閒核心', str(caught.exception))
        self.assertEqual(vm.pick_cores(20, {0, 1, 2, 3, 4, 5, 6, 7}, 4), [8, 9, 10, 11])
        self.assertIsNone(vm.pick_cores(8, set(range(6)), 4))

    def test_a_lab_lease_pinned_by_an_emulator_counts_on_lab(self):
        self.lab_setup()
        machine = self.in_process()
        lease = {'host': 'lab', 'cores': '0-3', 'memory_gb': 6}
        unit = vm.AndroidUnit('a1', lease, machine.android)
        self.assertEqual((unit.host, unit.cores()), ('lab', ({0, 1, 2, 3}, 0)))


class HostDownTests(HostCase):
    def setUp(self):
        super().setUp()
        self.lab_setup({'lfree': lab_machine('lab-free', 12, 'lfree')})
        state = self.lab_docker()
        state['lab-free'] = {'running': False}
        self.set_lab_docker(state)
        self.hcom_list.write_text(json.dumps([
            {'name': 'aaaa', 'base_name': 'aaaa', 'status': 'listening', 'tag': 'boss-qa'},
            {'name': 'bebe', 'base_name': 'bebe', 'status': 'listening'},
            {'name': 'boss', 'base_name': 'boss', 'status': 'listening'}]))
        self.ok('borrow', 'lwin', '測試')  # 3 hours
        self.ok('borrow', 'win', '測試', '--hours', '1', who='bebe')
        self.set_host('lab', down=True)

    def test_status_says_the_host_is_unreachable_and_local_machines_are_unaffected(self):
        out = self.ok('list')
        self.assertIn('lwin：主機連不上（ssh: connect to host lab port 22: Connection timed out）'
                      '｜借用者 aaaa', out)
        self.assertIn('win：開機中｜借用者 bebe', out)
        self.assertIn('lfree：主機連不上', out)

    def test_borrow_and_return_on_an_unreachable_host_change_nothing(self):
        self.assertIn('aaaa 借用中', self.refused('borrow', 'lwin', '再借', who='bebe'))
        self.assertIn('主機 lab 連不上', self.refused('borrow', 'lfree', '測試', who='bebe'))
        self.assertNotIn('lfree', self.leases())
        self.assertIn('主機 lab 連不上', self.refused('return', 'lwin'))
        self.assertIn('lwin', self.leases())
        self.ok('extend', 'lwin', '--hours', '1')  # needs nothing from the host
        self.ok('return', 'win', who='bebe')  # this host goes on as usual

    def test_watcher_keeps_the_lease_reminds_defers_the_stop_and_takes_it_back_later(self):
        self.watch(at(hours=2, minutes=51))  # 9 minutes before lwin expires; win expired
        self.assertIn('lwin', self.leases())
        self.assertNotIn('win', self.leases())  # this host's expiry went on as usual
        self.assertFalse(self.running('busi-vm-win'))
        reminders = [s for s in self.sends('aaaa') if '將於' in s[-1]]
        self.assertEqual(len(reminders), 1)
        self.watch(at(hours=3, minutes=1))
        self.watch(at(hours=3, minutes=2))
        self.assertIn('lwin', self.leases())
        for who in ('aaaa', 'boss'):
            deferred = [s for s in self.sends(who) if '連不上' in s[-1]]
            self.assertEqual(len(deferred), 1, self.sends())  # told once, not every round
        self.assertIn('vm 現在無法關機', deferred[0][-1])
        self.assertIn('lab-vm-win', json.dumps(self.lab_docker()))
        self.assertTrue(self.lab_docker()['lab-vm-win']['running'])
        actions = [e['action'] for e in self.log()]
        self.assertEqual(actions.count('host-down'), 1)
        self.assertEqual(actions.count('host-down-deferred'), 1)
        self.set_host('lab', down=False)
        self.watch(at(hours=3, minutes=3))
        self.assertNotIn('lwin', self.leases())
        self.assertFalse(self.lab_docker()['lab-vm-win']['running'])
        self.assertEqual(self.lab_calls()[-1], ['docker', 'stop', '-t', '120', 'lab-vm-win'])
        self.assertIn('host-up', [e['action'] for e in self.log()])
        self.assertEqual(json.loads((self.root / 'watch-state.json').read_text())['hosts_down'], {})

    def test_low_memory_on_one_host_only_stops_and_pauses_that_host(self):
        self.set_host('lab', down=False, available_gb=5)
        self.watch(at(minutes=1))
        self.assertFalse(self.lab_docker()['lab-vm-win']['running'])
        self.assertIn('lwin', self.leases())  # kept, as on this host
        self.assertTrue(self.running('busi-vm-win'))
        state = json.loads((self.root / 'watch-state.json').read_text())
        self.assertIn('lab', state['host_low_memory'])
        self.assertFalse(state.get('low_memory'))
        self.assertIn('主機 lab 可用記憶體不足', self.refused('borrow', 'lfree', '測試', who='bebe'))
        self.assertIn('主機 lab 可用記憶體不足', self.ok('list'))
        self.ok('return', 'win', who='bebe')
        self.ok('borrow', 'mac', '這台照常', who='bebe')
        self.set_host('lab', available_gb=28)
        self.watch(at(minutes=2))  # lab is back above the reserve
        self.ok('start', 'lwin')
        self.set_memory(5)
        self.watch(at(minutes=3))
        self.assertFalse(self.running('busi-vm-mac'))
        self.assertTrue(self.lab_docker()['lab-vm-win']['running'])
        state = json.loads((self.root / 'watch-state.json').read_text())
        self.assertEqual(state['host_low_memory'], {})
        self.assertTrue(state['low_memory'])


def shim(path, *command):
    """An executable that runs `command` with its own arguments appended."""
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text('#!/bin/sh\nexec ' + shlex.join([str(c) for c in command]) + ' "$@"\n')
    path.chmod(0o755)


class LabAndroidCase(AndroidCase, HostCase):
    """Emulators on the host `lab` (#844): fake_ssh runs a simulated lab whose ps, ss, kill,
    taskset and SDK (adb, emulator, avdmanager) are fakes with lab's own state and call log;
    its files live in the test folder. Nothing reaches a real host."""

    def setUp(self):
        super().setUp()
        self.lab_home = self.tmp / 'lab-home'
        self.lab_root = self.lab_home / 'vm'
        self.lab_sdk = self.lab_home / 'android/sdk'
        self.lab_java = self.lab_home / 'android/jdk-17'
        self.lab_bin = self.tmp / 'lab-bin'
        self.lab_state = self.tmp / 'android-lab.json'
        self.lab_proc = self.tmp / 'proc-lab'
        fake = TESTS / 'fake_android.py'
        for role in ('ps', 'ss', 'kill', 'taskset'):
            shim(self.lab_bin / role, sys.executable, fake, role)
        shim(self.lab_sdk / 'platform-tools/adb', sys.executable, fake, 'adb')
        shim(self.lab_sdk / 'emulator/emulator', sys.executable, fake, 'emulator')
        shim(self.lab_sdk / 'cmdline-tools/latest/bin/avdmanager', sys.executable,
             TESTS / 'fake_avdmanager.py')
        shim(self.lab_java / 'bin/java', 'true')
        (self.lab_sdk / 'system-images/android-35/google_apis_playstore/x86_64').mkdir(parents=True)
        self.lab_root.mkdir(parents=True)
        self.write_lab_android({'procs': {}})
        self.set_host('lab', shell=True, home_dir=str(self.lab_home), home=str(self.lab_home),
                      bin=str(self.lab_bin), android_state=str(self.lab_state),
                      proc=str(self.lab_proc))
        self.lab = {**LAB, 'vm_root': str(self.lab_root), 'android_sdk': str(self.lab_sdk),
                    'java_home': str(self.lab_java)}
        self.lab_setup(lab=self.lab)

    def tearDown(self):
        super().tearDown()
        # On lab too: never the default 5037 server, never an emulator registered with it.
        for call in self.lab_events('adb'):
            self.assertEqual(call[1], '-P', call)
            self.assertIn(int(call[2]), vm.ADB_SERVER_PORTS, call)
        self.assertEqual(self.lab_android().get('registered_5037', []), [])

    def write_lab_android(self, state):
        self.lab_state.write_text(json.dumps(state))
        fake_android.sync_proc(state, self.lab_proc)

    def lab_android(self):
        return json.loads(self.lab_state.read_text())

    def lab_events(self, kind=None):
        rows = [json.loads(line) for line in (self.tmp / 'events-lab.jsonl').read_text().splitlines()]
        return [r for r in rows if r[0] != 'docker' and (kind is None or r[0] == kind)]

    def lab_emulators(self):
        found = {}
        for argv in self.lab_android()['procs'].values():
            if '-avd' in argv:
                found[argv[argv.index('-avd') + 1]] = int(argv[argv.index('-port') + 1])
        return found

    def ssh_texts(self):
        return [c[2] for c in self.calls('ssh')]

    def add_lab_avd(self, name='lab-a35', *extra, **kw):
        return self.ok('add', 'android', '--host', 'lab', '--avd', name, '--memory-gb', '4',
                       '--cores', '4', '--disk-gb', '15', *extra, **kw)

    def avds(self):
        return vm.safe_yaml().load((self.root / 'machines.yaml').read_text()).get('avds') or {}

    def make_lab_avd(self, name, folder=None):
        """An AVD on lab that vm did not create (avdmanager run there by hand)."""
        self.make_avd(name, folder or self.lab_home / '.android/avd', 'hw.ramSize=2G',
                      image='system-images/android-35/google_apis_playstore/x86_64/')

    def borrow_lab(self, name='lab-a35', **kw):
        return self.ok('borrow', 'android', '測試', '--avd', name, **kw)


class LabAndroidAddTests(LabAndroidCase):
    def test_add_creates_the_avd_on_lab_and_registers_it(self):
        out = self.add_lab_avd()
        self.assertIn('已在主機 lab 建立並登記模擬器 lab-a35', out)
        self.assertEqual(self.avds(), {'lab-a35': {
            'host': 'lab', 'memory_gb': 4.0, 'cores': 4, 'disk_gb': 15.0,
            'image': vm.DEFAULT_ANDROID_IMAGE, 'device': vm.DEFAULT_ANDROID_DEVICE}})
        config = (self.lab_root / 'avd/lab-a35.avd/config.ini').read_text()
        self.assertIn('hw.ramSize=4096\nhw.cpu.ncore=4\ndisk.dataPartition.size=15G\n', config)
        self.assertNotIn('hw.cpu.ncore = 2', config)
        self.assertIn('hw.device.name=pixel_6', config)
        call = self.lab_events('avdmanager')[0]
        self.assertEqual(call[1:11], ['create', 'avd', '-n', 'lab-a35', '-k', vm.DEFAULT_ANDROID_IMAGE,
                                      '-d', 'pixel_6', '-p', str(self.lab_root / 'avd/lab-a35.avd')])
        self.assertEqual(call[11], {'JAVA_HOME': str(self.lab_java),
                                    'ANDROID_AVD_HOME': str(self.lab_root / 'avd')})
        index = json.loads((self.root / 'machines.index.json').read_text())
        self.assertEqual(index['avds']['lab-a35']['host'], 'lab')
        self.assertNotIn('lab-a35', self.leases())  # creating is not borrowing
        self.assertIn('android:lab-a35：關機｜沒有人借用｜主機 lab', self.ok('list', 'android'))
        self.assertIn('硬碟 155G', self.ok('host', 'list'))  # lwin 100 + lmid 40 + the AVD's 15

    def test_add_applies_the_android_rules_and_the_hosts_disk(self):
        base = ['add', 'android', '--host', 'lab', '--avd', 'x1']
        err = self.refused(*base, '--memory-gb', '3', '--cores', '2', '--disk-gb', '15')
        self.assertIn('記憶體 3G 低於最低 4G', err)
        err = self.refused(*base, '--memory-gb', '4', '--cores', '2', '--disk-gb', '14')
        self.assertIn('硬碟 14G 低於最低 15G', err)
        err = self.refused(*base, '--memory-gb', '13', '--cores', '5', '--disk-gb', '51')
        for part in ('核心 5 核心 超過最高 4 核心', '記憶體 13G 超過最高 12G', '硬碟 51G 超過最高 50G'):
            self.assertIn(part, err)
        self.assertIn('--human', err)
        self.ok(*base, '--memory-gb', '13', '--cores', '5', '--disk-gb', '20', '--human')
        # lab's disk limit is 200G: lwin 100 + lmid 40 + x1 20 = 160, so 41 more is over it
        err = self.refused('add', 'android', '--host', 'lab', '--avd', 'x2', '--memory-gb', '4',
                           '--cores', '2', '--disk-gb', '41')
        self.assertIn('已登記的機器共 160G＋x2 的 41G＝201G，超過上限', err)
        self.set_host('lab', disk_free_gb=60)
        err = self.refused('add', 'android', '--host', 'lab', '--avd', 'x3', '--memory-gb', '4',
                           '--cores', '2', '--disk-gb', '15')
        self.assertIn('主機 lab 的硬碟不夠登記 x3：剩 60.0G', err)
        self.assertEqual(sorted(self.avds()), ['x1'])
        self.assertEqual(len(self.lab_events('avdmanager')), 1)

    def test_add_refuses_names_any_host_has_and_hosts_not_set_up_for_android(self):
        err = self.refused('add', 'android', '--host', 'lab', '--avd', 'pixel', '--memory-gb', '4',
                           '--cores', '2', '--disk-gb', '15')
        self.assertIn('pixel 已經在 local 上，名稱在所有主機間不能重複', err)
        self.make_lab_avd('handmade')
        err = self.refused('add', 'android', '--host', 'lab', '--avd', 'handmade', '--memory-gb',
                           '4', '--cores', '2', '--disk-gb', '15')
        self.assertIn('handmade 已經在 lab 上', err)
        self.add_lab_avd()
        self.assertIn('已經登記在主機 lab', self.refused(
            'add', 'android', '--host', 'lab', '--avd', 'lab-a35', '--memory-gb', '4',
            '--cores', '2', '--disk-gb', '15'))
        self.assertIn('這台的模擬器照舊用 avdmanager', self.refused(
            'add', 'android', '--avd', 'z', '--memory-gb', '4', '--cores', '2', '--disk-gb', '15'))
        self.write_hosts({'lab': {**self.lab, 'kinds': ['windows']}})
        self.assertIn('不能放 Android 模擬器', self.refused(
            'add', 'android', '--host', 'lab', '--avd', 'z', '--memory-gb', '4', '--cores', '2',
            '--disk-gb', '15'))
        self.write_hosts({'lab': {k: v for k, v in self.lab.items() if k != 'java_home'}})
        self.assertIn('沒有 android_sdk 或 java_home', self.refused(
            'add', 'android', '--host', 'lab', '--avd', 'z', '--memory-gb', '4', '--cores', '2',
            '--disk-gb', '15'))
        self.assertEqual(sorted(self.avds()), ['lab-a35'])

    def test_a_failed_create_leaves_nothing_registered_or_half_made(self):
        state = json.loads(self.ssh_state.read_text())
        self.addCleanup(os.environ.pop, 'FAKE_AVDMANAGER_FAIL', None)
        os.environ['FAKE_AVDMANAGER_FAIL'] = '1'
        err = self.refused('add', 'android', '--host', 'lab', '--avd', 'lab-a35', '--memory-gb',
                           '4', '--cores', '4', '--disk-gb', '15')
        self.assertIn('在主機 lab 上建立模擬器 lab-a35 失敗', err)
        self.assertEqual(self.avds(), {})
        self.assertFalse((self.lab_root / 'avd/lab-a35.avd').exists())
        self.assertEqual(json.loads(self.ssh_state.read_text()), state)
        os.environ.pop('FAKE_AVDMANAGER_FAIL')
        (self.lab_sdk / 'system-images/android-35/google_apis_playstore/x86_64').rmdir()
        self.assertIn('主機上沒有系統映像', self.refused(
            'add', 'android', '--host', 'lab', '--avd', 'lab-a35', '--memory-gb', '4', '--cores',
            '4', '--disk-gb', '15'))

    def test_vm_add_without_android_still_needs_the_machine_options(self):
        err = self.refused('add', 'w3', '--memory-gb', '12', '--purpose', 'x')
        self.assertIn('少了 --container、--ssh-host', err)
        err = self.refused('add', 'w3', '--container', 'c', '--memory-gb', '12', '--ssh-host', 's',
                           '--purpose', 'x', '--cores', '2')
        self.assertIn('--cores 只用在 vm add android --host', err)


class LabAndroidBorrowTests(LabAndroidCase):
    def test_borrow_boots_the_lab_emulator_isolated_on_lab_and_pinned_to_free_cores(self):
        self.add_lab_avd()
        out = self.borrow_lab()
        self.assertIn('在主機 lab 上', out)
        self.assertIn('固定核心 0-3', out)
        lease = self.lease('lab-a35')
        self.assertEqual((lease['host'], lease['cores'], lease['serial'], lease['memory_gb']),
                         ('lab', '0-3', 'emulator-5600', 6.0))
        self.assertEqual(lease['avd_home'], str(self.lab_root / 'avd'))
        self.assertEqual(lease['sdk'], str(self.lab_sdk))
        self.assertEqual(self.lab_emulators(), {'lab-a35': 5600})
        self.assertEqual(self.emulators(), {})  # nothing started on this controller
        self.assertEqual(self.lab_events('taskset'), [['taskset', '-c', '0-3']])
        state = self.lab_android()
        pid = next(p for p, argv in state['procs'].items() if fake_android.avd_of(argv))
        self.assertEqual(state['affinity'][pid], '0-3')
        env = state['env'][pid]
        self.assertEqual({k: env.get(k) for k in ('ADB_USB', 'ADB_MDNS', 'ADB_EMU')},
                         vm.ADB_ISOLATION)
        self.assertEqual(env['ANDROID_ADB_SERVER_PORT'], str(lease['adb_port']))
        self.assertEqual(env['VM_ADB_LEASE'], lease['lease_id'])
        servers = {fake_android.server_port(a): state['env'][p] for p, a in state['procs'].items()
                   if fake_android.server_port(a)}
        self.assertEqual(list(servers), [lease['adb_port']])
        self.assertEqual(servers[lease['adb_port']]['VM_ADB_LEASE'], lease['lease_id'])
        self.assertTrue((self.lab_root / 'android/lab-a35.log').exists())
        self.assertIn('android:lab-a35：開機中｜借用者 aaaa', self.ok('list'))
        self.assertIn('記憶體 6G、核心 4（0,1,2,3）', self.ok('host', 'list'))

    def test_cores_are_the_lowest_free_ones_on_lab_or_the_borrow_is_refused(self):
        self.add_lab_avd()
        state = self.lab_docker()
        for container in ('lab-vm-win', 'lab-vm-mid'):  # cores 0-3 and 4-7 run on lab
            state[container]['running'] = True
        self.set_lab_docker(state)
        self.write_hosts({'lab': {**self.lab, 'limits': {'memory_gb': 30, 'cores': 16,
                                                         'disk_gb': 200}}})
        self.borrow_lab(when=at(minutes=11))
        self.assertEqual(self.lease('lab-a35')['cores'], '8-11')
        self.ok('return', 'android', '--avd', 'lab-a35', when=at(minutes=12))
        self.set_host('lab', cores=10)  # only 8 and 9 are free; the core limit (16) is not hit
        err = self.refused('borrow', 'android', '測試', '--avd', 'lab-a35', when=at(minutes=13))
        self.assertIn('主機 lab 沒有 4 個空閒核心', err)
        self.assertNotIn('android:lab-a35', self.leases())
        self.assertEqual(len(self.lab_events('emulator')), 1)

    def test_lab_emulator_memory_counts_on_lab_against_its_limit(self):
        self.add_lab_avd()
        state = self.lab_docker()
        for container in ('lab-vm-win', 'lab-vm-mid'):
            state[container]['running'] = True
        self.set_lab_docker(state)
        err = self.refused('borrow', 'android', '測試', '--avd', 'lab-a35')
        self.assertIn('正在執行的 18G＋這台 6G＝24G，上限 23G', err)
        self.assertNotIn('android:lab-a35', self.leases())
        self.assertEqual(self.lab_events('emulator'), [])

    def test_an_unregistered_lab_avd_is_listed_refused_and_never_booted(self):
        self.make_lab_avd('handmade')
        self.assertIn('android:handmade：關機｜沒有人借用｜主機 lab｜未登記：主機 lab 上沒經 vm add android 建立',
                      self.ok('list', 'android'))
        err = self.refused('borrow', 'android', '測試', '--avd', 'handmade')
        self.assertIn('沒有經 vm add android --host lab 登記，不能借（也沒有開機）', err)
        self.assertEqual(self.leases(), {})
        self.assertEqual(self.lab_events('emulator'), [])
        self.assertEqual(self.lab_events('adb'), [])
        self.assertEqual([e for e in self.log() if e['action'] == 'borrow'], [])

    def test_a_name_on_two_hosts_is_marked_and_cannot_be_borrowed_until_renamed(self):
        self.make_lab_avd('pixel')  # same name as an AVD on this controller
        out = self.ok('list', 'android')
        self.assertIn('android:pixel：關機｜沒有人借用｜同名模擬器在 lab、local 兩台主機上，改名前不能借', out)
        err = self.refused('borrow', 'android', '測試', '--avd', 'pixel')
        self.assertIn('同時出現在 lab、local', err)
        self.assertEqual(self.leases(), {})
        self.assertEqual(self.emulators(), {})
        self.ok('borrow', 'android', '測試', '--avd', 'tablet')  # other local AVDs as before
        # A registered lab AVD whose name later shows up here is refused the same way.
        self.add_lab_avd()
        self.make_avd('lab-a35', self.avd_dirs[1], 'hw.ramSize=2G')
        self.assertIn('同時出現在 lab、local', self.refused('borrow', 'android', 'x', '--avd', 'lab-a35'))

    def test_emulator_args_may_not_ask_lab_for_more_cores_than_registered(self):
        self.add_lab_avd()
        err = self.refused('borrow', 'android', '測試', '--avd', 'lab-a35', '--emulator-args',
                           '-cores 6')
        self.assertIn('-cores 6 超過這台模擬器登記的 4 核心', err)
        self.assertEqual(self.leases(), {})
        self.ok('borrow', 'android', '測試', '--avd', 'lab-a35', '--emulator-args', '-cores 2')
        self.assertEqual(self.lease('lab-a35')['cores'], '0-1')

    def test_local_emulators_behave_as_before_and_are_pinned_too(self):
        out = self.ok('borrow', 'android', '測試', '--avd', 'pixel')
        self.assertIn('固定核心 0-1', out)  # no hw.cpu.ncore in its config: 2 cores
        lease = self.lease('pixel')
        self.assertNotIn('host', lease)
        self.assertEqual(lease['cores'], '0-1')
        self.assertEqual(self.calls('taskset'), [['taskset', '-c', '0-1']])
        self.assertEqual(self.emulators(), {'pixel': 5600})
        self.assertEqual(self.lab_events('emulator'), [])
        self.ok('borrow', 'android', '測試', '--avd', 'tablet', '--emulator-args', '-cores 3',
                who='bebe')
        self.assertEqual(self.lease('tablet')['cores'], '2-4')

    def test_a_lab_host_the_watcher_found_down_does_not_slow_local_borrows(self):
        self.add_lab_avd()
        self.set_host('lab', down=True)
        self.watch(at(minutes=1))
        before = len(self.calls('ssh'))
        self.ok('borrow', 'android', '測試', '--avd', 'pixel', when=at(minutes=2))
        self.assertEqual(len(self.calls('ssh')), before)
        err = self.refused('borrow', 'android', '測試', '--avd', 'lab-a35', who='bebe',
                           when=at(minutes=3))
        self.assertIn('主機 lab 連不上', err)
        self.assertNotIn('android:lab-a35', self.leases())
        self.assertIn('注意：主機 lab 連不上', self.ok('list', 'android', when=at(minutes=3)))


class LabAndroidAdbTests(LabAndroidCase):
    def setUp(self):
        super().setUp()
        self.add_lab_avd()
        self.borrow_lab()
        self.work = self.tmp / 'work'  # the borrower's working folder on this controller
        self.work.mkdir()

    def vm_lab_adb(self, *args, **kw):
        return subprocess.run([sys.executable, str(SCRIPT), 'adb', 'android', '--avd', 'lab-a35',
                               '--', *args], env={**self.env(), **kw.get('env', {})},
                              capture_output=True, text=True, timeout=60, cwd=self.work)

    def lab_tmp(self):
        base = self.lab_root / 'android/tmp'
        return sorted(str(p.relative_to(base)) for p in base.rglob('*')) if base.exists() else []

    def test_install_push_and_pull_move_files_between_this_controller_and_lab(self):
        apk = self.work / 'app.apk'
        apk.write_bytes(b'PK\x03\x04 only on the controller')
        result = self.vm_lab_adb('install', '-r', 'app.apk')
        self.assertEqual(result.returncode, 0, result.stderr)
        state = self.lab_android()
        self.assertEqual(state['installed'], ['app.apk'])
        self.assertEqual(bytes.fromhex(state['installed_bytes']['app.apk']), apk.read_bytes())
        install = [c for c in self.lab_events('adb') if 'install' in c][0]
        lease_id = self.lease('lab-a35')['lease_id']
        self.assertTrue(install[-1].startswith(f'{self.lab_root}/android/tmp/{lease_id}/'), install)
        self.assertEqual(install[3:6], ['-s', 'emulator-5600', 'install'])
        data = bytes(range(256)) * 7 + b'\x00end'
        (self.work / 'data.bin').write_bytes(data)
        result = self.vm_lab_adb('push', 'data.bin', '/sdcard/data.bin')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.lab_android()['remote_files']['/sdcard/data.bin'], len(data))
        (self.work / 'back').mkdir()
        result = self.vm_lab_adb('pull', '/sdcard/data.bin', 'back')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual((self.work / 'back/data.bin').read_bytes(), data)  # bit for bit
        result = self.vm_lab_adb('pull', '/sdcard/data.bin')  # into the working folder
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual((self.work / 'data.bin').read_bytes(), data)
        result = self.vm_lab_adb('pull', '/sdcard/data.bin', 'renamed.bin')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual((self.work / 'renamed.bin').read_bytes(), data)
        self.assertEqual(self.lab_tmp(), [lease_id])  # each command's folder is gone again
        sent = ' '.join(self.ssh_texts())
        self.assertNotIn(str(self.work), sent.replace(f'-C {self.work}', ''))

    def test_shell_and_other_commands_run_on_lab_and_return_adbs_exit_code(self):
        result = self.vm_lab_adb('shell', 'getprop', 'sys.boot_completed')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('fake adb ran shell getprop sys.boot_completed on emulator-5600 via 5700',
                      result.stdout)
        state = self.lab_android()
        state['adb_exit'] = 3
        self.write_lab_android(state)
        self.assertEqual(self.vm_lab_adb('shell', 'false').returncode, 3)
        result = self.vm_lab_adb('install-multiple', 'a.apk', 'b.apk')
        self.assertEqual(result.returncode, 1)
        self.assertIn('只會替 install、push、pull 搬檔案', result.stderr)
        result = self.vm_lab_adb('connect', '1.2.3.4')
        self.assertIn('vm adb 不接受 connect', result.stderr)

    def test_install_options_with_values_still_find_the_apk_last(self):
        (self.work / 'app.apk').write_bytes(b'apk')
        state = self.lab_android()
        result = self.vm_lab_adb('install', '-r', '-t', 'app.apk')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('app.apk', self.lab_android()['installed'])
        result = self.vm_lab_adb('install', 'app.apk', '-r')
        self.assertEqual(result.returncode, 1)
        self.assertIn('寫在最後', result.stderr)
        del state

    def test_missing_local_files_are_refused_before_anything_is_sent(self):
        before = len(self.lab_events())
        result = self.vm_lab_adb('install', 'nope.apk')
        self.assertEqual(result.returncode, 1)
        self.assertIn('找不到你這台的 nope.apk', result.stderr)
        result = self.vm_lab_adb('pull', '/sdcard/x', 'no/such/dir/x')
        self.assertIn('不是你這台上已存在的資料夾', result.stderr)
        self.assertEqual(len(self.lab_events()), before)

    def test_a_retry_reuses_the_file_already_on_lab(self):
        (self.work / 'data.bin').write_bytes(b'1234567890')
        state = self.lab_android()
        state['not_found'] = 1  # the first push finds no device: nothing was sent, so retried
        self.write_lab_android(state)
        result = self.vm_lab_adb('push', 'data.bin', '/sdcard/d.bin')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('第 1/2 次重試 push', result.stderr)
        self.assertEqual(len([t for t in self.ssh_texts() if 'vm-put' in t]), 1)
        pushes = [c for c in self.lab_events('adb') if 'push' in c]
        self.assertEqual(len(pushes), 2)
        self.assertEqual(pushes[0][-2], pushes[1][-2])  # the same file there both times
        self.assertEqual(self.lab_android()['remote_files']['/sdcard/d.bin'], 10)

    def test_a_pull_that_dropped_is_pulled_again_and_checked_by_size(self):
        state = self.lab_android()
        state['remote_files'] = {'/sdcard/big.bin': 1000}
        state['drops'] = 1
        self.write_lab_android(state)
        result = self.vm_lab_adb('pull', '/sdcard/big.bin', 'big.bin')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('第 1/2 次重試 pull', result.stderr)
        self.assertEqual((self.work / 'big.bin').stat().st_size, 1000)
        state = self.lab_android()
        state['short_pull'] = 3
        self.write_lab_android(state)
        result = self.vm_lab_adb('pull', '/sdcard/big.bin', 'big2.bin')
        self.assertEqual(result.returncode, 1)
        self.assertIn('是 999 位元組，裝置上是 1000 位元組', result.stderr)

    def test_an_uncertain_install_is_reported_not_retried(self):
        (self.work / 'app.apk').write_bytes(b'apk')
        state = self.lab_android()
        state['drops'] = 1
        self.write_lab_android(state)
        result = self.vm_lab_adb('install', 'app.apk')
        self.assertEqual(result.returncode, 1)
        self.assertIn('結果不確定', result.stderr)
        self.assertEqual(len([c for c in self.lab_events('adb') if 'install' in c]), 1)

    def test_only_the_borrower_may_use_it(self):
        result = subprocess.run([sys.executable, str(SCRIPT), 'adb', 'android', '--avd', 'lab-a35',
                                 '--', 'devices'], env=self.env('bebe'), capture_output=True,
                                text=True, timeout=60)
        self.assertEqual(result.returncode, 1)
        self.assertIn('aaaa 借用中', result.stderr)

    def test_return_stops_it_on_lab_through_its_console_and_clears_the_lab_folder(self):
        lease_id = self.lease('lab-a35')['lease_id']
        leftover = self.lab_root / f'android/tmp/{lease_id}/abandoned'
        leftover.mkdir(parents=True)  # e.g. from a vm adb cut off mid-way
        self.ok('return', 'android', '--avd', 'lab-a35')
        self.assertEqual(self.lab_emulators(), {})
        self.assertEqual(self.lab_events('console'), [['console', '5600', 'lab-a35']])
        self.assertFalse((self.lab_root / f'android/tmp/{lease_id}').exists())
        self.assertNotIn('android:lab-a35', self.leases())
        state = self.lab_android()
        self.assertFalse([a for a in state['procs'].values() if fake_android.server_port(a)])
        stop = [e for e in self.log() if e['action'] == 'stop'][-1]
        self.assertEqual(stop['route'], 'console-kill')

    def test_the_watcher_ends_an_expired_lab_emulator_and_keeps_it_while_lab_is_down(self):
        self.set_host('lab', down=True)
        self.watch(at(hours=3, minutes=1))
        self.assertIn('android:lab-a35', self.leases())
        self.assertIn('android:lab-a35：主機連不上', self.ok('list'))
        self.assertEqual(len(self.lab_emulators()), 1)
        self.set_host('lab', down=False)
        self.watch(at(hours=3, minutes=2))
        self.assertNotIn('android:lab-a35', self.leases())
        self.assertEqual(self.lab_emulators(), {})

    def test_start_after_a_stop_pins_again_and_boots_on_lab(self):
        state = self.lab_android()
        state['procs'] = {p: a for p, a in state['procs'].items() if not fake_android.avd_of(a)}
        self.write_lab_android(state)  # the emulator went away (e.g. crashed)
        out = self.ok('start', 'android', '--avd', 'lab-a35')
        self.assertIn('固定核心 0-3', out)
        self.assertEqual(self.lab_emulators(), {'lab-a35': 5600})
        self.assertEqual(self.lab_events('taskset'), [['taskset', '-c', '0-3']] * 2)


class RemoteScriptTests(unittest.TestCase):
    """vm's scripts for another host, run for real here (the fake lab answers them without
    running them): the console session against a stand-in console, the process mark of a
    child this test starts, and the detached start."""

    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix='vm-scripts-'))
        self.addCleanup(subprocess.run, ['rm', '-rf', str(self.tmp)])

    def console(self, name, auth=True, kill_reply=True, refuse_auth=False):
        """A one-session stand-in emulator console on a free port: (port, what it heard)."""
        import socket
        import threading
        server = socket.socket()
        server.bind(('127.0.0.1', 0))
        server.listen(1)
        self.addCleanup(server.close)
        heard = []

        def serve():
            conn, _ = server.accept()
            with conn:
                out = conn.makefile('rwb')
                out.write(b'Android Console: type help\r\n'
                          + (b'Android Console: Authentication required\r\n' if auth else b'')
                          + b'OK\r\n')
                out.flush()
                for raw in out:
                    line = raw.decode().strip()
                    heard.append(line)
                    if refuse_auth and line.startswith('auth '):
                        out.write(b'KO: authentication token does not match\r\n')
                    elif line == 'avd name':
                        out.write(f'{name}\r\nOK\r\n'.encode())
                    elif line == 'kill':
                        if kill_reply:
                            out.write(b'OK: killing emulator, bye bye\r\n')
                        out.flush()
                        return
                    else:
                        out.write(b'OK\r\n')
                    out.flush()

        thread = threading.Thread(target=serve, daemon=True)
        thread.start()
        return server.getsockname()[1], heard

    def run_console(self, port, avd):
        (self.tmp / '.emulator_console_auth_token').write_text('tok123\n')
        return subprocess.run(['bash', '-c', vm.CONSOLE_SCRIPT, vm.CONSOLE_NAME, str(port), avd],
                              env={**os.environ, 'HOME': str(self.tmp)}, capture_output=True,
                              text=True, timeout=30)

    def test_the_console_script_kills_only_the_named_avd(self):
        port, heard = self.console('lab-a35')
        result = self.run_console(port, 'lab-a35')
        self.assertEqual((result.returncode, result.stdout), (0, 'lab-a35\n'), result.stderr)
        self.assertEqual(heard, ['auth tok123', 'avd name', 'kill'])
        port, heard = self.console('other', auth=False)
        result = self.run_console(port, 'lab-a35')
        self.assertEqual((result.returncode, result.stdout), (0, 'other\n'))
        self.assertEqual(heard, ['avd name'])

    def test_the_console_script_says_why_it_failed(self):
        import socket
        with socket.socket() as probe:
            probe.bind(('127.0.0.1', 0))
            port = probe.getsockname()[1]  # closed again: nothing listens there
        result = self.run_console(port, 'lab-a35')
        self.assertEqual(result.returncode, 3)
        self.assertIn(f'連不上主控台 {port}', result.stderr)
        port, heard = self.console('lab-a35', refuse_auth=True)
        result = self.run_console(port, 'lab-a35')
        self.assertEqual(result.returncode, 5)
        self.assertIn(f'主控台 {port} 回覆 KO: authentication token does not match', result.stderr)
        self.assertEqual(heard, ['auth tok123'])  # never asked the name, never sent kill

    def test_the_process_mark_script_reads_owner_and_lease_mark(self):
        child = subprocess.Popen(['sleep', '30'], env={**os.environ, 'VM_ADB_LEASE': 'abc123'})
        self.addCleanup(child.wait)
        self.addCleanup(child.kill)
        result = subprocess.run(['sh', '-c', vm.PROC_MARK_SCRIPT, vm.PROC_MARK_NAME,
                                 str(child.pid)], capture_output=True, text=True, timeout=30)
        self.assertEqual(result.stdout, f'me={os.getuid()}\nuid={os.getuid()}\n'
                                        'VM_ADB_LEASE=abc123\n')
        gone = subprocess.run(['sh', '-c', vm.PROC_MARK_SCRIPT, vm.PROC_MARK_NAME, '999999999'],
                              capture_output=True, text=True, timeout=30)
        self.assertEqual(gone.returncode, 1)

    def test_the_start_script_detaches_and_prints_the_pid(self):
        log = self.tmp / 'android/x.log'
        result = subprocess.run(['sh', '-c', vm.EMULATOR_START_SCRIPT, vm.EMULATOR_START_NAME,
                                 str(log), 'sh', '-c', 'echo started; sleep 0.2'],
                                capture_output=True, text=True, timeout=30)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertTrue(result.stdout.strip().isdigit())
        deadline = time.monotonic() + 10
        while 'started' not in (log.read_text() if log.exists() else '') \
                and time.monotonic() < deadline:
            time.sleep(0.1)
        self.assertIn('started', log.read_text())


class LabWindowsTests(HostCase):
    """A Windows machine on lab (#845): vm builds its container there from the create section;
    the password file goes over only for docker create and never stays."""

    def setUp(self):
        super().setUp()
        self.lab_setup(lab={**LAB, 'vm_root': self.lab_vm_root()})  # lwin 100G + lmid 40G
        (self.root / 'ssh').mkdir()
        (self.root / 'ssh/windows.env').write_text('USERNAME=me\nPASSWORD=hunter2-secret\n')
        self.secrets_dir = Path(self.lab_vm_root()) / '.tmp'

    def add_win(self, name='lwin2'):
        create = self.tmp / f'create-{name}.sh'
        create.write_text(windows_create(self.lab_vm_root(), name, 12, 60, '8-11',
                                         extra_env=f'--env-file {self.lab_vm_root()}/ssh/windows.env '))
        return self.vm('add', name, '--host', 'lab', '--container', f'c-{name}',
                       '--memory-gb', '12', '--disk-gb', '60', '--port', 'web=8100',
                       '--ssh-host', f'vm-{name}', '--purpose', '安裝', '--create-file', str(create))

    def leftovers(self):
        return sorted(p.name for p in self.secrets_dir.iterdir()) if self.secrets_dir.exists() else []

    def update_lab_docker(self, **extra):
        path = self.tmp / 'docker-lab.json'
        state = json.loads(path.read_text())
        state.update(extra)
        path.write_text(json.dumps(state))

    def test_add_builds_the_container_on_lab_bound_to_its_loopback_and_leaves_no_password(self):
        result = self.add_win()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('已在主機 lab 建立容器 c-lwin2（只建立，沒有開機', result.stdout)
        container = self.lab_docker()['c-lwin2']
        self.assertFalse(container['running'])
        self.assertEqual(container['env_files'], ['USERNAME=me\nPASSWORD=hunter2-secret\n'])
        args = container['args']
        self.assertEqual([args[i + 1] for i, w in enumerate(args) if w == '-p'],
                         ['127.0.0.1:8100:8006'])  # nothing reachable from outside lab
        self.assertIn(f'{self.lab_vm_root()}/lwin2/storage:/storage', args)
        self.assertTrue((Path(self.lab_vm_root()) / 'lwin2/storage').is_dir())
        copy = args[args.index('--env-file') + 1]
        self.assertTrue(copy.startswith(f'{self.secrets_dir}/env-lwin2-'), copy)
        self.assertEqual(self.leftovers(), [])  # shredded right after docker create
        self.assertEqual(stat_mode(self.secrets_dir), 0o700)
        self.assertEqual([c[1] for c in self.lab_calls()], ['image', 'pull', 'create'])
        for text in (json.dumps(self.calls()), (self.root / 'vm.log').read_text(), result.stdout):
            self.assertNotIn('hunter2', text)  # sent on ssh's standard input only
        self.assertIn('不用加保留清單', result.stdout)  # lab has no docker-clean here
        self.assertIn('create', [e['action'] for e in self.log()])
        self.ok('start', 'lwin2')
        self.assertTrue(self.lab_docker()['c-lwin2']['running'])

    def test_the_container_goes_on_labs_own_keep_list_when_it_has_one(self):
        keep = self.tmp / 'lab-home/.config/docker-clean/containers.yaml'
        keep.parent.mkdir(parents=True)
        keep.write_text(KEEP_LIST)
        keep.chmod(0o640)
        result = self.add_win()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(keep.read_text(), KEEP_LIST.replace('    - busi-vm-mac\n',
                                                             '    - busi-vm-mac\n    - c-lwin2\n'))
        self.assertEqual(stat_mode(keep), 0o640)
        self.assertNotIn('c-lwin2', self.keep_list.read_text())

    def test_a_failed_docker_create_still_removes_the_password_and_vm_create_retries(self):
        self.update_lab_docker(fail_create=True)
        result = self.add_win()
        self.assertEqual(result.returncode, 1)
        self.assertIn('已登記 lwin2', result.stderr)
        self.assertIn('docker create 失敗', result.stderr)
        self.assertIn('vm create lwin2', result.stderr)
        self.assertEqual(self.leftovers(), [])
        self.assertIn('lwin2', self.machines())
        self.assertEqual(self.leases()['lwin2']['borrower'], 'aaaa')
        self.update_lab_docker(fail_create=False)
        self.assertIn('lwin2 由 aaaa', self.refused('create', 'lwin2', who='bebe'))
        self.assertIn('已在主機 lab 建立容器 c-lwin2', self.ok('create', 'lwin2'))
        self.assertEqual(self.leftovers(), [])
        self.assertIn('已經有容器 c-lwin2', self.refused('create', 'lwin2'))
        self.ok('borrow', 'win', '測試', who='bebe')
        self.assertIn('在這台主機上', self.refused('create', 'win', who='bebe'))

    def test_a_drop_after_the_copy_leaves_it_until_the_first_contact_after_reconnecting(self):
        self.set_host('lab', drop_after='vm-put-secret')
        result = self.add_win()
        self.assertEqual(result.returncode, 1)
        self.assertIn('途中失敗', result.stderr)
        self.assertIn('vm status lwin2', result.stderr)
        self.assertEqual(len(self.leftovers()), 1)  # stays while lab is away
        self.assertNotIn('c-lwin2', self.lab_docker())
        self.assertIn('tmp-left', [e['action'] for e in self.log()])
        self.assertIn('lwin2：主機連不上', self.ok('list'))
        self.assertEqual(len(self.leftovers()), 1)
        self.set_host('lab', down=False)
        before = len(self.calls('ssh'))
        self.assertIn('容器未建立', self.ok('status', 'lwin2'))
        self.assertIn('vm-sweep', self.calls('ssh')[before][2])  # the very first call to lab
        self.assertEqual(self.leftovers(), [])
        self.assertIn('tmp-sweep', [e['action'] for e in self.log()])
        self.ok('create', 'lwin2')
        self.assertEqual(self.leftovers(), [])

    def test_a_drop_while_docker_create_runs_is_swept_by_the_next_watcher_round(self):
        self.set_host('lab', drop_after='docker create')
        result = self.add_win()
        self.assertEqual(result.returncode, 1)
        self.assertIn('容器可能建好了也可能沒有', result.stderr)
        self.assertIn('c-lwin2', self.lab_docker())  # it went through before the link dropped
        self.assertEqual(len(self.leftovers()), 1)
        self.set_host('lab', down=False)
        self.watch(at(minutes=1))
        self.assertEqual(self.leftovers(), [])
        self.assertIn('已經有容器 c-lwin2', self.refused('create', 'lwin2'))

    def test_a_sweep_waits_while_another_vm_action_holds_the_lock(self):
        self.secrets_dir.mkdir(parents=True)
        (self.secrets_dir / 'env-lx-0').write_text('PASSWORD=in-use\n')
        holder = open(self.root / '.lock', 'a')
        self.addCleanup(holder.close)
        fcntl.flock(holder, fcntl.LOCK_EX)  # e.g. a vm create between copying and docker create
        seen = {}

        def release():
            time.sleep(0.5)
            seen['while_held'] = self.leftovers()
            seen['calls'] = [c[2] for c in self.calls('ssh')]
            fcntl.flock(holder, fcntl.LOCK_UN)

        thread = threading.Thread(target=release)
        thread.start()
        machine = self.in_process()
        self.assertIn('lwin：', machine.list())  # waits for the lock before contacting lab
        thread.join()
        self.assertEqual(seen['while_held'], ['env-lx-0'])  # untouched while the holder works
        self.assertEqual(seen['calls'], [])  # and nothing reached lab before the sweep
        self.assertIn('vm-sweep', self.calls('ssh')[0][2])
        self.assertEqual(self.leftovers(), [])

    def test_a_leftover_that_cannot_be_removed_stops_every_action_on_lab(self):
        self.ok('borrow', 'lwin', '測試')
        self.secrets_dir.mkdir(parents=True, exist_ok=True)
        (self.secrets_dir / 'env-lx-0').write_text('PASSWORD=left\n')
        self.secrets_dir.chmod(0o500)  # shred and rm both fail
        self.addCleanup(self.secrets_dir.chmod, 0o700)
        err = self.refused('return', 'lwin')
        self.assertIn('密碼暫存檔刪不掉', err)
        self.assertIn('env-lx-0', err)
        self.assertTrue(self.lab_docker()['lab-vm-win']['running'])  # nothing else was done
        self.assertIn('lwin', self.leases())
        self.assertIn('lwin：主機連不上（主機 lab 上斷線留下的密碼暫存檔刪不掉', self.ok('list'))
        self.assertIn('tmp-sweep-failed', [e['action'] for e in self.log()])
        self.secrets_dir.chmod(0o700)
        self.ok('return', 'lwin')
        self.assertEqual(self.leftovers(), [])
        self.secrets_dir.chmod(0o000)  # a folder vm cannot even read
        self.assertIn('unreadable=', self.refused('borrow', 'lwin', '測試'))
        self.assertNotIn('lwin', self.leases())

    def test_vm_tunnel_sweeps_before_its_own_ssh(self):
        self.ok('borrow', 'lwin', '測試')
        self.secrets_dir.mkdir(parents=True, exist_ok=True)
        (self.secrets_dir / 'env-lx-0').write_text('PASSWORD=left\n')  # a drop after borrowing
        before = len(self.calls())
        self.ok('tunnel', 'lwin')
        kinds = [c[0] if c[0] != 'ssh' else ('sweep' if 'vm-sweep' in c[2] else 'ssh')
                 for c in self.calls()[before:] if c[0] in ('ssh', 'ssh-tunnel')]
        self.assertEqual(kinds[:2], ['sweep', 'ssh-tunnel'])
        self.assertEqual(self.leftovers(), [])


class TunnelTests(HostCase):
    """vm tunnel (#845): the borrower's SSH forward to a machine on lab, bound to 127.0.0.1 on
    both ends, closed when the lease ends."""

    def setUp(self):
        super().setUp()
        self.lab_setup()
        machines = self.machines()
        machines['lwin']['ports'] = {'web': 15530, 'rdp': 15531}
        self.write_machines(machines)

    def tunnels(self):
        return {pid: argv for pid, argv in self.android()['procs'].items() if argv[:1] == ['ssh']}

    def test_borrow_says_how_to_connect_and_vm_tunnel_forwards_each_port_on_loopback(self):
        out = self.ok('borrow', 'lwin', '測試')
        self.assertIn('vm tunnel lwin', out)
        self.assertIn('ssh -N -L 127.0.0.1:15530:127.0.0.1:15530 -L 127.0.0.1:15531:127.0.0.1:15531 lab',
                      out)
        out = self.ok('tunnel', 'lwin')
        self.assertIn('web：127.0.0.1:15530 → lab 的 127.0.0.1:15530', out)
        self.assertIn('rdp：127.0.0.1:15531 → lab 的 127.0.0.1:15531', out)
        [call] = self.calls('ssh-tunnel')
        self.assertEqual(call[1:3], ['lab', ['127.0.0.1:15530:127.0.0.1:15530',
                                            '127.0.0.1:15531:127.0.0.1:15531']])
        for needed in ('-f', '-N', 'ExitOnForwardFailure=yes', 'ControlMaster=no',
                       'ControlPath=none', 'GatewayPorts=no', 'BatchMode=yes'):
            self.assertIn(needed, call[3])
        [record] = self.leases()['lwin']['tunnels']
        self.assertEqual(record['ports'], {'web': [15530, 15530], 'rdp': [15531, 15531]})
        self.assertEqual(list(self.tunnels()), [str(record['pid'])])
        self.assertIn('轉接（vm 開的，vm tunnel lwin --close 關閉）', self.ok('status', 'lwin'))
        self.assertIn('已經開著', self.ok('tunnel', 'lwin'))
        self.assertEqual(len(self.calls('ssh-tunnel')), 1)
        self.ok('return', 'lwin')
        self.assertEqual(self.tunnels(), {})
        self.assertIn(['kill', '-TERM', str(record['pid'])], self.calls('kill'))
        self.assertIn('tunnel-close', [e['action'] for e in self.log()])

    def test_a_busy_local_port_gets_another_and_close_ends_the_tunnel(self):
        self.update_android(listeners=[{'port': 15530, 'pid': None}])
        self.ok('borrow', 'lwin', '測試')
        out = self.ok('tunnel', 'lwin')
        self.assertIn(f'web：127.0.0.1:{vm.TUNNEL_PORTS[0]} → lab 的 127.0.0.1:15530', out)
        self.assertIn('rdp：127.0.0.1:15531 → lab 的 127.0.0.1:15531', out)
        self.assertIn('已關閉 lwin 的轉接', self.ok('tunnel', 'lwin', '--close'))
        self.assertEqual(self.tunnels(), {})
        self.assertNotIn('tunnels', self.leases()['lwin'])
        self.assertIn('沒有 vm 開的轉接', self.ok('tunnel', 'lwin', '--close'))

    def test_a_tunnel_that_ended_on_its_own_is_shown_and_opened_again(self):
        self.ok('borrow', 'lwin', '測試')
        self.ok('tunnel', 'lwin')
        state = self.android()
        state['procs'] = {k: v for k, v in state['procs'].items() if v[:1] != ['ssh']}
        self.write_android(state)  # the link dropped and ssh gave up
        self.assertIn('轉接：已中斷', self.ok('status', 'lwin'))
        self.assertIn('已開 lwin 的轉接', self.ok('tunnel', 'lwin'))
        self.assertEqual(len(self.tunnels()), 1)
        self.assertEqual(len(self.calls('ssh-tunnel')), 2)

    def test_a_port_registered_to_a_machine_here_is_left_for_it(self):
        machines = self.machines()
        machines['lwin']['ports'] = {'web': 8006}  # win here is registered on 8006 (now off)
        self.write_machines(machines)
        self.ok('borrow', 'lwin', '測試')
        self.assertIn(f'web：127.0.0.1:{vm.TUNNEL_PORTS[0]} → lab 的 127.0.0.1:8006',
                      self.ok('tunnel', 'lwin'))

    def test_no_tunnel_while_a_failed_stop_is_pending(self):
        self.ok('borrow', 'lwin', '測試')
        self.ok('tunnel', 'lwin')
        path = self.tmp / 'docker-lab.json'
        path.write_text(json.dumps({**json.loads(path.read_text()), 'fail_stop': ['lab-vm-win']}))
        self.refused('return', 'lwin')  # the stop fails; the lease stays until it works
        self.assertEqual(self.tunnels(), {})
        self.assertIn('正在等關機', self.refused('tunnel', 'lwin'))
        self.assertEqual(self.tunnels(), {})

    def test_an_ssh_whose_forward_cannot_be_confirmed_is_ended(self):
        self.ok('borrow', 'lwin', '測試')
        self.update_android(hide_tunnels=True)
        machine = self.in_process()
        with mock.patch.object(vm, 'TUNNEL_LISTEN_WAIT_SECONDS', 0):
            with self.assertRaises(vm.Refused) as caught:
                machine.tunnel('lwin', False)
        self.assertIn('沒有開成', str(caught.exception))
        self.assertEqual(self.tunnels(), {})
        self.assertNotIn('tunnels', self.leases()['lwin'])

    def test_only_the_borrower_of_a_machine_on_another_host_opens_one(self):
        self.assertIn('沒有人借用', self.refused('tunnel', 'lwin'))
        self.ok('borrow', 'lwin', '測試')
        self.assertIn('lwin 由 aaaa', self.refused('tunnel', 'lwin', who='bebe'))
        self.ok('borrow', 'win', '測試', who='bebe')
        self.assertIn('不用轉接', self.refused('tunnel', 'win', who='bebe'))
        self.assertIn('vm adb', self.refused('tunnel', 'android'))
        self.set_host('lab', down=True)
        self.assertIn('主機 lab 連不上', self.refused('tunnel', 'lwin'))
        self.assertNotIn('tunnels', self.leases()['lwin'])
        self.assertEqual(self.tunnels(), {})

    def test_expiry_and_reclaim_close_the_tunnel(self):
        self.ok('borrow', 'lwin', '測試')
        self.ok('tunnel', 'lwin')
        self.watch(at(hours=3, minutes=1))
        self.assertNotIn('lwin', self.leases())
        self.assertEqual(self.tunnels(), {})
        self.ok('borrow', 'lwin', '再借', who='bebe', when=at(hours=3, minutes=2))
        self.ok('tunnel', 'lwin', who='bebe', when=at(hours=3, minutes=2))
        self.ok('reclaim', 'lwin', '--to-human', who=None, when=at(hours=3, minutes=3))
        self.assertEqual(self.tunnels(), {})
        self.assertNotIn('tunnels', self.leases()['lwin'])

    def test_an_expired_lease_on_an_unreachable_host_loses_its_tunnel(self):
        self.ok('borrow', 'lwin', '測試')
        self.ok('tunnel', 'lwin')
        self.set_host('lab', down=True)
        self.watch(at(hours=3, minutes=1))
        self.assertIn('lwin', self.leases())  # kept until lab is back
        self.assertEqual(self.tunnels(), {})

    def test_two_borrows_in_a_row_never_share_a_tunnel(self):
        self.ok('borrow', 'lwin', '測試')
        self.ok('tunnel', 'lwin')
        [first] = self.tunnels()
        self.ok('return', 'lwin')
        self.ok('borrow', 'lwin', '測試', who='bebe')
        self.ok('tunnel', 'lwin', who='bebe')
        [second] = self.tunnels()
        self.assertNotEqual(first, second)
        self.update_android(ignore_term=['ssh'], ignore_kill=['ssh'])  # it will not end
        self.assertIn('轉接沒能關掉', self.ok('return', 'lwin', who='bebe'))
        self.assertEqual(list(self.tunnels()), [second])
        state = json.loads((self.root / 'watch-state.json').read_text())
        self.assertEqual([r['machine'] for r in state['stray_tunnels']], ['lwin'])
        self.assertIn('還關不掉', self.refused('borrow', 'lwin', '測試'))
        self.assertNotIn('lwin', self.leases())
        self.update_android(ignore_term=[], ignore_kill=[])
        self.watch(at(minutes=1))
        self.assertEqual(self.tunnels(), {})
        self.assertEqual(json.loads((self.root / 'watch-state.json').read_text())['stray_tunnels'], [])
        self.ok('borrow', 'lwin', '測試', when=at(minutes=2))


class HostProbeScriptTests(unittest.TestCase):
    def test_the_probe_script_prints_every_key_vm_reads(self):
        tmp = Path(tempfile.mkdtemp(prefix='vm-probe-'))
        self.addCleanup(subprocess.run, ['rm', '-rf', str(tmp)])
        (tmp / 'bin').mkdir()
        docker = tmp / 'bin/docker'
        docker.write_text('#!/bin/sh\nexit 0\n')  # a stand-in: the real docker is never run
        docker.chmod(0o755)
        env = {**os.environ, 'PATH': f"{tmp / 'bin'}:{os.environ['PATH']}"}
        result = subprocess.run(['sh', '-c', vm.PROBE_SCRIPT, vm.PROBE_NAME,
                                 str(tmp / 'vm/not/yet'), str(tmp / 'sdk'), str(tmp / 'jdk')],
                                env=env, capture_output=True, text=True, timeout=30)
        self.assertEqual(result.returncode, 0, result.stderr)
        keys = [line.split('=', 1)[0] for line in result.stdout.splitlines()]
        for key in ('home', 'root', 'mem_total_kb', 'mem_available_kb', 'cores', 'kvm', 'tun',
                    'docker', 'disk_free_kb'):
            self.assertEqual(keys.count(key), 1, (key, result.stdout))
        self.assertIn('docker=ok', result.stdout)
        self.assertEqual(keys.count('android_missing'), 4)
        self.assertIn(f"java_missing={tmp / 'jdk/bin/java'}", result.stdout)
        tilde = subprocess.run(['sh', '-c', vm.PROBE_SCRIPT, vm.PROBE_NAME, '~/vm', '', ''],
                               env=env, capture_output=True, text=True, timeout=30)
        self.assertIn(f"root={os.environ['HOME']}/vm", tilde.stdout)
        self.assertNotIn('sdk=', tilde.stdout)
        tilde = subprocess.run(['sh', '-c', vm.PROBE_SCRIPT, vm.PROBE_NAME, '~/vm', '~/sdk',
                                '~/jdk'], env=env, capture_output=True, text=True, timeout=30)
        home = os.environ['HOME']
        self.assertIn(f'sdk={home}/sdk\njava={home}/jdk\n', tilde.stdout)
        self.assertIn(f'java_missing={home}/jdk/bin/java', tilde.stdout)


class PackagingTests(unittest.TestCase):
    def test_programs_live_in_the_skill_and_the_unit_runs_the_installed_copy(self):
        unit = (SKILL / 'scripts/vm-watch.service').read_text()
        exec_line = next(line for line in unit.splitlines() if line.startswith('ExecStart='))
        self.assertIn('%h/.agents/skills/vm/scripts/vm.py watch', exec_line)
        self.assertIn('Restart=always', unit)
        self.assertTrue(SCRIPT.is_file())

    def test_skill_text_covers_the_required_topics_without_host_secrets(self):
        text = (SKILL / 'SKILL.md').read_text() + (SKILL / 'FORMATS.md').read_text()
        for needle in ('vm borrow', 'vm extend', 'vm return', 'vm start', 'vm add',
                       'vm list', 'reclaim', 'docker create', '127.0.0.1', 'ssh', '遠端桌面',
                       '網頁畫面', '~/vm/browser/', 'host-guard', '不是資安防線', 'Codex',
                       'https://github.com/dockur/windows',
                       'https://github.com/sickcodes/Docker-OSX', 'vm borrow android',
                       '--avd', 'vm list android', 'emulator-5600', 'avdmanager create avd',
                       'hw.ramSize', '~/Android/qa88-avd', 'android_baseline', 'vm adb',
                       '主控台', 'lease_id', 'adb_port', 'adb_pid', 'adb_started_at',
                       'VM_ADB_LEASE', 'ADB_USB=0', 'nozeho-adb-hold2'):
            self.assertIn(needle, text)
        self.assertNotRegex(text, r'\]\((\.\./)+docs/|\(docs/')
        self.assertNotRegex(text, r'\b(10|192\.168|172\.(1[6-9]|2\d|3[01]))\.\d+\.\d+')
        self.assertNotRegex(text, r'BEGIN [A-Z ]*PRIVATE KEY|ssh-(rsa|ed25519) AAAA')
        self.assertNotIn(str(Path.home()), text)


if __name__ == '__main__':
    unittest.main()
