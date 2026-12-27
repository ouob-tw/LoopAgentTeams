#!/usr/bin/env -S uv run --quiet --script
# /// script
# requires-python = ">=3.10"
# dependencies = ["ruamel.yaml>=0.18"]
# ///
"""Lend the host's virtual machines (full-OS Docker containers and the host's Android
emulators) to agents and the user.

`vm.py <action>` is the borrowing command; `vm.py watch` is the single watcher that
reminds, expires, reclaims and powers off. Both take one lock around every state change.
Machines run on hosts listed in host.yaml: this controller (`local`) or another host reached
over SSH. Leases, the lock and the watcher stay here; `Host.run` is the one place that decides
whether a program runs here or on the machine's host.
Standard library plus ruamel.yaml for machines.yaml (declared above, so `uv run --script`
installs it; started any other way without it, the script re-runs itself that way).
Times are stored and computed in UTC and shown in Asia/Taipei.

Replaceable for tests (environment variables):
  VM_HOME     data root (default ~/vm); --root overrides it
  VM_DOCKER   docker command (default `docker`), split like a shell would
  VM_HCOM     hcom command (default `hcom`)
  VM_MEMINFO  meminfo file (default /proc/meminfo)
  VM_NOW      fixed current time, ISO 8601 with offset
  VM_PS       process lister (default `ps`), called as `ps -ww -eo pid=,lstart=,args=` with
              LC_ALL=C and TZ=UTC
  VM_SS       socket lister (default `ss`), called as `ss -ltnpH`
  VM_PROC     process folder to read `<pid>/status` and `<pid>/environ` from (default /proc)
  VM_ADB      adb command (default `adb`); always called as `adb -P <lease's server port> ...`
              with the lease's isolation environment, never against the default 5037 server
  VM_KILL     kill command (default `kill`), called as `kill -TERM|-KILL <pid>`
  VM_EMULATOR emulator command (default <SDK>/emulator/emulator of the AVD's SDK)
  VM_TASKSET  taskset command (default `taskset`), called as `taskset -c <cores> <emulator ...>`
              to pin an emulator to the cores its lease records
  VM_CONSOLE  emulator console client, called as `<cmd> <console port> <AVD name>`: in one
              session it asks the console's AVD name, sends `kill` only when that is <AVD
              name>, and prints the name it heard (default: vm talks to 127.0.0.1:<port>
              itself with ~/.emulator_console_auth_token)
  VM_ANDROID_AVD_DIRS  AVD folders to search, separated by `:` (default: see avd_dirs)
  VM_ANDROID_SDKS      Android SDK roots to search, separated by `:` (default: see sdk_roots)
  VM_ANDROID_STOP_WAIT seconds to wait for a graceful emulator stop (default 120)
  VM_ANDROID_SETTLE    seconds a new emulator must keep running to count as started (default 5)
  VM_TRASH    trash command (default `trash-put`), used once to move the old machines.json
  VM_KEEP_LIST docker-clean keep list (default ~/.config/docker-clean/containers.yaml)
  VM_ANDROID_REGISTER_WAIT seconds to wait for a new emulator to show up on its adb server
                       (default 60)
  VM_DISK_FREE_GB free disk in G that `vm add` sees (default: measured on the data root's
              file system); with a data root in a temporary folder it must be set
  VM_SSH      ssh command (default `ssh`), for every program vm runs on another host (see Host)
              and `ssh -G <alias>` to resolve an alias for the host index
  VM_CPU_COUNT number of cores of this host (default os.cpu_count()), for its default limits
  VM_ANDROID_START_WAIT seconds to wait for a new emulator process to appear (default 30)
  VM_TUNNEL_STOP_WAIT seconds to wait for a vm tunnel's ssh to end after each signal (default 3)

Emulators on another host run the same programs there (ps, ss, kill, taskset, the SDK's adb,
emulator and avdmanager, sh/bash for small scripts) through Host.run; the VM_* stand-ins
above only replace programs on this controller (the tests simulate the other host behind a
fake VM_SSH).

Safety: with a data root in a temporary folder (tests, trials), a program whose variable
above is unset is never run (and VM_PROC unset reads nothing); the call fails instead, so a
test can never reach the host's real containers, emulators, adb servers, agents or keep list.
VM_REAL_HOST=1 lifts that on purpose.
"""
import argparse
import datetime as dt
import fcntl
import glob
import json
import math
import os
import re
import secrets
import shlex
import shutil
import signal
import socket
import stat
import subprocess
import sys
import tempfile
import threading
import time
from io import StringIO
from pathlib import Path

try:
    from ruamel.yaml import YAML, YAMLError
    from ruamel.yaml.comments import CommentedMap, CommentedSeq
    from ruamel.yaml.scalarstring import DoubleQuotedScalarString
except ImportError:  # started as `python vm.py`: let uv install the declared dependency
    if __name__ == '__main__' and not os.environ.get('VM_UV_REEXEC'):
        os.environ['VM_UV_REEXEC'] = '1'
        try:
            os.execvp('uv', ['uv', 'run', '--quiet', '--script', os.path.abspath(__file__),
                             *sys.argv[1:]])
        except OSError:
            pass
    sys.exit('vm：缺少 ruamel.yaml，且無法用 uv 自動安裝。請用 '
             '`uv run --script <vm 技能>/scripts/vm.py` 執行。')

try:
    from zoneinfo import ZoneInfo
    TAIPEI = ZoneInfo('Asia/Taipei')
except Exception:  # no tz database on this host: Taipei has no daylight saving
    TAIPEI = dt.timezone(dt.timedelta(hours=8), 'Asia/Taipei')

UTC = dt.timezone.utc
HUMAN = '使用者'
DEFAULT_HOURS = 3.0
MAX_HOURS = 8.0
RESERVE_GB = 8.0
STOP_GRACE_SECONDS = 120
GIB = 1024 ** 3
WARN_BEFORE = dt.timedelta(minutes=10)
ABSENT_LIMIT = dt.timedelta(minutes=30)
BOOT_WINDOW = dt.timedelta(minutes=10)
STOP_FAILED_NOTIFY_EVERY = dt.timedelta(minutes=10)
LOCK_WAIT_SECONDS = 600
WATCH_INTERVAL_SECONDS = 30
PRESENT_SECONDS = 30  # how old the watcher's list of agents may be when its round starts

MACHINES_FILE = 'machines.yaml'
OLD_MACHINES_FILE = 'machines.json'
INDEX_FILE = 'machines.index.json'
CREATE_SCRIPT = 'create.sh'
GENERATED_MARK = '產生的檔案'  # first comment of every create.sh vm writes
KEEP_LIST = Path.home() / '.config/docker-clean/containers.yaml'
LEASES_FILE = 'leases.json'
STATE_FILE = 'watch-state.json'
LOG_FILE = 'vm.log'
LOCK_FILE = '.lock'
CLAIMS_LOCK_FILE = '.claims.lock'
HCOM_CLAIM_SECONDS = 2  # what one report of the leases to hcom may take

# Hosts (host.yaml): `local` is this controller; every other host is reached over SSH.
HOSTS_FILE = 'host.yaml'
HOSTS_INDEX_FILE = 'hosts.index.json'
LOCAL = 'local'
DEFAULT_VM_ROOT = '~/vm'  # data folder on another host unless host.yaml says otherwise
HOST_FIELDS = ('ssh', 'vm_root', 'limits', 'kinds', 'android_sdk', 'java_home')
SSH_ALIAS_RE = re.compile(r'^[A-Za-z0-9_][A-Za-z0-9_.@-]{0,63}$')
SSH_CONTROL_DIR = '.ssh-ctl'  # shared SSH connections, one socket per host
SSH_CONNECT_TIMEOUT_SECONDS = 10
SSH_PERSIST_SECONDS = 120
SSH_UNREACHABLE = 255  # ssh's own exit code when it could not reach or log in to the host
LOCAL_RESERVED_CORES = 2  # cores the default limits of a host leave to the host itself
HOST_LIMITS = ('memory_gb', 'cores', 'disk_gb')  # host.yaml limits, in the order shown

NAME_RE = re.compile(r'^[a-z0-9][a-z0-9-]{0,31}$')
CONTAINER_RE = re.compile(r'^[A-Za-z0-9][A-Za-z0-9_.-]*$')

# Android emulators: one lease per AVD, keyed `android:<AVD name>`.
ANDROID = 'android'
ANDROID_PREFIX = ANDROID + ':'
AVD_RE = re.compile(r'^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$')
# Emulator console ports, above the default adb server's scan range (5555-5585) and clear of
# headscale's 5567; the emulator's adb port is console + 1, its serial emulator-<console>.
ANDROID_PORTS = range(5600, 5700, 2)
ADB_SERVER_PORTS = range(5700, 5800)  # one adb server per Android lease, never 5037
ADB_ISOLATION = {'ADB_USB': '0', 'ADB_MDNS': '0', 'ADB_EMU': '0'}
ADB_MARK = 'VM_ADB_LEASE'  # names the lease whose adb server a process belongs to
ADB_DROPPED_VARS = ('ADB_SERVER_SOCKET', 'ADB_LOCAL_TRANSPORT_MAX_PORT', 'ANDROID_SERIAL')
ADB_SERVER_WAIT_SECONDS = 10
ADB_DEVICES_TIMEOUT_SECONDS = 10
DEVICE_REREAD_SECONDS = (0.05, 0.1, 0.2, 0.4)  # an extra device must outlast these rereads
ANDROID_REGISTER_WAIT_SECONDS = 60
ADB_NOTIFY_EVERY = dt.timedelta(minutes=10)
CONSOLE_TIMEOUT_SECONDS = 5
# vm adb retries these after the emulator's link to its adb server dropped (D6): pull is
# read-only and checked by size afterwards; push and install only when nothing was sent.
# (install-multiple / install-multi-package are not retried: a later step can fail with
# 'not found' after the install session was created.)
ADB_RETRY_COMMANDS = ('pull', 'push', 'install')
ADB_RETRIES = 2
ADB_REREGISTER_WAIT_SECONDS = 5
ADB_DROP_SETTLE_SECONDS = 1  # how long a still-listed old transport may take to go
# How Android.stop ended an emulator, written as `route` on its vm.log entry.
STOP_ROUTES = ('console-kill', 'sigterm', 'sigkill', 'not-running')
ANDROID_OVERHEAD_GB = 2.0  # emulator process memory on top of the AVD's hw.ramSize
ANDROID_DEFAULT_GB = 4.0  # need when the AVD's hw.ramSize cannot be read
ANDROID_START_WAIT_SECONDS = 30
ANDROID_SETTLE_SECONDS = 5  # an emulator must still run this long after it appears
ANDROID_TERM_WAIT_SECONDS = 15
ANDROID_UNLEASED_GRACE = dt.timedelta(minutes=10)
GRACE_MINUTES = int(ANDROID_UNLEASED_GRACE.total_seconds() // 60)
ANDROID_BOOT_ARGS = ['-no-window', '-no-audio', '-no-boot-anim', '-gpu', 'swiftshader_indirect']
ANDROID_FIELDS = ('kind', 'avd', 'avd_home', 'sdk', 'memory_gb', 'port', 'serial',
                  'emulator_args', 'lease_id', 'adb_port', 'adb_pid', 'adb_started_at',
                  'host', 'cores')
ANDROID_RESERVED_ARGS = {'-avd', '-port', '-ports', '-no-window'}
ANDROID_DEFAULT_CORES = 2  # cores an emulator gets when neither -cores nor hw.cpu.ncore says
# AVDs registered with `vm add android --host` (the `avds` section of machines.yaml)
AVD_FIELDS = ('host', 'memory_gb', 'cores', 'disk_gb', 'image', 'device')
DEFAULT_ANDROID_IMAGE = 'system-images;android-35;google_apis_playstore;x86_64'
DEFAULT_ANDROID_DEVICE = 'pixel_6'
IMAGE_RE = re.compile(r'^system-images;[A-Za-z0-9._-]+;[A-Za-z0-9._-]+;[A-Za-z0-9._-]+$')
DEVICE_RE = re.compile(r'^[A-Za-z0-9._ -]{1,64}$')
REMOTE_AVD_FOLDER = 'avd'  # AVDs vm creates on another host: <vm_root>/avd
REMOTE_ADB_TMP = 'android/tmp'  # vm adb files on another host: <vm_root>/android/tmp/<lease id>/
# vm adb commands that read files on this controller other than install, push and pull: an
# emulator on another host could not see those files, so they are refused there
REMOTE_REFUSED_FILE_COMMANDS = ('install-multiple', 'install-multi-package', 'sideload',
                                'restore', 'backup')

# vm tunnel: one `ssh -f -N -L ...` process per lease forwards a machine's ports on another host
# to this controller, bound to 127.0.0.1 on both ends. A local port is the machine's own port
# number when free here, else the first free one of TUNNEL_PORTS.
TUNNEL_PORTS = range(17000, 17200)
TUNNEL_DIR = 'tunnels'  # ssh's messages, one file per machine
TUNNEL_START_SECONDS = 40
TUNNEL_LISTEN_WAIT_SECONDS = 5
TUNNEL_STOP_WAIT_SECONDS = 3
TUNNEL_ALIVE_SECONDS = 15  # ServerAliveInterval: a lost link ends the tunnel within ~45 s

STATUS_OFF = '關機'
STATUS_BOOTING = '開機中'
STATUS_RUNNING = '執行中'
STATUS_STOP_FAILED = '關機失敗'
STATUS_HOST_DOWN = '主機連不上'


class Refused(Exception):
    """An action that is not allowed; the message says why and what to do next."""


class HostError(Refused):
    """A program vm ran on another host failed, so nothing is known about that host's state."""

    @property
    def why(self):
        return str(self)


class HostDown(HostError):
    """SSH could not reach a host. Nothing was changed there; leases on it stay as they are."""

    def __init__(self, host, why):
        self.host, self.reason = host, why
        super().__init__(f'主機 {host} 連不上（{why}），這次沒有動作，借用紀錄不變。連回後再試；'
                         f'vm host check {host} 可確認連線。')

    @property
    def why(self):
        return self.reason


# ---------------------------------------------------------------- time

def now():
    fixed = os.environ.get('VM_NOW')
    if fixed:
        moment = dt.datetime.fromisoformat(fixed)
        if moment.tzinfo is None:
            raise ValueError('VM_NOW needs a UTC offset, e.g. 2026-11-17T00:00:00+00:00')
        return moment.astimezone(UTC)
    return dt.datetime.now(UTC)


def iso(moment):
    return moment.astimezone(UTC).strftime('%Y-%m-%dT%H:%M:%SZ')


def parse(text):
    return dt.datetime.fromisoformat(text.replace('Z', '+00:00')).astimezone(UTC)


def taipei(moment):
    return moment.astimezone(TAIPEI).strftime('%Y-%m-%d %H:%M') + '（台北）'


def remaining(moment, current):
    seconds = int((moment - current).total_seconds())
    if seconds <= 0:
        return '已到期'
    hours, rest = divmod(seconds // 60, 60)
    return f'剩 {hours} 小時 {rest} 分' if hours else f'剩 {rest} 分'


# ---------------------------------------------------------------- files

def data_root(arg=None):
    return Path(arg or os.environ.get('VM_HOME') or Path.home() / 'vm').expanduser()


def read_json(path, default):
    try:
        return json.loads(path.read_text())
    except FileNotFoundError:
        return default


def write_json(path, data):
    tmp = path.with_name(path.name + f'.tmp{os.getpid()}')
    tmp.write_text(json.dumps(data, ensure_ascii=False, indent=2) + '\n')
    os.replace(tmp, path)


def write_text(path, text, mode=None):
    tmp = path.with_name(path.name + f'.tmp{os.getpid()}')
    tmp.write_text(text)
    if mode is not None:
        os.chmod(tmp, mode)
    os.replace(tmp, path)


# ---------------------------------------------------------------- machine list (machines.yaml)
#
# machines.yaml is the one place a machine's settings live: what vm needs to lend it and the
# `create` section its create.sh is generated from. People may edit it by hand, so vm writes
# it round-trip (comments and order kept). Whatever reads more sections later (rules, hosts)
# extends load_config / check_config here.

MACHINES_HEADER = '''\
# vm 機器清單：每台機器的資源、連接埠，以及重建容器用的設定（create）。
# 使用者可直接修改；Agent 用 vm 指令（vm add）。改完執行任一 vm 指令（例如 vm status），
# 各機的 create.sh 與 machines.index.json 會依這份重新產生。
# 機密（密碼等）不要寫在這裡：放在 ssh/ 底下的檔案，用 create.env_files 引用。
'''
SECRET_RE = re.compile(r'PASS|SECRET|TOKEN|PRIVATE|CREDENTIAL|API_?KEY|(^|_)PWD?($|_)', re.I)
CREATE_FIELDS = ('image', 'command', 'env_files', 'env', 'devices', 'cap_add', 'volumes',
                 'publish', 'cpus', 'cpuset', 'restart', 'stop_timeout', 'log_opts')
MACHINE_FIELDS = ('container', 'memory_gb', 'ports', 'ssh_host', 'folder', 'kind', 'disk_gb',
                  'host', 'create')

# Resource rules per machine kind (the `rules` section of machines.yaml). `vm add` refuses a
# machine below a minimum or above a maximum (above only with --human); the user edits the
# numbers by hand. DEFAULT_RULES is what vm appends once when the section is missing.
RULE_FIELDS = ('cores', 'memory_gb', 'disk_gb')
RULE_NAMES = {'cores': '核心', 'memory_gb': '記憶體', 'disk_gb': '硬碟'}
RULE_UNITS = {'cores': ' 核心', 'memory_gb': 'G', 'disk_gb': 'G'}
DEFAULT_RULES = {
    'windows': {'min': {'memory_gb': 10, 'disk_gb': 60},
                'max': {'cores': 8, 'memory_gb': 32, 'disk_gb': 150}},
    'macos': {'min': {'memory_gb': 8, 'disk_gb': 50},
              'max': {'cores': 8, 'memory_gb': 32, 'disk_gb': 150}},
    'android': {'min': {'memory_gb': 4, 'disk_gb': 15},
                'max': {'cores': 4, 'memory_gb': 12, 'disk_gb': 50}},
}


def rules_text(rules):
    """The rules section as YAML text, one flow map per bound, under a comment for people."""
    lines = ['', '# 每種機器的最低與最高資源（vm add 檢查）。低於 min 一律拒絕；超過 max 只有使用者本人',
             '# 以 --human 登記時可以（要有正當理由）。可直接改數字，下一個 vm 指令就生效。',
             '# 欄位：cores 核心數、memory_gb 記憶體（G）、disk_gb 硬碟上限（G）。', 'rules:']
    for kind, rule in rules.items():
        lines.append(f'  {kind}:')
        for bound in ('min', 'max'):
            pairs = ', '.join(f'{k}: {v:g}' for k, v in rule[bound].items())
            lines.append(f'    {bound}: {{{pairs}}}')
    return '\n'.join(lines) + '\n'


RULES_TEXT = rules_text(DEFAULT_RULES)
DISK_MARGIN_GB = 50.0  # free disk vm add wants left over after the new machine's disk cap


class ConfigError(ValueError):
    """machines.yaml (or a create section) that vm cannot use; the text says what to fix."""


def safe_yaml():
    return YAML(typ='safe', pure=True)


def round_trip_yaml():
    yaml = YAML()
    yaml.indent(mapping=2, sequence=4, offset=2)
    yaml.width = 4096
    return yaml


def yaml_text(data):
    out = StringIO()
    round_trip_yaml().dump(data, out)
    return out.getvalue()


def is_number(value):
    return isinstance(value, (int, float)) and not isinstance(value, bool)


def machine_folder(name, machine):
    """The machine's folder, relative to the data root."""
    return machine.get('folder', name)


def check_machine(name, machine):
    """Raises ConfigError when a machine entry cannot be used."""
    where = f'machines.{name}'
    if not isinstance(machine, dict):
        raise ConfigError(f'{where} 要是對應表（container、memory_gb、ports…）。')
    if not NAME_RE.match(str(name)) or name == ANDROID:
        raise ConfigError(f'機器名 {name!r} 只能用小寫英數字與連字號，32 字以內，也不能叫 android。')
    unknown = sorted(set(machine) - set(MACHINE_FIELDS))
    if unknown:
        raise ConfigError(f'{where} 有不認得的欄位 {"、".join(map(str, unknown))}'
                          f'（可用：{"、".join(MACHINE_FIELDS)}）。')
    if not isinstance(machine.get('container'), str) or not CONTAINER_RE.match(machine['container']):
        raise ConfigError(f'{where}.container 要是合 Docker 規則的容器名稱。')
    if not is_number(machine.get('memory_gb')) or not machine['memory_gb'] > 0:
        raise ConfigError(f'{where}.memory_gb 要是大於 0 的數字（單位 G）。')
    ports = machine.get('ports', {})
    if not isinstance(ports, dict) or not all(
            isinstance(k, str) and isinstance(v, int) and not isinstance(v, bool)
            for k, v in ports.items()):
        raise ConfigError(f'{where}.ports 要寫成 名稱: 埠號，例如 ssh: 2222。')
    for field in ('ssh_host', 'folder'):
        if field in machine and not isinstance(machine[field], str):
            raise ConfigError(f'{where}.{field} 要是文字。')
    folder = machine_folder(name, machine)
    if not folder or folder.startswith('/') or '..' in Path(folder).parts:
        raise ConfigError(f'{where}.folder 要是資料根目錄底下的相對路徑，通常等於機器名。')
    if 'kind' in machine and (not isinstance(machine['kind'], str)
                              or not NAME_RE.match(machine['kind'])):
        raise ConfigError(f'{where}.kind 要是 rules 裡的機器種類名稱，例如 windows。')
    if 'disk_gb' in machine and (not is_number(machine['disk_gb']) or not machine['disk_gb'] > 0):
        raise ConfigError(f'{where}.disk_gb 要是大於 0 的數字（硬碟上限，單位 G）。')
    if 'host' in machine and (not isinstance(machine['host'], str)
                              or not NAME_RE.match(machine['host'])):
        raise ConfigError(f'{where}.host 要是 {HOSTS_FILE} 裡的主機名稱（沒寫就是這台 {LOCAL}）。')


def machine_host(machine):
    """The host a machine runs on: its `host` field, else this controller."""
    return machine.get('host') or LOCAL


def check_rules(rules):
    """The rules section, validated; raises ConfigError when unusable."""
    if rules is None:
        return {}
    if not isinstance(rules, dict):
        raise ConfigError('rules 要是對應表：底下一種機器一項（windows、macos、android…）。')
    for kind, rule in rules.items():
        where = f'rules.{kind}'
        if not isinstance(kind, str) or not NAME_RE.match(kind):
            raise ConfigError(f'rules 的機器種類 {kind!r} 只能用小寫英數字與連字號。')
        if rule is None:
            continue
        if not isinstance(rule, dict) or set(rule) - {'min', 'max'}:
            raise ConfigError(f'{where} 只能有 min 與 max，例如 min: {{memory_gb: 10}}。')
        for bound in ('min', 'max'):
            limits = rule.get(bound) or {}
            if not isinstance(limits, dict):
                raise ConfigError(f'{where}.{bound} 要是對應表，例如 {{memory_gb: 10}}。')
            for field, value in limits.items():
                if field not in RULE_FIELDS:
                    raise ConfigError(f'{where}.{bound} 有不認得的欄位 {field}'
                                      f'（可用：{"、".join(RULE_FIELDS)}）。')
                if not is_number(value) or not value > 0:
                    raise ConfigError(f'{where}.{bound}.{field} 要是大於 0 的數字。')
        low, high = rule.get('min') or {}, rule.get('max') or {}
        for field in set(low) & set(high):
            if low[field] > high[field]:
                raise ConfigError(f'{where} 的 {field} 最低 {low[field]:g} 大於最高 {high[field]:g}。')
    return rules


def check_avds(avds):
    """The avds section (emulators vm created on another host), validated; raises ConfigError
    when unusable."""
    if avds is None:
        return {}
    if not isinstance(avds, dict):
        raise ConfigError('avds 要是對應表：底下一台一個模擬器名稱（vm add android 寫入）。')
    for name, avd in avds.items():
        where = f'avds.{name}'
        if not isinstance(name, str) or not AVD_RE.match(name):
            raise ConfigError(f'模擬器名稱 {name!r} 只能用英數字、點、底線、連字號。')
        if not isinstance(avd, dict):
            raise ConfigError(f'{where} 要是對應表（host、memory_gb、cores、disk_gb）。')
        unknown = sorted(map(str, set(avd) - set(AVD_FIELDS)))
        if unknown:
            raise ConfigError(f'{where} 有不認得的欄位 {"、".join(unknown)}（可用：{"、".join(AVD_FIELDS)}）。')
        host = avd.get('host')
        if not isinstance(host, str) or not NAME_RE.match(host) or host == LOCAL:
            raise ConfigError(f'{where}.host 要是 {HOSTS_FILE} 裡另一台主機的名稱'
                              f'（這台的模擬器不登記，照舊用 avdmanager 建立）。')
        for field in ('memory_gb', 'disk_gb'):
            if not is_number(avd.get(field)) or not avd[field] > 0:
                raise ConfigError(f'{where}.{field} 要是大於 0 的數字（單位 G）。')
        cores = avd.get('cores')
        if not isinstance(cores, int) or isinstance(cores, bool) or not cores > 0:
            raise ConfigError(f'{where}.cores 要是大於 0 的整數。')
        if 'image' in avd and (not isinstance(avd['image'], str) or not IMAGE_RE.match(avd['image'])):
            raise ConfigError(f'{where}.image 要寫成 system-images;android-35;google_apis_playstore;x86_64 這種格式。')
        if 'device' in avd and (not isinstance(avd['device'], str)
                                or not DEVICE_RE.match(avd['device'])):
            raise ConfigError(f'{where}.device 要是 avdmanager 的裝置名稱，例如 pixel_6。')
    return avds


def check_config(data):
    """The machines of a loaded machines.yaml document; raises ConfigError when unusable."""
    if data is None:
        return {}
    if not isinstance(data, dict) or not isinstance(data.get('machines', {}) or {}, dict):
        raise ConfigError('最上層要是 machines: 底下一台一個機器名。')
    unknown = sorted(map(str, set(data) - {'machines', 'rules', 'avds', 'generated_by'}))
    if unknown:
        raise ConfigError(f'最上層有不認得的段落 {"、".join(unknown)}（可用：machines、rules、avds）。')
    check_rules(data.get('rules'))
    check_avds(data.get('avds'))
    machines = data.get('machines') or {}
    containers = {}
    for name, machine in machines.items():
        check_machine(name, machine)
        other = containers.setdefault(machine['container'], name)
        if other != name:
            raise ConfigError(f'{other} 與 {name} 登記了同一個容器 {machine["container"]}。')
    return machines


def load_config(path):
    """The plain document of machines.yaml; raises ConfigError on bad YAML or content."""
    try:
        data = safe_yaml().load(path.read_text())
    except YAMLError as exc:
        raise ConfigError(f'{path} 不是正確的 YAML：{exc}') from None
    check_config(data)
    return data


def rules_of(data):
    """The rules of a loaded machines.yaml document: DEFAULT_RULES while the section is
    missing (vm appends it on the next run), else the section as written."""
    if not isinstance(data, dict) or 'rules' not in data:
        return DEFAULT_RULES
    return data['rules'] or {}


def index_of(machines, avds=None):
    """What host-guard reads: every machine without its create section, and the AVDs vm
    created on other hosts (only when there are any)."""
    index = {'generated_by': f'vm 由 {MACHINES_FILE} 產生，不要手改',
             'machines': {name: {k: v for k, v in m.items() if k != 'create'}
                          for name, m in machines.items()}}
    if avds:
        index['avds'] = {name: dict(avd) for name, avd in avds.items()}
    return index


# ---------------------------------------------------------------- host list (host.yaml)
#
# host.yaml lists the hosts machines may run on and how much of each may go to VMs. `local`
# (this controller) needs no entry: without one its limits come from the host itself. vm host
# add writes it round-trip; people may edit it by hand. hosts.index.json is the copy host-guard
# reads, with each SSH alias resolved to the address it reaches.

HOSTS_HEADER = '''\
# vm 宿主機清單：每台能跑 VM 的主機，以及分給 VM 的上限（記憶體、核心、硬碟）。
# 新增用 vm host add；可直接手改，改完執行 vm host check <主機> 確認。
# local 是這台中控主機（不經 SSH）；沒寫 local 時上限取實際值扣掉留給主機的部分。
'''


def check_host(name, host):
    """Raises ConfigError when a host entry cannot be used."""
    where = f'hosts.{name}'
    if not isinstance(name, str) or not NAME_RE.match(name):
        raise ConfigError(f'主機名 {name!r} 只能用小寫英數字與連字號，32 字以內。')
    if host is None:
        host = {}
    if not isinstance(host, dict):
        raise ConfigError(f'{where} 要是對應表（ssh、vm_root、limits…）。')
    unknown = sorted(map(str, set(host) - set(HOST_FIELDS)))
    if unknown:
        raise ConfigError(f'{where} 有不認得的欄位 {"、".join(unknown)}（可用：{"、".join(HOST_FIELDS)}）。')
    ssh = host.get('ssh')
    if name == LOCAL:
        if ssh is not None:
            raise ConfigError(f'{where} 是這台中控主機，不能寫 ssh。')
    elif not isinstance(ssh, str) or not SSH_ALIAS_RE.match(ssh):
        raise ConfigError(f'{where}.ssh 要是 ~/.ssh/config 裡的 SSH 名稱，例如 ssh: {name}。')
    for field in ('vm_root', 'android_sdk', 'java_home'):
        value = host.get(field)
        if value is not None and (not isinstance(value, str)
                                  or not (value.startswith('/') or value.startswith('~'))):
            raise ConfigError(f'{where}.{field} 要是那台主機上的完整路徑（/ 或 ~ 開頭）。')
    limits = host.get('limits') or {}
    if not isinstance(limits, dict):
        raise ConfigError(f'{where}.limits 要是對應表，例如 {{memory_gb: 23, cores: 16, disk_gb: 200}}。')
    for field, value in limits.items():
        if field not in RULE_FIELDS:
            raise ConfigError(f'{where}.limits 有不認得的欄位 {field}（可用：{"、".join(RULE_FIELDS)}）。')
        if not is_number(value) or not value > 0:
            raise ConfigError(f'{where}.limits.{field} 要是大於 0 的數字。')
    if name != LOCAL and set(limits) != set(RULE_FIELDS):
        raise ConfigError(f'{where}.limits 要寫齊 memory_gb、cores、disk_gb（vm host add 會寫好）。')
    kinds = host.get('kinds')
    if kinds is not None and (not isinstance(kinds, list) or not all(
            isinstance(k, str) and NAME_RE.match(k) for k in kinds)):
        raise ConfigError(f'{where}.kinds 要是機器種類清單，例如 [android, windows]。')
    return host


def check_hosts(data):
    """The hosts of a loaded host.yaml document; raises ConfigError when unusable."""
    if data is None:
        return {}
    if not isinstance(data, dict) or not isinstance(data.get('hosts', {}) or {}, dict):
        raise ConfigError(f'{HOSTS_FILE} 最上層要是 hosts: 底下一台一個主機名。')
    unknown = sorted(map(str, set(data) - {'hosts', 'generated_by'}))
    if unknown:
        raise ConfigError(f'{HOSTS_FILE} 最上層有不認得的段落 {"、".join(unknown)}（只能有 hosts）。')
    hosts = data.get('hosts') or {}
    for name, host in hosts.items():
        check_host(name, host)
    return {name: host or {} for name, host in hosts.items()}


def load_hosts(path):
    """The hosts of host.yaml ({} when there is none); raises ConfigError when unusable."""
    try:
        text = path.read_text()
    except FileNotFoundError:
        return {}
    try:
        data = safe_yaml().load(text)
    except YAMLError as exc:
        raise ConfigError(f'{path} 不是正確的 YAML：{exc}') from None
    return check_hosts(data)


def hosts_index_of(hosts, targets):
    """What host-guard reads: every host as written, plus `ssh_target` (the hostname, port and
    user the SSH alias reaches) when it could be resolved."""
    entries = {}
    for name, host in hosts.items():
        entry = dict(host)
        if targets.get(name):
            entry['ssh_target'] = targets[name]
        entries[name] = entry
    return {'generated_by': f'vm 由 {HOSTS_FILE} 產生，不要手改', 'hosts': entries}


def limits_text(limits):
    """Host limits for people, e.g. 記憶體 23G、核心 16、硬碟 200G."""
    units = {'memory_gb': 'G', 'cores': '', 'disk_gb': 'G'}
    return '、'.join(f'{RULE_NAMES[f]} {limits[f]:g}{units[f]}' for f in HOST_LIMITS
                     if f in limits)


def host_node(host):
    """One host for host.yaml: limits and kinds on one line."""
    node = CommentedMap()
    for key, value in host.items():
        node[key] = flow(value) if key in ('limits', 'kinds') else value
    return node


# ------------------------------------------------ create section <-> docker create command

def memory_text(gb):
    return f'{gb:g}g'


def memory_bytes(text):
    match = re.fullmatch(r'(\d+(?:\.\d+)?)([bkmg]?)', text.strip().lower())
    if not match:
        return None
    scale = {'': 1, 'b': 1, 'k': 1024, 'm': 1024 ** 2, 'g': GIB}[match[2]]
    return round(float(match[1]) * scale)


def inside(path, folder):
    return path == folder or path.startswith(folder.rstrip('/') + '/')


def relative_path(value, root, folder, what):
    """A path from a docker create command as a path relative to the data root; it must lie in
    `folder` (relative to the root)."""
    home = str(Path.home())
    for prefix, real in (('${ROOT}', root), ('$ROOT', root), ('${HOME}', home),
                         ('$HOME', home), ('~', home)):
        if value == prefix or value.startswith(prefix + '/'):
            value = real + value[len(prefix):]
            break
    if '$' in value or '`' in value:
        raise ConfigError(f'{what} {value} 用了變數或指令替換；只能用 $HOME 或完整路徑。'
                          f'密碼請放在 ssh/ 底下的檔案，用 --env-file 引用。')
    if not value.startswith('/'):
        raise ConfigError(f'{what} {value} 要寫完整路徑（{root}/…）。')
    real = os.path.normpath(value)
    base = os.path.normpath(os.path.join(root, folder))
    if not inside(real, base):
        raise ConfigError(f'{what} {value} 不在 {base} 底下；只能用資料根目錄裡這台的路徑。')
    return os.path.relpath(real, root)


VALUE_OPTIONS = {'--name': 'name', '--env-file': 'env_file', '-e': 'env', '--env': 'env',
                 '--device': 'device', '--cap-add': 'cap_add', '-v': 'volume',
                 '--volume': 'volume', '-p': 'publish', '--publish': 'publish',
                 '-m': 'memory', '--memory': 'memory', '--memory-swap': 'memory_swap',
                 '--cpus': 'cpus', '--cpuset-cpus': 'cpuset', '--restart': 'restart',
                 '--stop-timeout': 'stop_timeout', '--log-opt': 'log_opt'}


def create_args_of(text):
    """The arguments after `docker create` in a create.sh or a create file."""
    try:
        words = shlex.split(text.replace('\\\n', ''), comments=True)  # as bash joins lines
    except ValueError as exc:
        raise ConfigError(f'讀不懂這段指令（{exc}）。') from None
    starts = [i for i in range(len(words) - 1) if words[i:i + 2] == ['docker', 'create']]
    if len(starts) != 1:
        raise ConfigError('要剛好有一個 docker create 指令。')
    before, args = words[:starts[0]], words[starts[0] + 2:]
    allowed = {'set', '-e', '-u', '-o', '-eu', '-euo', '-eux', 'pipefail'}
    if any(w not in allowed and not re.fullmatch(r'ROOT=\S+', w) for w in before):
        raise ConfigError('docker create 前面只能有 set -euo pipefail。')
    if any(w in (';', '&&', '||', '|', '&') or w.startswith(('>', '<')) for w in args):
        raise ConfigError('docker create 後面不能再接其他指令或重新導向。')
    return args


def parse_create(text, root, name, machine):
    """The create section for machine `name` from a docker create command. Raises ConfigError
    for anything vm could not regenerate with the same effect."""
    root = os.path.normpath(str(root))
    folder = machine_folder(name, machine)
    args = create_args_of(text)
    found = {}
    rest = []
    i = 0
    while i < len(args):
        word = args[i]
        if rest or not word.startswith('-'):
            rest.append(word)
            i += 1
            continue
        option, eq, value = word.partition('=') if word.startswith('--') else (word, '', '')
        key = VALUE_OPTIONS.get(option)
        if key is None:
            raise ConfigError(f'vm 不認得 docker create 的參數 {option}；需要的話寫進 '
                              f'machines.yaml 前先請使用者確認。')
        if not eq:
            if i + 1 >= len(args):
                raise ConfigError(f'{option} 後面少了值。')
            value = args[i + 1]
            i += 1
        i += 1
        found.setdefault(key, []).append(value)
    if not rest:
        raise ConfigError('docker create 少了映像名稱。')
    single = {}
    for key in ('name', 'memory', 'memory_swap', 'cpus', 'cpuset', 'restart', 'stop_timeout'):
        values = found.get(key, [])
        if len(values) > 1:
            raise ConfigError(f'{key} 只能給一次。')
        single[key] = values[0] if values else None
    if single['name'] != machine['container']:
        raise ConfigError(f'--name 要是登記的容器名稱 {machine["container"]}'
                          f'（現在是 {single["name"]}）。')
    want = round(float(machine['memory_gb']) * GIB)
    if single['memory'] is None or memory_bytes(single['memory']) != want:
        raise ConfigError(f'--memory 要等於登記的 memory_gb（{memory_text(machine["memory_gb"])}），'
                          f'現在是 {single["memory"]}。')
    if single['memory_swap'] is not None and memory_bytes(single['memory_swap']) != want:
        raise ConfigError('--memory-swap 要等於 --memory（vm 產生的 create.sh 一律寫成相同，不用 swap）。')
    if single['memory_swap'] is None:
        raise ConfigError('少了 --memory-swap；寫成和 --memory 一樣，容器才不會用到 swap。')
    section = {'image': rest[0]}
    if rest[1:]:
        section['command'] = rest[1:]
    if found.get('env_file'):
        section['env_files'] = [relative_path(v, root, '.', '--env-file')
                                for v in found['env_file']]
    env = {}
    for item in found.get('env', []):
        key, eq, value = item.partition('=')
        if not eq or not key:
            raise ConfigError(f'-e {item} 要寫成 名稱=值。')
        if '$' in value or '`' in value:
            raise ConfigError(f'-e {key} 的值用了變數或指令替換；密碼等機密請放在 ssh/ 底下的檔案，'
                              f'用 --env-file 引用。')
        env[key] = value
    if env:
        section['env'] = env
    if found.get('device'):
        section['devices'] = list(found['device'])
    if found.get('cap_add'):
        section['cap_add'] = list(found['cap_add'])
    volumes = {}
    for item in found.get('volume', []):
        host, sep, inner = item.partition(':')
        if not sep or not inner.startswith('/'):
            raise ConfigError(f'-v {item} 要寫成 主機路徑:容器路徑。')
        volumes[relative_path(host, root, folder, '掛載')] = inner
    if volumes:
        section['volumes'] = volumes
    by_port = {port: label for label, port in machine.get('ports', {}).items()}
    publish = {}
    for item in found.get('publish', []):
        match = re.fullmatch(r'127\.0\.0\.1:(\d+):(\d+(?:/(?:tcp|udp|sctp))?)', item)
        if not match:
            raise ConfigError(f'-p {item} 要寫成 127.0.0.1:<登記的埠>:<容器埠>，只綁本機。')
        label = by_port.get(int(match[1]))
        if label is None:
            raise ConfigError(f'-p {item} 的主機埠 {match[1]} 不在這台登記的 ports 裡。')
        inner = int(match[2]) if match[2].isdigit() else match[2]
        publish.setdefault(label, []).append(inner)
    if publish:
        section['publish'] = {k: v[0] if len(v) == 1 else v for k, v in publish.items()}
    if single['cpus'] is not None:
        try:
            cpus = float(single['cpus'])
        except ValueError:
            raise ConfigError(f'--cpus {single["cpus"]} 要是數字。') from None
        section['cpus'] = int(cpus) if cpus.is_integer() else cpus
    if single['cpuset'] is not None:
        section['cpuset'] = single['cpuset']
    if single['restart'] is not None:
        section['restart'] = single['restart']
    if single['stop_timeout'] is not None:
        if not single['stop_timeout'].isdigit():
            raise ConfigError(f'--stop-timeout {single["stop_timeout"]} 要是秒數。')
        section['stop_timeout'] = int(single['stop_timeout'])
    log_opts = {}
    for item in found.get('log_opt', []):
        key, eq, value = item.partition('=')
        if not eq:
            raise ConfigError(f'--log-opt {item} 要寫成 名稱=值。')
        log_opts[key] = value
    if log_opts:
        section['log_opts'] = log_opts
    check_create(name, machine, section)
    return section


def text_list(value, where):
    if not isinstance(value, list) or not all(isinstance(v, str) and v for v in value):
        raise ConfigError(f'{where} 要是文字清單。')
    return value


def check_create(name, machine, create):
    """Raises ConfigError when a create section cannot produce a create.sh."""
    where = f'machines.{name}.create'
    if not isinstance(create, dict):
        raise ConfigError(f'{where} 要是對應表。')
    unknown = sorted(set(create) - set(CREATE_FIELDS))
    if unknown:
        raise ConfigError(f'{where} 有不認得的欄位 {"、".join(map(str, unknown))}'
                          f'（可用：{"、".join(CREATE_FIELDS)}）。')
    if not isinstance(create.get('image'), str) or not create['image']:
        raise ConfigError(f'{where}.image 要寫映像名稱。')
    for field in ('command', 'env_files', 'devices', 'cap_add'):
        if field in create:
            text_list(create[field], f'{where}.{field}')
    for path in create.get('env_files', []):
        if path.startswith('/') or '..' in Path(path).parts:
            raise ConfigError(f'{where}.env_files 的 {path} 要是資料根目錄底下的相對路徑，例如 ssh/windows.env。')
    for field in ('env', 'volumes', 'log_opts', 'publish'):
        if field in create and not isinstance(create[field], dict):
            raise ConfigError(f'{where}.{field} 要是對應表。')
    for key, value in create.get('env', {}).items():
        if not isinstance(key, str) or not re.fullmatch(r'[A-Za-z_][A-Za-z0-9_]*', key):
            raise ConfigError(f'{where}.env 的名稱 {key!r} 不合規則。')
        if SECRET_RE.search(key):
            raise ConfigError(f'{where}.env 不能放 {key}：密碼等機密寫進 ssh/ 底下的檔案，'
                              f'用 env_files 引用。')
        if not isinstance(value, (str, int)) or isinstance(value, bool):
            raise ConfigError(f'{where}.env.{key} 要是文字或整數；其他值請加引號。')
    folder = machine_folder(name, machine)
    for host, inner in create.get('volumes', {}).items():
        if not isinstance(host, str) or not isinstance(inner, str) or not inner.startswith('/'):
            raise ConfigError(f'{where}.volumes 要寫成 主機相對路徑: 容器路徑。')
        if host.startswith('/') or '..' in Path(host).parts or not inside(
                os.path.normpath(host), os.path.normpath(folder)):
            raise ConfigError(f'{where}.volumes 的 {host} 要在這台的資料夾 {folder}/ 底下（相對路徑）。')
    ports = machine.get('ports', {})
    for label, inner in create.get('publish', {}).items():
        if label not in ports:
            raise ConfigError(f'{where}.publish 的 {label} 不在這台登記的 ports 裡。')
        for one in inner if isinstance(inner, list) else [inner]:
            if not (isinstance(one, int) and not isinstance(one, bool)) and not (
                    isinstance(one, str) and re.fullmatch(r'\d+(/(tcp|udp|sctp))?', one)):
                raise ConfigError(f'{where}.publish.{label} 要是容器埠，例如 22 或 3389/udp。')
    if 'cpus' in create and (not is_number(create['cpus']) or not create['cpus'] > 0):
        raise ConfigError(f'{where}.cpus 要是大於 0 的數字。')
    for field in ('cpuset', 'restart'):
        if field in create and not isinstance(create[field], str):
            raise ConfigError(f'{where}.{field} 要是文字（例如 cpuset: 0-3、restart: "no"）。')
    if 'stop_timeout' in create and (not isinstance(create['stop_timeout'], int)
                                     or isinstance(create['stop_timeout'], bool)):
        raise ConfigError(f'{where}.stop_timeout 要是秒數。')
    for key, value in create.get('log_opts', {}).items():
        if not isinstance(value, (str, int)) or isinstance(value, bool):
            raise ConfigError(f'{where}.log_opts.{key} 要是文字。')


def create_args(name, machine, root_word='$ROOT', env_paths=None):
    """The docker create arguments for a machine's create section; host paths start with
    `root_word` (the data root). `env_paths` replaces the env files' paths (the temporary
    copies on another host), one for one."""
    create = machine['create']
    memory = memory_text(machine['memory_gb'])
    args = ['--name', machine['container']]
    files = create.get('env_files', [])
    paths = env_paths if env_paths is not None else [f'{root_word}/{path}' for path in files]
    if len(paths) != len(files):
        raise ValueError('env_paths must match the env files one for one')
    for path in paths:
        args += ['--env-file', path]
    for key, value in create.get('env', {}).items():
        args += ['-e', f'{key}={value}']
    for device in create.get('devices', []):
        args += ['--device', device]
    for cap in create.get('cap_add', []):
        args += ['--cap-add', cap]
    for host, inner in create.get('volumes', {}).items():
        args += ['-v', f'{root_word}/{os.path.normpath(host)}:{inner}']
    for label, inner in create.get('publish', {}).items():
        for one in inner if isinstance(inner, list) else [inner]:
            args += ['-p', f'127.0.0.1:{machine["ports"][label]}:{one}']
    args += ['--memory', memory, '--memory-swap', memory]
    if 'cpus' in create:
        args += ['--cpus', f'{create["cpus"]:g}']
    if 'cpuset' in create:
        args += ['--cpuset-cpus', create['cpuset']]
    if 'restart' in create:
        args += ['--restart', create['restart']]
    if 'stop_timeout' in create:
        args += ['--stop-timeout', str(create['stop_timeout'])]
    for key, value in create.get('log_opts', {}).items():
        args += ['--log-opt', f'{key}={value}']
    return args + [create['image'], *create.get('command', [])]


def shell_word(word):
    """One argument for the script: a "$ROOT/..." path stays expandable, the rest is quoted."""
    if word.startswith('$ROOT/'):
        rest = word[len('$ROOT'):]
        if re.fullmatch(r'[\w./:@+=,-]*', rest):
            return f'"$ROOT{rest}"'
        return '"$ROOT"' + shlex.quote(rest)
    return shlex.quote(word)


def root_word(root):
    """The data root for a script's ROOT=: a `~/...` root of another host expands there."""
    root = str(root)
    if root == '~' or root.startswith('~/'):
        rest = os.path.normpath(root[1:]) if root != '~' else ''
        return '"$HOME"' + (shlex.quote(rest) if rest else '')
    return shlex.quote(os.path.normpath(root))


def create_script(name, machine, root):
    """The create.sh text generated from a machine's create section."""
    words = [shell_word(a) for a in create_args(name, machine)]
    tail = 1 + len(machine['create'].get('command', []))  # image and command
    pairs = words[:-tail]  # every option comes with its value
    lines = [f'{pairs[i]} {pairs[i + 1]}' for i in range(0, len(pairs), 2)]
    lines.append(' '.join(words[-tail:]))
    body = ' \\\n  '.join(lines)
    return (f'#!/bin/bash\n'
            f'# {GENERATED_MARK}：vm 依 {MACHINES_FILE} 的 machines.{name}.create 產生，不要手改；'
            f'要改就改 {MACHINES_FILE} 再執行任一 vm 指令。\n'
            f'# 只建立容器，不開機（開機一律經 vm borrow {name} / vm start {name}）。\n'
            f'set -euo pipefail\n'
            f'ROOT={root_word(root)}\n'
            f'docker create {body}\n')


def same_effect(old_text, section, name, machine, root):
    """Raises ConfigError unless the create.sh generated from `section` passes docker the same
    settings as `old_text` (both read back through parse_create)."""
    machine = {**machine, 'create': section}
    again = parse_create(create_script(name, machine, root), root, name, machine)
    first = parse_create(old_text, root, name, machine)
    if again != first:
        raise ConfigError('產生的 create.sh 與原本的設定不一致。')


def build_document(machines):
    """A round-trip document for machines.yaml."""
    doc = CommentedMap()
    doc['machines'] = CommentedMap((name, machine_node(m)) for name, m in machines.items())
    return doc


def flow(value):
    """A map or list written on one line."""
    node = CommentedMap(value) if isinstance(value, dict) else CommentedSeq(value)
    node.fa.set_flow_style()
    return node


def machine_node(machine):
    """One machine for machines.yaml: short maps and lists on one line."""
    node = CommentedMap()
    for key, value in machine.items():
        if key == 'ports':
            node[key] = flow(value)
        elif key == 'create':
            create = CommentedMap()
            for field, item in value.items():
                if field in ('command', 'devices', 'cap_add', 'env_files', 'log_opts'):
                    create[field] = flow(item)
                elif field == 'publish':
                    create[field] = flow({k: flow(v) if isinstance(v, list) else v
                                          for k, v in item.items()})
                elif field in ('env', 'volumes'):
                    create[field] = CommentedMap(item)
                elif isinstance(item, str):  # quoted, so `no` stays text in any YAML reader
                    create[field] = DoubleQuotedScalarString(item)
                else:
                    create[field] = item
            node[key] = create
        else:
            node[key] = value
    return node


# ---------------------------------------------------------------- docker-clean keep list

def keep_list_path():
    given = os.environ.get('VM_KEEP_LIST')
    if given:
        return Path(given).expanduser()
    root = ROOT['path']
    if root is not None and temporary(root) and os.environ.get('VM_REAL_HOST') != '1':
        raise RealHostBlocked(f'VM_KEEP_LIST 沒設定，且資料根目錄 {root} 在暫存資料夾，'
                              f'不碰主機真正的保留清單 {KEEP_LIST}（測試請給暫存檔）')
    return KEEP_LIST


def kept_names(data):
    keep = data.get('keep') if isinstance(data, dict) else None
    names = keep.get('container_names') if isinstance(keep, dict) else None
    return names if isinstance(names, list) else []


def keep_list_names(path):
    """The container names docker-clean keeps; raises ConfigError when unreadable."""
    try:
        return kept_names(safe_yaml().load(path.read_text()))
    except FileNotFoundError:
        raise ConfigError(f'找不到 docker-clean 保留清單 {path}') from None
    except (OSError, YAMLError) as exc:
        raise ConfigError(f'讀不懂 docker-clean 保留清單 {path}：{exc}') from None


def keep_list_add(path, container):
    """Adds `container` to the keep list file `path`. Returns True when added, False when
    already there; raises ConfigError when the file cannot be changed safely."""
    text = path.read_text() if path.exists() else None
    if text is None:
        raise ConfigError(f'找不到 docker-clean 保留清單 {path}')
    after_text = keep_list_text(text, container, path)
    if after_text is None:
        return False
    write_text(path, after_text, path.stat().st_mode & 0o7777)
    return True


def keep_list_text(text, container, path):
    """The keep list text with `container` added to keep.container_names by inserting one line,
    so comments, order and every other entry stay exactly as they are; None when it is already
    there. Raises ConfigError when the text cannot be changed safely (`path` names it)."""
    try:
        before = safe_yaml().load(text)
    except YAMLError as exc:
        raise ConfigError(f'讀不懂 docker-clean 保留清單 {path}：{exc}') from None
    if container in kept_names(before):
        return None
    if before is not None and not isinstance(before, dict):
        raise ConfigError(f'保留清單 {path} 的最上層不是對應表')
    lines = text.splitlines(keepends=True)
    if lines and not lines[-1].endswith('\n'):
        lines[-1] += '\n'

    def indent(line):
        return len(line) - len(line.lstrip(' '))

    def content(line):
        stripped = line.strip()
        return bool(stripped) and not stripped.startswith('#')

    keep_at = next((i for i, l in enumerate(lines) if re.match(r'keep:\s*(#.*)?$', l)), None)
    if keep_at is None:
        lines += ['keep:\n', f'  container_names:\n', f'    - {container}\n']
    else:
        end = len(lines)
        for i in range(keep_at + 1, len(lines)):
            if content(lines[i]) and indent(lines[i]) == 0:
                end = i
                break
        names_at = next((i for i in range(keep_at + 1, end)
                         if re.match(r'\s+container_names:\s*(#.*)?$', lines[i])), None)
        if names_at is None:
            child = next((indent(l) for l in lines[keep_at + 1:end] if content(l)), 2)
            last = max((i for i in range(keep_at + 1, end) if content(lines[i])), default=keep_at)
            lines[last + 1:last + 1] = [' ' * child + 'container_names:\n',
                                        ' ' * (child + 2) + f'- {container}\n']
        else:
            key_indent = indent(lines[names_at])
            last_item, item_indent = None, key_indent + 2
            for i in range(names_at + 1, end):
                if not content(lines[i]):
                    continue
                if lines[i].lstrip().startswith('- ') and indent(lines[i]) >= key_indent:
                    last_item, item_indent = i, indent(lines[i])
                elif indent(lines[i]) <= key_indent:
                    break
            at = (last_item if last_item is not None else names_at) + 1
            lines[at:at] = [' ' * item_indent + f'- {container}\n']
    after_text = ''.join(lines)
    try:
        after = safe_yaml().load(after_text)
    except YAMLError:
        after = None
    expected = dict(before or {})
    keep = dict(expected.get('keep') or {})
    keep['container_names'] = kept_names(before) + [container]
    expected['keep'] = keep
    if after != expected:
        raise ConfigError(f'保留清單 {path} 的寫法 vm 看不懂，沒有改動')
    return after_text


# ---------------------------------------------------------------- machines.json -> machines.yaml

def migrate(store):
    """Turns the old machines.json into machines.yaml once, and each machine's hand-written
    create.sh into a create section. Returns a message for the user, or None when there was
    nothing to do. On failure machines.json is left as it was and vm keeps reading it."""
    root = store.root
    new, old = root / MACHINES_FILE, root / OLD_MACHINES_FILE
    if new.exists() or not old.exists():
        return None
    with store.locked():
        if new.exists() or not old.exists():
            return None
        fail = f'沒有把 {old} 轉成 {MACHINES_FILE}（舊檔沒動，vm 繼續用它）：'
        try:
            data = json.loads(old.read_text())
            machines = check_config(data)
        except (OSError, ValueError) as exc:
            return fail + f'{exc}'
        notes, scripts, entries = [], {}, {}
        for name, machine in machines.items():
            entry = dict(machine)
            script = root / machine_folder(name, machine) / CREATE_SCRIPT
            if script.exists():
                try:
                    text = script.read_text()
                    section = parse_create(text, root, name, machine)
                    same_effect(text, section, name, machine, root)
                except (OSError, ConfigError) as exc:
                    notes.append(f'{name} 的 {script} 沒有轉換（原檔沒動，machines.yaml 裡這台'
                                 f'沒有 create 設定）：{exc}')
                else:
                    entry['create'] = section
                    scripts[name] = script
            entries[name] = entry
        text = MACHINES_HEADER + yaml_text(build_document(entries)) + RULES_TEXT
        try:
            loaded = check_config(safe_yaml().load(text))
        except (ConfigError, YAMLError) as exc:
            return fail + f'轉出的內容讀不回來（{exc}）'
        if index_of(loaded)['machines'] != machines or any(loaded[n].get('create') != entries[n].get('create')
                                    for n in entries):
            return fail + '轉出的內容和原檔不一致'
        write_text(new, text)
        trashed = trash(old)
        if trashed:
            new.unlink()
            return fail + f'舊檔移不到垃圾桶（{trashed}）'
        moved = []
        for name, script in scripts.items():
            problem = trash(script)
            if problem:
                notes.append(f'{name} 原本的 {script} 移不到垃圾桶（{problem}），'
                             f'沒有換成產生的版本')
                continue
            moved.append(name)
        store.refresh(loaded)
        store.log('migrate', None, None, f'{OLD_MACHINES_FILE} -> {MACHINES_FILE}', 'vm')
        lines = [f'已把 {old} 轉成 {new}，舊檔已移到垃圾桶。']
        if moved:
            lines.append(f'{"、".join(moved)} 的 create.sh 改由 {MACHINES_FILE} 產生'
                         f'（原本手寫的已移到垃圾桶）。')
        return '\n'.join(lines + [f'注意：{n}' for n in notes])


def ensure_rules(store):
    """Appends the default rules section to a readable machines.yaml that has none, as plain
    text at the end so every comment and quote already there stays exactly as it was. Returns
    a message, or None when there was nothing to do."""
    path = store.root / MACHINES_FILE
    if not path.exists():
        return None
    with store.locked():
        try:
            raw = path.read_bytes()
            text = raw.decode()
            before = load_config(path)
        except (OSError, ConfigError):
            return None  # the commands themselves say what to fix
        if isinstance(before, dict) and 'rules' in before:
            return None
        newline = '\r\n' if '\r\n' in text else '\n'
        after_text = text + ('' if text.endswith('\n') or not text else newline) + \
            RULES_TEXT.replace('\n', newline)
        try:
            after = check_config_doc(safe_yaml().load(after_text))
        except (ConfigError, YAMLError):
            after = None
        expected = {**(before or {}), 'rules': DEFAULT_RULES}
        if after != expected:
            return (f'沒有在 {path} 補上 rules 段落（補上後讀回對不上）；vm add 先用內建的'
                    f'最低／最高資源。請使用者照 SKILL.md 手動加上。')
        tmp = path.with_name(path.name + f'.tmp{os.getpid()}')
        tmp.write_bytes(after_text.encode())
        os.chmod(tmp, path.stat().st_mode & 0o7777)
        if path.read_bytes() != raw:  # saved by hand meanwhile: the next command tries again
            tmp.unlink()
            return None
        os.replace(tmp, path)
        store.log('rules', None, None, f'{MACHINES_FILE} 補上預設 rules 段落', 'vm')
        return f'已在 {path} 末尾補上每種機器的最低／最高資源（rules 段落），可直接改數字。'


def check_config_doc(data):
    check_config(data)
    return data


def trash(path):
    """None when `path` went to the trash, else the reason."""
    try:
        result = subprocess.run(command('VM_TRASH', 'trash-put') + [str(path)],
                                capture_output=True, text=True, timeout=60)
    except (OSError, subprocess.TimeoutExpired) as exc:
        return str(exc)
    if result.returncode != 0 or path.exists():
        return (result.stderr or result.stdout).strip() or f'exit {result.returncode}'
    return None


class Store:
    """The files under the data root. Every state change happens inside `locked()`; the
    generated copies (machines.index.json, create.sh) are rewritten atomically whenever the
    machine list is read."""

    def __init__(self, root):
        self.root = Path(root)
        self.notes = []  # warnings about the machine list found while loading it
        self.broken = None  # why machines.yaml could not be read, when it could not
        self.rules = DEFAULT_RULES  # the rules section of the last machines.yaml read
        self.hosts_broken = None  # why host.yaml could not be read, when it could not
        self.avd_list = {}  # the avds section of the last machines.yaml read
        self.held = 0  # how many locked() blocks of this process are open
        self.later = []  # what to do once the lock is free: calls to hcom, which may hang
        self.unreported = False  # whether a lease changed since the last report to hcom
        self.reporter = None  # the watcher's Event that makes its own thread report at once

    def last_good(self, reason):
        """A machines.yaml that cannot be read: lending, returning and the watcher go on with
        the last good list in machines.index.json, so a typo never leaves machines running
        unowned. Without that copy every command is refused."""
        self.broken = reason
        try:
            index = read_json(self.root / INDEX_FILE, None)
            machines = check_config(index)
            self.avd_list = (index or {}).get('avds') or {}
        except ValueError:
            machines = None
        if not machines:
            raise Refused(reason)
        note = f'警告：{reason} 修正前沿用上次讀到的機器清單（{INDEX_FILE}）。'
        if note not in self.notes:
            self.notes.append(note)
        return machines

    def machines(self):
        """The machine list. Loading machines.yaml also regenerates machines.index.json and
        each machine's create.sh when they differ from it."""
        path = self.root / MACHINES_FILE
        if path.exists():
            try:
                data = load_config(path)
            except ConfigError as exc:
                return self.last_good(f'{exc} 修正 {path} 後再試。')
            machines = (data or {}).get('machines') or {}
            avds = (data or {}).get('avds') or {}
            hosts = self.hosts()
            missing = sorted(({machine_host(m) for m in machines.values()}
                              | {a['host'] for a in avds.values()}) - set(hosts) - {LOCAL})
            if missing:
                return self.last_good(f'{path} 有機器寫在 {HOSTS_FILE} 沒有的主機 {"、".join(missing)}；'
                                      f'先 vm host add 登記那台主機，或改掉機器的 host 欄位。')
            self.broken = None
            self.rules = rules_of(data)
            self.avd_list = avds
            self.refresh(machines, hosts, avds)
            return machines
        old = self.root / OLD_MACHINES_FILE  # not migrated (yet)
        try:
            machines = check_config(read_json(old, None))
        except ValueError as exc:
            raise Refused(f'{old} 讀不懂（{exc}），請使用者修正。') from None
        self.avd_list = {}
        if not old.exists():
            return {}
        self.refresh(machines)
        return machines

    def avds(self):
        """The AVDs vm created on other hosts: {name: {'host', 'memory_gb', 'cores', ...}}."""
        self.machines()
        return self.avd_list

    def refresh(self, machines, hosts=None, avds=None):
        """Writes machines.index.json and the create.sh of every machine with a create
        section when the generated text differs. These are generated copies, written atomically
        and outside the lock; a create.sh vm did not generate is never overwritten. The create.sh
        of a machine on another host starts from that host's vm_root, where it is run."""
        hosts = hosts or {}
        index = self.root / INDEX_FILE
        text = json.dumps(index_of(machines, avds), ensure_ascii=False, indent=2) + '\n'
        if not index.exists() or index.read_text() != text:
            write_text(index, text)
        for name, machine in machines.items():
            if 'create' not in machine:
                continue
            host = machine_host(machine)
            root = (hosts.get(host) or {}).get('vm_root') or DEFAULT_VM_ROOT if host != LOCAL else self.root
            try:
                check_create(name, machine, machine['create'])
                script = create_script(name, machine, root)
            except ConfigError as exc:
                note = f'警告：{exc} {name} 的 {CREATE_SCRIPT} 沒有更新。'
                if note not in self.notes:
                    self.notes.append(note)
                continue
            path = self.root / machine_folder(name, machine) / CREATE_SCRIPT
            old = path.read_text() if path.exists() else None
            if old is not None and GENERATED_MARK not in old:
                note = (f'警告：{path} 不是 vm 產生的，沒有覆蓋；確認不需要後移到垃圾桶，'
                        f'vm 會依 {MACHINES_FILE} 重新產生。')
                if note not in self.notes:
                    self.notes.append(note)
            elif old != script:
                path.parent.mkdir(parents=True, exist_ok=True)
                write_text(path, script, 0o755)

    def add_machine(self, name, entry):
        """Adds one machine to machines.yaml, keeping the comments and order already there."""
        self._add_entry('machines', name, machine_node(entry), entry)

    def add_avd(self, name, entry):
        """Adds one AVD made on another host to the avds section of machines.yaml, keeping the
        comments and order already there."""
        self._add_entry('avds', name, CommentedMap(entry), entry)

    def _add_entry(self, section, name, node, entry):
        """Writes `node` as `section.name` of machines.yaml (round trip), refused unless it
        reads back as `entry`; then regenerates the copies."""
        path = self.root / MACHINES_FILE
        doc = round_trip_yaml().load(path.read_text()) if path.exists() else None
        if doc is None:
            doc = CommentedMap()
        for key in ('machines', section):
            if doc.get(key) is None:
                doc[key] = CommentedMap()
        doc[section][name] = node
        text = yaml_text(doc)
        if not path.exists():
            text = MACHINES_HEADER + text + RULES_TEXT
        data = safe_yaml().load(text)
        loaded = check_config(data)
        if (data.get(section) or {}).get(name) != entry:
            raise Refused(f'寫入 {path} 後讀回的內容不一致，沒有登記。')
        write_text(path, text)
        self.avd_list = data.get('avds') or {}
        self.refresh(loaded, self.hosts(), self.avd_list)

    def hosts(self):
        """The hosts of host.yaml ({} without one). Reading it also regenerates
        hosts.index.json. A host.yaml that cannot be read falls back to the last good copy in
        hosts.index.json, with a warning, so leases on its hosts keep being watched."""
        path = self.root / HOSTS_FILE
        try:
            hosts = load_hosts(path)
        except ConfigError as exc:
            self.hosts_broken = f'{exc} 修正 {path} 後再試。'
            note = f'警告：{self.hosts_broken} 修正前沿用上次讀到的主機清單（{HOSTS_INDEX_FILE}）。'
            if note not in self.notes:
                self.notes.append(note)
            try:
                index = read_json(self.root / HOSTS_INDEX_FILE, None) or {}
                return check_hosts({'hosts': {
                    name: {k: v for k, v in (host or {}).items() if k != 'ssh_target'}
                    for name, host in (index.get('hosts') or {}).items()}})
            except (ValueError, AttributeError):
                return {}
        self.hosts_broken = None
        self.refresh_hosts(hosts)
        return hosts

    def refresh_hosts(self, hosts):
        """Writes hosts.index.json when it differs from host.yaml. An SSH alias is resolved
        (`ssh -G`, no connection) only when the index does not have it yet."""
        path = self.root / HOSTS_INDEX_FILE
        if not hosts and not path.exists():
            return
        try:
            before = (read_json(path, {}) or {}).get('hosts') or {}
        except (ValueError, AttributeError):
            before = {}
        targets = {}
        for name, host in hosts.items():
            if name == LOCAL:
                continue
            old = before.get(name) or {}
            if isinstance(old, dict) and old.get('ssh') == host['ssh'] and old.get('ssh_target'):
                targets[name] = old['ssh_target']
            else:
                targets[name] = ssh_target(host['ssh'])
        text = json.dumps(hosts_index_of(hosts, targets), ensure_ascii=False, indent=2) + '\n'
        if not path.exists() or path.read_text() != text:
            write_text(path, text)

    def add_host(self, name, entry):
        """Adds one host to host.yaml, keeping the comments and order already there."""
        path = self.root / HOSTS_FILE
        doc = round_trip_yaml().load(path.read_text()) if path.exists() else None
        if doc is None:
            doc = CommentedMap()
        if doc.get('hosts') is None:
            doc['hosts'] = CommentedMap()
        doc['hosts'][name] = host_node(entry)
        text = yaml_text(doc)
        if not path.exists():
            text = HOSTS_HEADER + text
        loaded = check_hosts(safe_yaml().load(text))
        if loaded.get(name) != entry:
            raise Refused(f'寫入 {path} 後讀回的內容不一致，沒有登記。')
        write_text(path, text)
        self.refresh_hosts(loaded)

    def leases(self):
        return read_json(self.root / LEASES_FILE, {'leases': {}})['leases']

    def save_leases(self, leases):
        before = self.leases()
        write_json(self.root / LEASES_FILE, {'leases': leases})
        if not same_claims(self.root, before, leases):
            if self.reporter:
                self.reporter.set()
            else:
                self.unreported = True

    def state(self):
        return read_json(self.root / STATE_FILE, {'low_memory': False})

    def save_state(self, state):
        write_json(self.root / STATE_FILE, state)

    def log(self, action, machine, borrower, reason, by, route=None):
        entry = {'time': iso(now()), 'action': action, 'machine': machine,
                 'borrower': borrower, 'reason': reason, 'by': by}
        if route:  # how an emulator was ended (STOP_ROUTES)
            entry['route'] = route
        with open(self.root / LOG_FILE, 'a') as handle:
            handle.write(json.dumps(entry, ensure_ascii=False) + '\n')

    def after_unlock(self, call):
        """Run call() now, or once this process has let go of the lock: a hanging hcom must not
        keep other vm actions waiting."""
        if self.held:
            self.later.append(call)
        else:
            call()

    def unlocked(self):
        if self.unreported:
            self.unreported = False
            report_claims(self.root)
        while self.later:
            self.later.pop(0)()

    def locked(self, wait=LOCK_WAIT_SECONDS):
        return Lock(self.root / LOCK_FILE, wait, self)


class Lock:
    """The store's lock; `owner` (the Store) counts the locks this process holds."""

    def __init__(self, path, wait, owner):
        self.path, self.wait, self.owner = path, wait, owner

    def __enter__(self):
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self.handle = open(self.path, 'a')
        deadline = time.monotonic() + self.wait
        told = False
        while True:
            try:
                fcntl.flock(self.handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
                self.owner.held += 1
                return self
            except BlockingIOError:
                if time.monotonic() >= deadline:
                    self.handle.close()
                    raise Refused('等了太久還拿不到 vm 的鎖（可能有機器正在關機），稍後再試。')
                if not told:
                    print('另一個 vm 動作進行中，等待它完成…', file=sys.stderr)
                    told = True
                time.sleep(0.2)

    def __exit__(self, *exc):
        self.owner.held -= 1
        fcntl.flock(self.handle, fcntl.LOCK_UN)
        self.handle.close()
        if not self.owner.held:
            self.owner.unlocked()


# ---------------------------------------------------------------- outside world

PROGRAM_VARS = ('VM_DOCKER', 'VM_HCOM', 'VM_PS', 'VM_SS', 'VM_ADB', 'VM_KILL', 'VM_EMULATOR',
                'VM_CONSOLE', 'VM_TRASH', 'VM_SSH', 'VM_TASKSET')
TEMP_FOLDERS = ('/tmp', '/var/tmp', '/dev/shm')
ROOT = {'path': None}  # the data root of this run, set by Vm


class RealHostBlocked(OSError):
    """A real host program asked for while the data root is a temporary folder."""


def temporary(path):
    real = os.path.realpath(path)
    return any(real == t or real.startswith(t.rstrip('/') + '/')
               for t in {os.path.realpath(tempfile.gettempdir()),
                         *map(os.path.realpath, TEMP_FOLDERS)})


def command(var, default):
    """The program for `var`: its value when set, else the real `default`, which is refused
    for a data root in a temporary folder unless VM_REAL_HOST=1."""
    given = os.environ.get(var)
    if given:
        return shlex.split(given)
    refuse_real_host(var, default)
    return shlex.split(default)


def refuse_real_host(var, what):
    root = ROOT['path']
    if root is not None and temporary(root) and os.environ.get('VM_REAL_HOST') != '1':
        raise RealHostBlocked(f'{var} 沒設定，且資料根目錄 {root} 在暫存資料夾，'
                              f'不使用主機上真正的 {what}（測試請給假的）')


def proc_root():
    given = os.environ.get('VM_PROC')
    if given:
        return Path(given)
    refuse_real_host('VM_PROC', '/proc')
    return Path('/proc')


def process_mark(pid):
    """(uid, VM_ADB_LEASE value or None) of a process; None when it cannot be read."""
    try:
        base = proc_root() / str(pid)
        uid = re.search(r'^Uid:\s+(\d+)', (base / 'status').read_text(), re.M)
        environ = (base / 'environ').read_bytes()
    except OSError:
        return None
    if not uid:
        return None
    mark = None
    for item in environ.split(b'\0'):
        key, sep, value = item.partition(b'=')
        if sep and key.decode(errors='replace') == ADB_MARK:
            mark = value.decode(errors='replace')
    return int(uid.group(1)), mark


def ssh_target(alias):
    """{'hostname', 'port', 'user'} an SSH alias reaches, from `ssh -G` (reads the config, no
    connection); None when it cannot be resolved."""
    try:
        result = subprocess.run(command('VM_SSH', 'ssh') + ['-G', alias], capture_output=True,
                                text=True, timeout=10)
    except (OSError, subprocess.TimeoutExpired):
        return None
    if result.returncode:
        return None
    found = {}
    for line in result.stdout.splitlines():
        key, _, value = line.partition(' ')
        if key in ('hostname', 'port', 'user') and value.strip():
            found[key] = int(value) if key == 'port' and value.strip().isdigit() else value.strip()
    return found if 'hostname' in found else None


# One SSH round trip that tells `vm host add` / `vm host check` what a host offers. Arguments:
# the vm_root (may start with ~), the Android SDK and the JDK folder (each may be empty).
# Prints key=value lines; sizes in kB.
PROBE_SCRIPT = r'''root=$1 sdk=$2 java=$3
case $root in "~") root=$HOME ;; "~/"*) root=$HOME/${root#"~/"} ;; esac
case $sdk in "~") sdk=$HOME ;; "~/"*) sdk=$HOME/${sdk#"~/"} ;; esac
case $java in "~") java=$HOME ;; "~/"*) java=$HOME/${java#"~/"} ;; esac
echo "home=$HOME"
echo "root=$root"
[ -n "$sdk" ] && echo "sdk=$sdk"
[ -n "$java" ] && echo "java=$java"
awk '/^MemTotal:/ {print "mem_total_kb=" $2} /^MemAvailable:/ {print "mem_available_kb=" $2}' /proc/meminfo
echo "cores=$(nproc)"
if [ -r /dev/kvm ] && [ -w /dev/kvm ]; then echo kvm=ok
elif [ -e /dev/kvm ]; then echo kvm=denied
else echo kvm=missing; fi
if [ -c /dev/net/tun ]; then echo tun=ok; else echo tun=missing; fi
if docker info --format '{{.ServerVersion}}' >/dev/null 2>&1; then echo docker=ok
elif command -v docker >/dev/null 2>&1; then echo docker=denied
else echo docker=missing; fi
d=$root
while [ ! -e "$d" ]; do d=$(dirname "$d"); done
df -Pk "$d" | awk 'NR == 2 {print "disk_free_kb=" $4}'
if [ -n "$sdk" ]; then
  for p in emulator/emulator platform-tools/adb cmdline-tools/latest/bin/avdmanager            cmdline-tools/latest/bin/sdkmanager; do
    [ -x "$sdk/$p" ] || echo "android_missing=$sdk/$p"
  done
fi
if [ -n "$java" ] && [ ! -x "$java/bin/java" ]; then echo "java_missing=$java/bin/java"; fi
'''
PROBE_NAME = 'vm-host-probe'

# Shell scripts vm runs on another host, each as `sh -c <script> <name> <arguments...>`. Every
# one starts by expanding a leading ~ of the vm_root it is given (the remote shell does not, since
# every word is quoted).
EXPAND_ROOT = 'case $root in "~") root=$HOME ;; "~/"*) root=$HOME/${root#"~/"} ;; esac\n'
# Windows password files: copied from this controller to <vm_root>/.tmp/ on the machine's host
# only for `docker create --env-file`, then shredded. Any left behind by a lost connection are
# shredded by the first contact with that host afterwards (SWEEP_SCRIPT).
REMOTE_TMP = '.tmp'
SECRET_PREFIX = 'env-'
# Prints removed=<name> for each leftover password file it shredded and left=<name> for each
# it could not remove; exits 1 when one is left or the folder cannot be read.
SWEEP_SCRIPT = ('root=$1\n' + EXPAND_ROOT +
                'd="$root/' + REMOTE_TMP + '" status=0\n'
                'if [ -e "$d" ] && { [ ! -r "$d" ] || [ ! -x "$d" ]; }; then\n'
                '  echo "unreadable=$d"; exit 1\n'
                'fi\n'
                'for f in "$d/' + SECRET_PREFIX + '"*; do\n'
                '  [ -f "$f" ] || [ -L "$f" ] || continue\n'
                '  shred -u -- "$f" 2>/dev/null || rm -f -- "$f"\n'
                '  if [ -e "$f" ] || [ -L "$f" ]; then echo "left=${f##*/}"; status=1\n'
                '  else echo "removed=${f##*/}"; fi\n'
                'done\n'
                'exit $status\n')
SWEEP_NAME = 'vm-sweep'
# Arguments: vm_root, then the folders (relative to it) the container mounts. Makes those
# folders as this account (docker would make them owned by root) and prints the full vm_root.
PREPARE_SCRIPT = ('root=$1\n' + EXPAND_ROOT + 'shift\n'
                  'for d; do mkdir -p -- "$root/$d" || exit 1; done\n'
                  "printf '%s\\n' \"$root\"\n")
PREPARE_NAME = 'vm-prepare'
# Arguments: full vm_root, file name. Writes standard input to <vm_root>/.tmp/<name>, readable
# by this account only.
PUT_SECRET_SCRIPT = ('root=$1 name=$2\n'
                     'umask 077\n'
                     'mkdir -p -- "$root/' + REMOTE_TMP + '" && chmod 700 -- "$root/' + REMOTE_TMP +
                     '" || exit 1\n'
                     'cat > "$root/' + REMOTE_TMP + '/$name"\n')
PUT_SECRET_NAME = 'vm-put-secret'
# Arguments: files. Shreds each (rm when shred is missing); fails when one is still there.
SHRED_SCRIPT = ('for f; do shred -u -- "$f" 2>/dev/null || rm -f -- "$f"; done\n'
                'for f; do if [ -e "$f" ] || [ -L "$f" ]; then echo "left=$f"; exit 1; fi; done\n')
SHRED_NAME = 'vm-shred'
# docker-clean's keep list on another host. Read: prints the file, or exits 3 when there is none.
# Write: replaces it with standard input, keeping its mode.
REMOTE_KEEP_LIST = '~/.config/docker-clean/containers.yaml'
KEEP_READ_SCRIPT = ('root=$1\n' + EXPAND_ROOT + '[ -f "$root" ] || exit 3\ncat -- "$root"\n')
KEEP_READ_NAME = 'vm-keep-read'
KEEP_WRITE_SCRIPT = ('root=$1\n' + EXPAND_ROOT +
                     'tmp="$root.vm-tmp.$$"\n'
                     'cat > "$tmp" && chmod --reference="$root" -- "$tmp" && mv -f -- "$tmp" "$root" '
                     '|| { rm -f -- "$tmp"; exit 1; }\n')
KEEP_WRITE_NAME = 'vm-keep-write'
IMAGE_PULL_TIMEOUT_SECONDS = 1800
CREATE_TIMEOUT_SECONDS = 300


def meminfo_gb(text):
    """(MemTotal, MemAvailable) in G of a /proc/meminfo text."""
    found = {}
    for line in text.splitlines():
        key, _, rest = line.partition(':')
        if key in ('MemTotal', 'MemAvailable') and rest.split():
            found[key] = int(rest.split()[0]) / 1024 / 1024
    if 'MemAvailable' not in found:
        raise ValueError('沒有 MemAvailable')
    return found.get('MemTotal'), found['MemAvailable']


class Host:
    """Where a machine runs: this controller (`local`) or another host reached over SSH.
    `run` is the one place that decides where a program runs: here (the VM_* stand-in or the
    real program, exactly as before hosts existed), or on the other host over one shared SSH
    connection per host, every word quoted for the remote shell. When SSH cannot reach the
    host, `run` raises HostDown and every later call in this run fails at once."""

    def __init__(self, name, entry, root, sweeper=None):
        self.name = name
        self.entry = entry or {}
        self.local = name == LOCAL
        self.root = Path(root)  # the controller's data root (holds the SSH control sockets)
        self.vm_root = self.entry.get('vm_root') or (str(root) if self.local else DEFAULT_VM_ROOT)
        self.down = None  # why SSH could not reach it in this run
        self._home = None  # its home folder, once asked (path)
        # Called with this host before vm's first contact with it in this run, to shred
        # leftover password files there (see Vm.sweep).
        self.sweeper = sweeper
        self.swept = False

    def ssh_argv(self, remote):
        """The local argv that runs the shell text `remote` on this host."""
        control = self.root / SSH_CONTROL_DIR
        control.mkdir(mode=0o700, parents=True, exist_ok=True)
        path = f'{control}/%C'
        if re.search(r'\s', path):
            path = f'"{path}"'
        return command('VM_SSH', 'ssh') + [
            '-T', '-o', 'BatchMode=yes', '-o', f'ConnectTimeout={SSH_CONNECT_TIMEOUT_SECONDS}',
            '-o', 'ServerAliveInterval=10', '-o', 'ServerAliveCountMax=3',
            '-o', 'ControlMaster=auto', '-o', f'ControlPath={path}',
            '-o', f'ControlPersist={SSH_PERSIST_SECONDS}', '--', self.entry['ssh'], remote]

    @staticmethod
    def remote_text(program, args, env=None, unset=()):
        """The shell text that runs `program args` with `env` set and the variables in `unset`
        removed: every word quoted, so the remote shell sees exactly these words."""
        words = [program, *map(str, args)]
        if env or unset:
            words = ['env', *(w for name in unset for w in ('-u', name)),
                     *(f'{k}={v}' for k, v in (env or {}).items()), *words]
        return shlex.join(words)

    def argv(self, program, args, env=None, unset=()):
        """The local argv that runs `program args` on this other host (see `run`), for callers
        that stream its input or output themselves."""
        if self.down:
            raise HostDown(self.name, self.down)
        self.ensure_swept()
        return self.ssh_argv(self.remote_text(program, args, env, unset))

    def unreachable(self, result):
        """Raise HostDown when `result` (of an argv from `argv`) is ssh's own failure."""
        if result.returncode == SSH_UNREACHABLE:
            err = result.stderr if isinstance(result.stderr, str) else \
                (result.stderr or b'').decode(errors='replace')
            lines = err.strip().splitlines()
            self.down = lines[-1] if lines else f'ssh 結束碼 {SSH_UNREACHABLE}'
            raise HostDown(self.name, self.down)

    def run(self, var, program, args, timeout=60, env=None, unset=(), input=None):
        """`program args` on this host. Here: the program `var` names (or the real one), with
        `env` as its whole environment. Elsewhere: the program of that name there, with `env`
        holding only the variables to set and `unset` the ones to remove, after the sweeper had
        its turn on the first call; `input` is its standard input (empty when None). HostDown when
        SSH cannot reach the host; HostError when the call hangs past `timeout` or ssh cannot be
        run, since then nothing is known about that host."""
        if self.local:
            return subprocess.run(command(var, program) + list(args), capture_output=True,
                                  text=True, timeout=timeout, env=env, input=input)
        if self.down:
            raise HostDown(self.name, self.down)
        self.ensure_swept()
        # Without input ssh gets nothing on standard input, never this command's own.
        feed = {'input': input} if input is not None else {'stdin': subprocess.DEVNULL}
        try:
            result = subprocess.run(self.ssh_argv(self.remote_text(program, args, env, unset)),
                                    capture_output=True, text=True, timeout=timeout, **feed)
        except subprocess.TimeoutExpired:
            raise HostError(f'主機 {self.name} 上的 {program} {timeout:g} 秒沒有回應，狀態不明') from None
        except OSError as exc:
            raise HostError(f'無法經 SSH 連主機 {self.name}：{exc}') from None
        if result.returncode == SSH_UNREACHABLE:
            lines = result.stderr.strip().splitlines()
            self.down = lines[-1] if lines else f'ssh 結束碼 {SSH_UNREACHABLE}'
            raise HostDown(self.name, self.down)
        return result

    def output(self, program, args, timeout=30):
        """Standard output of a read-only program on this host; HostError when it fails."""
        result = self.run(None, program, args, timeout=timeout)
        if result.returncode:
            raise HostError(f'在主機 {self.name} 上執行 {program} 失敗：'
                            f'{(result.stderr or result.stdout).strip()[-300:]}')
        return result.stdout

    def path(self, value):
        """A path on this other host with a leading ~ resolved to its home folder (asked once)."""
        if not value or not (value == '~' or value.startswith('~/')):
            return value
        if self._home is None:
            home = self.output('sh', ['-c', 'printf %s "$HOME"']).strip()
            if not home.startswith('/'):
                raise HostError(f'讀不到主機 {self.name} 的家目錄（{home!r}）')
            self._home = home
        return self._home + value[1:]

    def ensure_swept(self):
        """Let the sweeper clean this host before vm's first contact with it in this run (a
        remote call, or an ssh vm starts itself, such as a tunnel). HostDown when SSH cannot
        reach the host."""
        if self.local or not self.sweeper or self.swept:
            return
        if self.down:
            raise HostDown(self.name, self.down)
        self.swept = True  # the sweeper's own call must not sweep again
        try:
            self.sweeper(self)
        except BaseException:
            self.swept = False
            raise

    def script(self, script, name, args, timeout=60, input=None):
        """Run one of vm's shell scripts on this host: `sh -c <script> <name> <args...>`."""
        return self.run(None, 'sh', ['-c', script, name, *map(str, args)], timeout=timeout,
                        input=input)

    def memory(self):
        """(total G, available G) of this host's memory."""
        if self.local:
            path = os.environ.get('VM_MEMINFO') or '/proc/meminfo'
            total, free = meminfo_gb(Path(path).read_text())
            return total, free
        try:
            return meminfo_gb(self.output('cat', ['/proc/meminfo']))
        except ValueError as exc:
            raise HostError(f'讀不懂主機 {self.name} 的記憶體資訊（{exc}）') from None

    def cpu_count(self):
        if self.local:
            return int(os.environ.get('VM_CPU_COUNT') or os.cpu_count() or 1)
        text = self.output('nproc', []).strip()
        if not text.isdigit():
            raise HostError(f'讀不懂主機 {self.name} 的核心數（{text!r}）')
        return int(text)

    def probe(self, sdk=None, java=None):
        """What `vm host add` checks, in one SSH round trip: {'home', 'root', 'memory_gb',
        'available_gb', 'cores', 'kvm', 'tun', 'docker', 'disk_free_gb', 'android_missing',
        'java_missing'}. HostDown when unreachable, HostError when unreadable."""
        text = self.output('sh', ['-c', PROBE_SCRIPT, PROBE_NAME, self.vm_root, sdk or '',
                                  java or ''], timeout=60)
        found = {'android_missing': [], 'java_missing': []}
        for line in text.splitlines():
            key, sep, value = line.partition('=')
            if not sep:
                continue
            if key in ('android_missing', 'java_missing'):
                found[key].append(value)
            else:
                found[key] = value
        try:
            info = {'home': found['home'], 'root': found['root'],
                    'memory_gb': int(found['mem_total_kb']) / 1024 / 1024,
                    'available_gb': int(found['mem_available_kb']) / 1024 / 1024,
                    'cores': int(found['cores']), 'kvm': found['kvm'], 'tun': found['tun'],
                    'docker': found['docker'],
                    'disk_free_gb': int(found['disk_free_kb']) / 1024 / 1024}
        except (KeyError, ValueError):
            raise HostError(f'讀不懂主機 {self.name} 的檢查結果：{text.strip()[-300:]}') from None
        info.update(android_missing=found['android_missing'], java_missing=found['java_missing'])
        for key in ('sdk', 'java'):  # resolved there (a leading ~ is that host's home)
            if found.get(key):
                info[key] = found[key]
        return info


class Docker:
    """docker on one host (this one when `host` is None)."""

    def __init__(self, host=None):
        self.host = host or Host(LOCAL, {}, ROOT['path'] or '.')

    def _run(self, args, timeout=60):
        try:
            return self.host.run('VM_DOCKER', 'docker', args, timeout=timeout)
        except (OSError, subprocess.TimeoutExpired) as exc:
            return subprocess.CompletedProcess(args, 1, '', str(exc))

    def running(self, container):
        """True or False; None when the container does not exist or docker failed here. On
        another host a failure other than a missing container raises HostError: its Docker
        may be down while the machine still runs, so it must not count as switched off."""
        result = self._run(['inspect', '-f', '{{.State.Running}}', container])
        if result.returncode != 0:
            if not self.host.local and 'No such object' not in result.stderr:
                raise HostError(f'主機 {self.host.name} 上的 docker 回報錯誤：'
                                f'{(result.stderr or result.stdout).strip()[-200:]}')
            return None
        return result.stdout.strip() == 'true'

    def limits(self, container):
        """(memory limit in bytes, 0 = none; CpusetCpus text, '' = unpinned); None when unreadable."""
        result = self._run(['inspect', '-f', '{{.HostConfig.Memory}} {{.HostConfig.CpusetCpus}}',
                            container])
        if result.returncode != 0:
            return None
        memory, _, cpuset = result.stdout.strip().partition(' ')
        try:
            return int(memory), cpuset.strip()
        except ValueError:
            return None

    def start(self, container):
        """None on success, else the reason."""
        result = self._run(['start', container], timeout=120)
        if result.returncode != 0:
            return (result.stderr or result.stdout).strip() or f'exit {result.returncode}'
        if self.running(container) is not True:
            return 'docker start 回報成功，但容器沒有在執行'
        return None

    def ensure_image(self, image):
        """None once `image` is on the host (pulled when missing), else the reason."""
        found = self._run(['image', 'inspect', '-f', '{{.Id}}', image])
        if found.returncode == 0:
            return None
        result = self._run(['pull', image], timeout=IMAGE_PULL_TIMEOUT_SECONDS)
        return failure(result) if result.returncode else None

    def create(self, args):
        """`docker create <args>`; None on success, else the reason."""
        result = self._run(['create', *args], timeout=CREATE_TIMEOUT_SECONDS)
        return failure(result) if result.returncode else None

    def stop(self, container):
        """Graceful stop with a 2-minute grace; None on success, else the reason."""
        result = self._run(['stop', '-t', str(STOP_GRACE_SECONDS), container],
                           timeout=STOP_GRACE_SECONDS + 60)
        if result.returncode != 0:
            return (result.stderr or result.stdout).strip() or f'exit {result.returncode}'
        if self.running(container):
            return 'docker stop 回報成功，但容器還在執行'
        return None


def failure(result, limit=300):
    """The end of what a failed program said, for a message."""
    return (result.stderr or result.stdout).strip()[-limit:] or f'exit {result.returncode}'


def cpu_set(text):
    """The core numbers in a cpuset like '0-3,8'; an empty set when unpinned or unreadable."""
    cores = set()
    for part in text.split(','):
        low, _, high = part.strip().partition('-')
        if low.isdigit() and (not high or high.isdigit()):
            cores.update(range(int(low), int(high or low) + 1))
    return cores


def cores_text(cores):
    return ','.join(str(c) for c in sorted(cores))


def lease_claims(root, current, leases=None):
    """The leases as `claims` of `hcom scope sync` (contract: ouob-tw/LoopAgentTeams-work#1123)."""
    if leases is None:
        leases = read_json(root / LEASES_FILE, {'leases': {}})['leases']
    # The index, not machines.yaml: reading that one may write files, which needs the vm lock.
    machines = (read_json(root / INDEX_FILE, None) or {}).get('machines') or {}
    claims = []
    for name, lease in sorted(leases.items()):
        host = lease.get('host') or (machines.get(name) or {}).get('host') or LOCAL
        until = parse(lease['expires_at'])
        if until <= current:  # overdue but not stopped yet: held until the watcher manages to
            step = 600  # a new time only every 10 minutes, so most rounds change nothing
            until = dt.datetime.fromtimestamp((current.timestamp() // step + 2) * step, UTC)
        claims.append({'id': name, 'agent': lease['borrower'],
                       'session_id': lease.get('session_id'),
                       'resource': name, 'host': socket.gethostname() if host == LOCAL else host,
                       'purpose': lease.get('purpose') or name, 'until': iso(until),
                       'ends_at': lease['expires_at']})
    return claims


def same_claims(root, before, after):
    current = now()
    try:
        return lease_claims(root, current, before) == lease_claims(root, current, after)
    except Exception:  # let the report say what is wrong
        return False


def hcom_scope(args, text, end):
    """(exit code, output) of `hcom scope <args>`, its whole process group killed at `end`. Files
    instead of pipes: a grandchild keeping a pipe open would hold vm past the limit."""
    with tempfile.TemporaryFile('w+') as given, tempfile.TemporaryFile('w+') as out:
        given.write(text)
        given.seek(0)
        process = subprocess.Popen(command('VM_HCOM', 'hcom') + ['scope', *args], stdin=given,
                                   stdout=out, stderr=out, start_new_session=True)
        try:
            code = process.wait(max(0, end - time.monotonic()))
        except BaseException as exc:
            os.killpg(process.pid, signal.SIGKILL)
            process.wait()
            if isinstance(exc, subprocess.TimeoutExpired):
                raise OSError(f'hcom 在 {HCOM_CLAIM_SECONDS} 秒內沒有回應') from None
            raise
        out.seek(0)
        return code, out.read()


def report_claims(root):
    """Tell hcom the complete current leases; it compares and writes only a difference. False
    when that failed: hcom only displays them, so it never fails the action, and the watcher
    sends them again. Has its own lock, so the last report always read the leases last."""
    end = time.monotonic() + HCOM_CLAIM_SECONDS
    try:
        with open(root / CLAIMS_LOCK_FILE, 'a') as lock:
            while True:
                try:
                    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    break
                except BlockingIOError:
                    if time.monotonic() >= end:
                        raise OSError('另一次同步還沒結束') from None
                    time.sleep(0.05)
            text = json.dumps({'version': 1, 'entries': [], 'claims': lease_claims(root, now())},
                              ensure_ascii=False)
            code, said = hcom_scope(['sync', '--source', 'vm'], text, end)
            if code and "Unknown command 'scope'" not in said:  # that is hcom up to 0.7.31
                raise OSError((said.strip().splitlines() or [f'exit {code}'])[-1][:300])
        return True
    except (RealHostBlocked, FileNotFoundError):  # no hcom to tell
        return True
    except Exception as exc:  # noqa: BLE001 - a display never fails a borrow
        print(f'vm：警告：借用沒有同步到 hcom（{exc}），看守會再補。', file=sys.stderr, flush=True)
        return False


def keep_claims_reported(root, interval, changed):
    """The watcher's reports, on a thread of their own: a round can take minutes (shutdowns, or
    waiting for the vm lock). Every interval, and at once when `changed` is set."""
    while True:
        changed.clear()
        report_claims(root)
        changed.wait(interval)


class Hcom:
    def __init__(self, store):
        self.store = store

    def _run(self, args):
        try:
            return subprocess.run(command('VM_HCOM', 'hcom') + args, capture_output=True,
                                  text=True, timeout=30)
        except (OSError, subprocess.TimeoutExpired) as exc:
            return subprocess.CompletedProcess(args, 1, '', str(exc))

    def send(self, name, text):
        """Send a message, after the vm lock is released when this process holds it."""
        self.store.after_unlock(lambda: self._run(
            ['send', f'@{name}', '--from', 'vm', '--intent', 'inform', '--', text]))

    def agents(self):
        """Agents alive on HCOM (their list entries); None when hcom could not be asked."""
        result = self._run(['list', '--json'])
        if result.returncode != 0:
            return None
        try:
            agents = json.loads(result.stdout)
        except ValueError:
            return None
        return [a for a in agents if isinstance(a, dict) and a.get('status') != 'inactive']

    def present(self):
        """Names of agents alive on HCOM; None when hcom could not be asked."""
        agents = self.agents()
        if agents is None:
            return None
        names = set()
        for agent in agents:
            names.update(n for n in (agent.get('name'), agent.get('base_name')) if n)
        return names

    def orchestrator(self, name):
        """The orchestrator of agent `name`: LAT tags an agent `<orchestrator>-<role>`, so the
        tag's first word, when that agent is alive and is not `name` itself; else None."""
        agents = self.agents() or []
        tag = next((a.get('tag') for a in agents if name in (a.get('name'), a.get('base_name'))),
                   None)
        head = (tag or '').split('-', 1)[0]
        alive = {a.get('name') for a in agents}
        return head if head and head != name and head in alive else None


def pick_cores(total, taken, count):
    """The `count` lowest core numbers below `total` that are not in `taken`, or None when
    there are not that many free ones."""
    free = [core for core in range(total) if core not in taken]
    return free[:count] if len(free) >= count else None


def free_disk_gb(path):
    """Free disk in G on the file system holding `path` (VM_DISK_FREE_GB for tests)."""
    given = os.environ.get('VM_DISK_FREE_GB')
    if given:
        return float(given)
    root = ROOT['path']
    if root is not None and temporary(root) and os.environ.get('VM_REAL_HOST') != '1':
        raise Refused(f'VM_DISK_FREE_GB 沒設定，且資料根目錄 {root} 在暫存資料夾；測試請給假的剩餘硬碟量。')
    return shutil.disk_usage(path).free / GIB


# ---------------------------------------------------------------- Android emulators

def emulator_avd(argv):
    """The AVD name an emulator process runs, or None when argv is not an Android emulator.
    Only the SDK's `emulator` launcher or its `qemu-system-*` engine given an AVD (`-avd NAME`,
    `-avd=NAME`, or the launcher's first argument `@NAME`) counts, so Docker VMs' qemu (no AVD) and other programs are never matched."""
    if not argv:
        return None
    program = os.path.basename(argv[0])
    if program != 'emulator' and not program.startswith('qemu-system-'):
        return None
    if program == 'emulator' and len(argv) > 1 and argv[1].startswith('@') and len(argv[1]) > 1:
        return argv[1][1:]
    for i, word in enumerate(argv[1:], 1):
        if word == '-avd' and i + 1 < len(argv):
            return argv[i + 1]
        if word.startswith('-avd=') and len(word) > len('-avd='):
            return word[len('-avd='):]
    return None


def emulator_port(argv):
    """The console port in an emulator's arguments (`-port N` or `-ports N,M`), or None."""
    for i, word in enumerate(argv[:-1]):
        if word in ('-port', '-ports'):
            first = argv[i + 1].split(',')[0]
            return int(first) if first.isdigit() else None
    return None


def ram_gb(config):
    """hw.ramSize of an AVD config.ini in G ('2G', '3072M', '2048' meaning MB), or None."""
    try:
        text = Path(config).read_text(errors='replace')
    except OSError:
        return None
    for line in text.splitlines():
        key, _, value = line.partition('=')
        if key.strip() != 'hw.ramSize':
            continue
        match = re.fullmatch(r'\s*(\d+(?:\.\d+)?)\s*([GgMm]?)[Bb]?\s*', value)
        if not match:
            return None
        number = float(match.group(1))
        return number if match.group(2).lower() == 'g' else number / 1024
    return None


def config_value(config, wanted):
    try:
        for line in Path(config).read_text(errors='replace').splitlines():
            key, _, value = line.partition('=')
            if key.strip() == wanted:
                return value.strip()
    except OSError:
        pass
    return None


def path_list(var):
    value = os.environ.get(var)
    return None if value is None else [Path(p).expanduser() for p in value.split(':') if p]


def sdk_roots():
    """Android SDK roots that have an emulator, in search order."""
    given = path_list('VM_ANDROID_SDKS')
    if given is None:
        home = Path.home()
        given = [Path(p) for p in (os.environ.get('ANDROID_HOME'),
                                   os.environ.get('ANDROID_SDK_ROOT')) if p]
        given += [home / 'Android/Sdk', home / 'Android/sdk', home / 'android-sdk']
    roots = []
    for root in given:
        if (root / 'emulator/emulator').exists() and root not in roots:
            roots.append(root)
    return roots


def avd_dirs():
    """Folders that hold AVDs (`<name>.ini` + `<name>.avd/`), in search order: $ANDROID_AVD_HOME,
    ~/.android/avd, each SDK root's avd/, then ~/Android/*avd* (custom ANDROID_AVD_HOME folders)."""
    given = path_list('VM_ANDROID_AVD_DIRS')
    if given is None:
        home = Path.home()
        given = [Path(p) for p in (os.environ.get('ANDROID_AVD_HOME'),) if p]
        given += [home / '.android/avd', *(r / 'avd' for r in sdk_roots())]
        given += [Path(p) for p in sorted(glob.glob(str(home / 'Android/*avd*')))]
    dirs = []
    for folder in given:
        if folder.is_dir() and folder.resolve() not in [d.resolve() for d in dirs]:
            dirs.append(folder)
    return dirs


class ServerError(Exception):
    """A lease's adb server could not be started."""


class ConsoleError(Exception):
    """The emulator console could not be reached or refused a command."""


def console_kill(port, avd):
    """In one session with the emulator console on 127.0.0.1:`port` (telnet protocol,
    authenticated with ~/.emulator_console_auth_token): ask its AVD name and send `kill` only
    when the name is `avd`, so the check and the kill cannot be split. The name it gave.
    Never goes through adb."""
    try:
        with socket.create_connection(('127.0.0.1', port), timeout=CONSOLE_TIMEOUT_SECONDS) as conn:
            reader = conn.makefile('rb')

            def reply(closing=False):
                lines = []
                while True:
                    raw = reader.readline()
                    if not raw:
                        if closing:
                            return '\n'.join(lines)
                        raise ConsoleError(f'主控台 {port} 中斷連線')
                    text = raw.decode(errors='replace').rstrip('\r\n')
                    if text == 'OK' or text.startswith('OK:'):
                        return '\n'.join(lines)
                    if text.startswith('KO'):
                        raise ConsoleError(f'主控台 {port} 回覆 {text}')
                    lines.append(text)

            if 'Authentication required' in reply():
                token = (Path.home() / '.emulator_console_auth_token').read_text().strip()
                conn.sendall(f'auth {token}\n'.encode())
                reply()
            conn.sendall(b'avd name\n')
            name = reply().strip()
            if name == avd:
                conn.sendall(b'kill\n')
                reply(closing=True)
            return name
    except OSError as exc:
        raise ConsoleError(f'連不上主控台 {port}：{exc}') from exc


def adb_vars(lease):
    """The variables every adb call vm makes for `lease`, and its emulator, run with: the
    lease's server port, no USB, no mDNS, no emulator scan, and the lease mark (ADB_DROPPED_VARS
    are removed). A server the adb client starts on its own inherits all of it."""
    return {**ADB_ISOLATION, 'ANDROID_ADB_SERVER_PORT': str(lease['adb_port']),
            ADB_MARK: lease['lease_id']}


def adb_env(lease):
    """The whole environment of an adb call on this controller for `lease` (see adb_vars)."""
    env = {k: v for k, v in os.environ.items() if k not in ADB_DROPPED_VARS}
    env.update(adb_vars(lease))
    return env


# Small shell scripts vm runs on another host for its emulators, each as
# `sh -c <script> <name> <arguments...>` (the console one with bash, for /dev/tcp).
PROC_MARK_NAME = 'vm-proc-mark'
PROC_MARK_SCRIPT = r'''pid=$1
owner=$(stat -c %u "/proc/$pid" 2>/dev/null) || exit 1
echo "me=$(id -u)"
echo "uid=$owner"
tr '\0' '\n' < "/proc/$pid/environ" 2>/dev/null | grep -m1 '^VM_ADB_LEASE=' || true
'''
EMULATOR_START_NAME = 'vm-emulator-start'
EMULATOR_START_SCRIPT = r'''log=$1
shift
mkdir -p "${log%/*}" || exit 1
nohup setsid "$@" > "$log" 2>&1 < /dev/null &
echo $!
'''
CONSOLE_NAME = 'vm-console'
CONSOLE_SCRIPT = r'''port=$1 avd=$2
{ exec 3<>"/dev/tcp/127.0.0.1/$port"; } 2>/dev/null || { echo "連不上主控台 $port" >&2; exit 3; }
reply() {
  out=''
  while IFS= read -r -t 5 line <&3; do
    line=${line%$'\r'}
    case $line in
      OK|OK:*) printf '%s' "$out"; return 0 ;;
      KO*) echo "主控台 $port 回覆 $line" >&2; return 1 ;;
    esac
    out="$out$line"$'\n'
  done
  return 2
}
banner=$(reply) || { echo "主控台 $port 中斷連線" >&2; exit 4; }
case $banner in
  *"Authentication required"*)
    printf 'auth %s\n' "$(cat "$HOME/.emulator_console_auth_token")" >&3
    reply > /dev/null || exit 5 ;;
esac
printf 'avd name\n' >&3
name=$(reply) || { echo "主控台 $port 中斷連線" >&2; exit 6; }
name=${name%%$'\n'*}
printf '%s\n' "$name"
if [ "$name" = "$avd" ]; then printf 'kill\n' >&3; reply > /dev/null; fi
exit 0
'''
AVD_SCAN_NAME = 'vm-avd-scan'
AVD_SCAN_SCRIPT = r'''root=$1 sdk=$2
for d in "$root/avd" "$HOME/.android/avd" ${sdk:+"$sdk/avd"}; do
  [ -d "$d" ] || continue
  for ini in "$d"/*.ini; do
    [ -f "$ini" ] || continue
    name=${ini##*/}
    name=${name%.ini}
    if [ -d "$d/$name.avd" ] || grep -q '^path=' "$ini"; then
      printf '%s\t%s\n' "$name" "$(cd "$d" && pwd -P)"
    fi
  done
done
'''
AVD_CREATE_NAME = 'vm-avd-create'
AVD_CREATE_SCRIPT = r'''sdk=$1 java=$2 home=$3 name=$4 image=$5 device=$6 ram=$7 cores=$8 disk=$9
img=$(printf '%s' "$image" | tr ';' '/')
[ -d "$sdk/$img" ] || { echo "主機上沒有系統映像 $image（$sdk/$img），先用 sdkmanager 安裝" >&2; exit 3; }
[ -x "$java/bin/java" ] || { echo "主機上沒有 $java/bin/java" >&2; exit 3; }
if [ -e "$home/$name.ini" ] || [ -e "$home/$name.avd" ]; then
  echo "$home/$name.ini 或 $name.avd 已經存在" >&2; exit 4
fi
mkdir -p "$home" || exit 1
undo() { rm -rf -- "$home/$name.avd" "$home/$name.ini"; exit "$1"; }
export JAVA_HOME="$java" ANDROID_HOME="$sdk" ANDROID_SDK_ROOT="$sdk" ANDROID_AVD_HOME="$home"
echo no | "$sdk/cmdline-tools/latest/bin/avdmanager" create avd -n "$name" -k "$image" \
  -d "$device" -p "$home/$name.avd" || undo 5
cfg=$home/$name.avd/config.ini
[ -f "$cfg" ] || { echo "avdmanager 沒有產生 $cfg" >&2; undo 6; }
grep -v -e '^hw\.ramSize[ =]' -e '^hw\.cpu\.ncore[ =]' -e '^disk\.dataPartition\.size[ =]' \
  "$cfg" > "$cfg.vm"
printf 'hw.ramSize=%s\nhw.cpu.ncore=%s\ndisk.dataPartition.size=%s\n' "$ram" "$cores" "$disk" \
  >> "$cfg.vm" || undo 7
mv -- "$cfg.vm" "$cfg" || undo 7
echo ok
'''
MKTEMP_NAME = 'vm-mktemp'
MKTEMP_SCRIPT = 'mkdir -p "$1" && mktemp -d "$1/XXXXXXXX"'
PUT_NAME = 'vm-put'
PUT_SCRIPT = 'mkdir -p "$1" && tar -xf - -C "$1"'
GET_NAME = 'vm-get'
GET_SCRIPT = 'cd "$1" && tar -cf - -- "$2"'


def per_lease_server(lease):
    """True for a lease made under the per-lease adb server rules (it has a lease id)."""
    return bool(lease and lease.get('lease_id') and lease.get('adb_port'))


def device_table(text):
    """{serial: (state, transport id or None)} of an `adb devices -l` listing, any state."""
    found = {}
    for line in text.splitlines():
        words = line.split()
        if words and not line.startswith(('List of', '*')):
            tid = next((w.split(':', 1)[1] for w in words if w.startswith('transport_id:')), '')
            found[words[0]] = (words[1] if len(words) > 1 else '',
                               int(tid) if tid.isdigit() else None)
    return found


class Android:
    """The Android emulators and per-lease adb servers of one host: find AVDs, list processes,
    start and stop emulators and servers. With no `host` (or the local one) everything runs on
    this controller exactly as before hosts existed: every outside program (ps, ss, adb, kill,
    taskset, emulator, console) is replaceable through VM_* variables and process details come
    from VM_PROC. With another host every call goes through Host.run on that host: the same
    programs there (adb, emulator and avdmanager from its Android SDK), process details and the
    emulator console through small shell scripts. HostError (HostDown) then means nothing is
    known about that host."""
    last_route = None  # what ended the emulator in the last stop() (STOP_ROUTES)

    def __init__(self, host=None):
        self.host = host if host is not None and not host.local else None

    def _run(self, var, default, args, timeout=30, extra=None, drop=()):
        """`default args` (VM_* `var` here): `extra` variables set and `drop` removed."""
        if self.host is not None:
            return self.host.run(var, default, args, timeout=timeout, env=extra, unset=drop)
        env = None
        if extra is not None or drop:
            env = {k: v for k, v in os.environ.items() if k not in drop}
            env.update(extra or {})
        try:
            return subprocess.run(command(var, default) + args, capture_output=True, text=True,
                                  timeout=timeout, env=env)
        except (OSError, subprocess.TimeoutExpired) as exc:
            return subprocess.CompletedProcess(args, 1, '', str(exc))

    def avds(self, vm_root=None, sdk=None):
        """{AVD name: [folder, ...]} of every AVD in the searched folders. On another host:
        <vm_root>/avd, ~/.android/avd and <sdk>/avd there."""
        if self.host is not None:
            text = self.host.output('sh', ['-c', AVD_SCAN_SCRIPT, AVD_SCAN_NAME, vm_root or '',
                                           sdk or ''])
            found = {}
            for line in text.splitlines():
                name, _, folder = line.partition('\t')
                if AVD_RE.match(name) and folder and folder not in found.get(name, []):
                    found.setdefault(name, []).append(folder)
            return found
        found = {}
        for folder in avd_dirs():
            for ini in sorted(folder.glob('*.ini')):
                if (folder / (ini.stem + '.avd')).is_dir() or config_value(ini, 'path'):
                    found.setdefault(ini.stem, []).append(folder)
        return found

    def find(self, name):
        """{'avd', 'avd_home', 'sdk', 'memory_gb', 'cores'} of a borrowable AVD on this
        controller, or Refused."""
        avds = self.avds()
        homes = avds.get(name)
        if not homes:
            names = '、'.join(sorted(avds)) or '（沒有找到任何模擬器）'
            searched = '、'.join(str(d) for d in avd_dirs()) or '（沒有模擬器資料夾）'
            raise Refused(f'找不到模擬器「{name}」。可借的模擬器：{names}（搜尋 {searched}）。'
                          '用 vm list android 查看，或先用 avdmanager create avd 建立。')
        if len(homes) > 1:
            raise Refused(f'模擬器「{name}」同時在 {"、".join(map(str, homes))}，vm 分不出要開哪一台。'
                          '用 avdmanager move avd -n 改掉其中一台的名稱後再借。')
        home = homes[0]
        folder = Path(config_value(home / f'{name}.ini', 'path') or home / f'{name}.avd')
        config = folder / 'config.ini'
        image = config_value(config, 'image.sysdir.1')
        roots = sdk_roots()
        sdk = next((r for r in roots if image and (r / image).is_dir()), None)
        if sdk is None:
            where = '、'.join(map(str, roots)) or '（主機上沒找到有 emulator 的 SDK）'
            raise Refused(f'模擬器「{name}」的系統映像 {image or "（config.ini 沒寫）"} 不在任何 '
                          f'Android SDK 裡（找過 {where}）。先用 sdkmanager 安裝該映像。')
        ram = ram_gb(config)
        need = ram + ANDROID_OVERHEAD_GB if ram else ANDROID_DEFAULT_GB
        ncore = config_value(config, 'hw.cpu.ncore')
        cores = int(ncore) if ncore and ncore.isdigit() and int(ncore) > 0 else ANDROID_DEFAULT_CORES
        return {'avd': name, 'avd_home': str(home), 'sdk': str(sdk), 'memory_gb': round(need, 2),
                'cores': cores}

    def all_processes(self):
        """[{'pid', 'started', 'argv'}] of every process ('started' in UTC, to the second);
        None when ps failed. A PID plus its start time names one process for good."""
        result = self._run('VM_PS', 'ps', ['-ww', '-eo', 'pid=,lstart=,args='],
                           extra={'LC_ALL': 'C', 'TZ': 'UTC'})
        if result.returncode != 0:
            return None
        found = []
        for line in result.stdout.splitlines():
            words = line.split()
            if len(words) < 7 or not words[0].isdigit():
                continue
            try:
                started = dt.datetime.strptime(' '.join(words[1:6]), '%a %b %d %H:%M:%S %Y')
            except ValueError:
                continue
            found.append({'pid': int(words[0]), 'started': iso(started.replace(tzinfo=UTC)),
                          'argv': words[6:]})
        return found

    def processes(self):
        """[{'pid', 'started', 'avd', 'port'}] of running Android emulator processes; None when
        ps failed."""
        procs = self.all_processes()
        if procs is None:
            return None
        found = []
        for proc in procs:
            avd = emulator_avd(proc['argv'])
            if avd:
                found.append({'pid': proc['pid'], 'started': proc['started'], 'avd': avd,
                              'port': emulator_port(proc['argv'])})
        return found

    def running(self, avd):
        """True or False; None when the process list could not be read."""
        procs = self.processes()
        return None if procs is None else any(p['avd'] == avd for p in procs)

    def listeners(self):
        """{port: [pid, ...]} of listening TCP sockets (pid None when ss cannot see the owner,
        e.g. another user's program); None when ss failed."""
        result = self._run('VM_SS', 'ss', ['-ltnpH'])
        if result.returncode != 0:
            return None
        found = {}
        for line in result.stdout.splitlines():
            words = line.split()
            if len(words) < 4:
                continue
            port = words[3].rsplit(':', 1)[-1]
            if not port.isdigit():
                continue
            pids = [int(p) for p in re.findall(r'pid=(\d+)', line)] or [None]
            found.setdefault(int(port), []).extend(pids)
        return found

    def mark(self, pid):
        """(run by this account, its VM_ADB_LEASE or None) of process `pid`; None when it
        cannot be read."""
        if self.host is None:
            found = process_mark(pid)
            return None if found is None else (found[0] == os.getuid(), found[1])
        result = self.host.run(None, 'sh', ['-c', PROC_MARK_SCRIPT, PROC_MARK_NAME, str(int(pid))])
        if result.returncode:
            return None
        values = {}
        for line in result.stdout.splitlines():
            key, sep, value = line.partition('=')
            if sep:
                values.setdefault(key, value)
        if not values.get('me', '').isdigit() or not values.get('uid', '').isdigit():
            return None
        return values['me'] == values['uid'], values.get(ADB_MARK)

    def owns(self, pid, lease):
        """True when process `pid` belongs to `lease`'s adb server: same user and its
        environment carries VM_ADB_LEASE=<lease id>."""
        if pid is None:
            return False
        mark = self.mark(pid)
        return bool(mark) and mark[0] and mark[1] == lease['lease_id']

    def server(self, lease):
        """What listens on the lease's adb server port: ('ok', pid) for its own server,
        ('gone', None), ('foreign', pids) for a program without the lease's mark, or
        ('unknown', why) when ss failed."""
        found = self.listeners()
        if found is None:
            return 'unknown', 'ss 讀不到正在聽的連線埠'
        pids = found.get(lease['adb_port'], [])
        if not pids:
            return 'gone', None
        if all(self.owns(p, lease) for p in pids) and len(set(pids)) == 1:
            return 'ok', pids[0]
        return 'foreign', [p for p in pids if not self.owns(p, lease)]

    def own_servers(self, lease):
        """[(pid, started)] of this lease's adb server processes: what listens on its port
        with its mark, plus the recorded PID when it still runs with the recorded start time
        and the mark. Programs without the mark are never included. None when unreadable."""
        found = self.listeners()
        procs = self.all_processes()
        if found is None or procs is None:
            return None
        started = {p['pid']: p['started'] for p in procs}
        pids = {p for p in found.get(lease['adb_port'], []) if self.owns(p, lease)}
        recorded = lease.get('adb_pid')
        if recorded in started and started[recorded] == lease.get('adb_started_at') \
                and self.owns(recorded, lease):
            pids.add(recorded)
        return sorted((p, started[p]) for p in pids if p in started)

    def signal(self, signal_name, pid):
        """`kill -TERM|-KILL <pid>`; the CompletedProcess."""
        return self._run('VM_KILL', 'kill', [signal_name, str(pid)])

    def started_at(self, pid):
        return next((p['started'] for p in self.all_processes() or () if p['pid'] == pid), None)

    def adb_program(self, lease):
        """adb here (VM_ADB or `adb`), or the SDK's adb on the other host."""
        return 'adb' if self.host is None else f"{lease['sdk']}/platform-tools/adb"

    def adb(self, lease, args, timeout=ADB_DEVICES_TIMEOUT_SECONDS):
        """Run adb against the lease's own server, with its isolation environment."""
        return self._run('VM_ADB', self.adb_program(lease), ['-P', str(lease['adb_port']), *args],
                         timeout=timeout, extra=adb_vars(lease), drop=ADB_DROPPED_VARS)

    def adb_command(self, lease, args):
        """(argv, environment) that run `adb -P <server port> args` for the lease with its
        output and input left to the caller: here, or over SSH on the other host."""
        words = ['-P', str(lease['adb_port']), *args]
        if self.host is None:
            return command('VM_ADB', 'adb') + words, adb_env(lease)
        return self.host.argv(self.adb_program(lease), words, adb_vars(lease),
                              ADB_DROPPED_VARS), None

    def start_server(self, lease):
        """Start the lease's adb server; (pid, started) once it listens. ServerError else."""
        result = self.adb(lease, ['start-server'], timeout=ADB_SERVER_WAIT_SECONDS + 20)
        if result.returncode:
            raise ServerError(f'adb 服務開不起來：{(result.stderr or result.stdout).strip()[-300:]}')
        deadline = time.monotonic() + ADB_SERVER_WAIT_SECONDS
        while True:
            state, pid = self.server(lease)
            if state == 'ok':
                return pid, self.started_at(pid)
            if state != 'gone' or time.monotonic() >= deadline:
                raise ServerError(f'adb 服務沒有出現在連線埠 {lease["adb_port"]}（{state}）')
            time.sleep(0.2)

    def device_states(self, lease):
        """{serial: (state, transport id)} the lease's server lists; None when unreadable."""
        result = self.adb(lease, ['devices', '-l'])
        return None if result.returncode else device_table(result.stdout)

    def devices(self, lease):
        """Serials the lease's server lists; None when the list could not be read."""
        states = self.device_states(lease)
        return None if states is None else set(states)

    def stop_server(self, lease):
        """SIGTERM, then SIGKILL, this lease's own adb server processes; each signal goes to a
        PID whose start time and mark were read right before it. Never `kill-server`, never
        another program on the port. None once none is left, else the reason."""
        notes = []
        for signal_name in ('-TERM', '-KILL'):
            mine = self.own_servers(lease)
            if mine is None:
                return '讀不到程式或連線埠清單，無法確認 adb 服務是否已關' + \
                    (f'；{"；".join(notes)}' if notes else '')
            if not mine:
                return None
            for pid, _ in mine:
                result = self._run('VM_KILL', 'kill', [signal_name, str(pid)])
                if result.returncode:
                    notes.append(f'kill {signal_name} {pid} 失敗：'
                                 f'{(result.stderr or result.stdout).strip()}')
            deadline = time.monotonic() + 5
            while (self.own_servers(lease) or []) and time.monotonic() < deadline:
                time.sleep(0.2)
        left = self.own_servers(lease)
        if left == []:
            return None
        return f'adb 服務（pid {"、".join(str(p) for p, _ in left or []) or "?"}）結束不了' + \
            (f'；{"；".join(notes)}' if notes else '')

    def console_kill(self, port, avd):
        """The AVD name the console on `port` gave; `kill` went in the same session only when
        it is `avd`. ConsoleError when the console cannot be reached or refuses. On another
        host the session runs there (its 127.0.0.1 and its console token)."""
        if self.host is not None:
            result = self.host.run(None, 'bash', ['-c', CONSOLE_SCRIPT, CONSOLE_NAME, str(port),
                                                  avd], timeout=CONSOLE_TIMEOUT_SECONDS * 3)
            if result.returncode:
                raise ConsoleError(f'主控台 {port}：{(result.stderr or result.stdout).strip()}')
            return (result.stdout.splitlines() or [''])[0].strip()
        try:
            program = os.environ.get('VM_CONSOLE')
            if not program:
                refuse_real_host('VM_CONSOLE', '模擬器主控台')
                return console_kill(port, avd)
        except RealHostBlocked as exc:
            raise ConsoleError(str(exc)) from exc
        try:
            result = subprocess.run(shlex.split(program) + [str(port), avd], capture_output=True,
                                    text=True, timeout=CONSOLE_TIMEOUT_SECONDS * 3)
        except (OSError, subprocess.TimeoutExpired) as exc:
            raise ConsoleError(f'連不上主控台 {port}：{exc}') from exc
        if result.returncode:
            raise ConsoleError(f'主控台 {port}：{(result.stderr or result.stdout).strip()}')
        return (result.stdout.splitlines() or [''])[0].strip()

    def log_tail(self, path, lines=3):
        if self.host is None:
            return log_tail(path, lines)
        try:
            result = self.host.run(None, 'tail', ['-n', str(lines), '--', str(path)])
        except HostError:
            return ''
        text = result.stdout.strip().splitlines() if result.returncode == 0 else []
        return ' / '.join(text[-lines:])[-400:]

    def start(self, info, port, extra, log_path, env_extra=None, cores=None):
        """Start the AVD without a window on `port`, pinned to `cores` (a cpuset text) when
        given; None once its process runs, else the reason. `env_extra` (here: the whole
        environment) carries the lease's adb isolation."""
        if self.host is not None:
            return self._start_there(info, port, extra, log_path, env_extra, cores)
        sdk = Path(info['sdk'])
        args = ['-avd', info['avd'], '-port', str(port), *ANDROID_BOOT_ARGS, *extra]
        env = {**(env_extra or os.environ), 'ANDROID_HOME': str(sdk),
               'ANDROID_SDK_ROOT': str(sdk), 'ANDROID_AVD_HOME': info['avd_home']}
        log_path.parent.mkdir(parents=True, exist_ok=True)
        try:
            program = command('VM_EMULATOR', shlex.quote(str(sdk / 'emulator/emulator')))
            if cores:
                program = command('VM_TASKSET', 'taskset') + ['-c', cores, *program]
            with open(log_path, 'w') as log:
                child = subprocess.Popen(program + args, env=env, stdin=subprocess.DEVNULL,
                                         stdout=log, stderr=subprocess.STDOUT,
                                         start_new_session=True)
        except OSError as exc:
            return f'無法執行模擬器程式：{exc}'
        wait = start_wait()
        deadline = time.monotonic() + wait
        while True:
            code = child.poll()
            if self.running(info['avd']):
                return self._settled(info['avd'], log_path)
            if code is not None and self.running(info['avd']):
                return self._settled(info['avd'], log_path)  # the launcher handed over
            if code is not None or time.monotonic() >= deadline:
                if code is None:
                    child.kill()
                    child.wait()
                tail = log_tail(log_path)
                what = f'模擬器程式結束（exit {code}）' if code is not None else \
                    f'{wait:g} 秒內沒看到模擬器程式'
                return what + (f'：{tail}' if tail else '')
            time.sleep(0.2)

    def _start_there(self, info, port, extra, log_path, env_extra, cores):
        """start() on the other host: the emulator is started there detached (nohup setsid),
        its output in `log_path` there, and followed through that host's process list."""
        sdk = info['sdk']
        words = ['env', *(w for name in ADB_DROPPED_VARS for w in ('-u', name)),
                 *(f'{k}={v}' for k, v in {**(env_extra or {}), 'ANDROID_HOME': sdk,
                                           'ANDROID_SDK_ROOT': sdk,
                                           'ANDROID_AVD_HOME': info['avd_home']}.items()),
                 f'{sdk}/emulator/emulator', '-avd', info['avd'], '-port', str(port),
                 *ANDROID_BOOT_ARGS, *extra]
        if cores:
            words = ['taskset', '-c', cores, *words]
        result = self.host.run(None, 'sh', ['-c', EMULATOR_START_SCRIPT, EMULATOR_START_NAME,
                                            str(log_path), *words])
        if result.returncode:
            return (f'無法在主機 {self.host.name} 上執行模擬器程式：'
                    f'{(result.stderr or result.stdout).strip()[-300:]}')
        launcher = result.stdout.strip()
        launcher = int(launcher) if launcher.isdigit() else None
        wait = start_wait()
        deadline = time.monotonic() + wait
        while True:
            procs = self.all_processes()
            if procs is not None:
                if any(emulator_avd(p['argv']) == info['avd'] for p in procs):
                    return self._settled(info['avd'], log_path)
                if launcher is not None and not any(p['pid'] == launcher for p in procs):
                    tail = self.log_tail(log_path)
                    return '模擬器程式結束' + (f'：{tail}' if tail else '')
            if time.monotonic() >= deadline:
                tail = self.log_tail(log_path)
                return f'{wait:g} 秒內沒看到模擬器程式' + (f'：{tail}' if tail else '')
            time.sleep(0.5)

    def _settled(self, avd, log_path):
        """None when the emulator still runs after the settle time, else why it died: a
        broken image or busy KVM shows up as an engine that exits right after it starts."""
        settle = float(os.environ.get('VM_ANDROID_SETTLE') or ANDROID_SETTLE_SECONDS)
        deadline = time.monotonic() + settle
        while True:
            if self.running(avd) is False:  # a failed ps proves nothing either way
                tail = self.log_tail(log_path)
                return '模擬器啟動後隨即結束' + (f'：{tail}' if tail else '')
            if time.monotonic() >= deadline:
                return None
            time.sleep(0.5)

    def stop(self, avd):
        """Stop this AVD's emulator without any adb server. The processes to stop are the
        ones with this AVD name on their command line, each pinned by PID plus start time at
        the first read; a later process of the same AVD is not one of them. When their command
        line has a console port, one console session asks the AVD name and sends `kill` only
        when it matches; otherwise (no port, another emulator now on that port, console
        unreachable) the pinned processes get SIGTERM, then SIGKILL, each after a fresh read
        confirms PID, start time and AVD. None once none of them is left; `last_route` then
        says what ended them (STOP_ROUTES)."""
        wait = float(os.environ.get('VM_ANDROID_STOP_WAIT') or STOP_GRACE_SECONDS)
        notes = []
        self.last_route = None
        procs = self.processes()
        if procs is None:
            return '讀不到程式清單（ps 失敗），無法確認模擬器是否已關'
        pinned = {(p['pid'], p['started']) for p in procs if p['avd'] == avd}
        if not pinned:
            self.last_route = 'not-running'
            return None
        sent = None  # the last thing sent: 'console-kill' or 'sigterm'
        ports = {p['port'] for p in procs if p['avd'] == avd and p['port']}
        if len(ports) == 1:
            port = ports.pop()
            try:
                name = self.console_kill(port, avd)
                if name == avd:
                    sent = 'console-kill'
                    if self._gone(pinned, wait):
                        self.last_route = sent
                        return None
                else:
                    notes.append(f'主控台 {port} 回報的模擬器是「{name}」，不是 {avd}，沒有送 kill')
            except ConsoleError as exc:
                notes.append(str(exc))
        for signal_name, seconds in (('-TERM', min(wait, ANDROID_TERM_WAIT_SECONDS)),
                                     ('-KILL', min(wait, 5))):
            procs = self.processes()  # confirm right before signalling
            if procs is None:
                return '讀不到程式清單（ps 失敗），無法確認模擬器是否已關' + \
                    (f'；{"；".join(notes)}' if notes else '')
            mine = [p for p in procs if p['avd'] == avd and (p['pid'], p['started']) in pinned]
            if not mine:  # it ended late, after what was sent last (or by itself)
                self.last_route = sent or 'not-running'
                return None
            delivered = False
            for proc in mine:
                result = self._run('VM_KILL', 'kill', [signal_name, str(proc['pid'])])
                if result.returncode:
                    notes.append(f'kill {signal_name} {proc["pid"]} 失敗：'
                                 f'{(result.stderr or result.stdout).strip()}')
                else:
                    delivered = True
            if delivered:
                sent = 'sigterm' if signal_name == '-TERM' else 'sigkill'
            if self._gone(pinned, seconds):
                self.last_route = sent
                return None
        left = [str(p['pid']) for p in self.processes() or []
                if (p['pid'], p['started']) in pinned]
        return f'模擬器 {avd} 的程式（pid {"、".join(left) or "?"}）結束不了' + \
            (f'；{"；".join(notes)}' if notes else '')

    def _gone(self, pinned, seconds):
        """True once none of the pinned (PID, start time) processes runs."""
        deadline = time.monotonic() + seconds
        while True:
            procs = self.processes()
            if procs is not None and not any((p['pid'], p['started']) in pinned for p in procs):
                return True
            if time.monotonic() >= deadline:
                return False
            time.sleep(0.2)

    # -------------------------------------------- files for vm adb on the other host

    def make_tmp(self, base):
        """A new empty folder under `base` on the other host; its path."""
        made = self.host.output('sh', ['-c', MKTEMP_SCRIPT, MKTEMP_NAME, base]).strip()
        if not made.startswith(base.rstrip('/') + '/') or '\n' in made:
            raise HostError(f'主機 {self.host.name} 上建不出暫存資料夾（{made[-200:]!r}）')
        return made

    def put(self, local, folder):
        """Copy the file or folder `local` on this controller into `folder` on the other host
        (tar over the shared SSH connection; links followed). None on success, else why."""
        parent, name = os.path.split(os.path.abspath(local))
        argv = self.host.argv('sh', ['-c', PUT_SCRIPT, PUT_NAME, folder])
        tar = subprocess.Popen(['tar', '-C', parent, '-chf', '-', '--', name],
                               stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        try:
            result = subprocess.run(argv, stdin=tar.stdout, capture_output=True)
        finally:
            tar.stdout.close()
            tar_err = tar.stderr.read().decode(errors='replace')
            tar.stderr.close()
            tar.wait()
        self.host.unreachable(result)
        if tar.returncode:
            return f'打包 {local} 失敗：{tar_err.strip()[-300:]}'
        if result.returncode:
            return (f'把 {local} 傳到主機 {self.host.name} 失敗：'
                    f'{result.stderr.decode(errors="replace").strip()[-300:]}')
        return None

    def get(self, folder, name, dest):
        """Copy `name` from `folder` on the other host into the folder `dest` on this
        controller. None on success, else why."""
        argv = self.host.argv('sh', ['-c', GET_SCRIPT, GET_NAME, folder, name])
        ssh = subprocess.Popen(argv, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                               stdin=subprocess.DEVNULL)
        try:
            tar = subprocess.run(['tar', '-xf', '-', '-C', dest], stdin=ssh.stdout,
                                 capture_output=True)
        finally:
            ssh.stdout.close()
            ssh_err = ssh.stderr.read()
            ssh.stderr.close()
            ssh.wait()
        self.host.unreachable(subprocess.CompletedProcess(argv, ssh.returncode, b'', ssh_err))
        if ssh.returncode:
            return (f'從主機 {self.host.name} 取回 {name} 失敗：'
                    f'{ssh_err.decode(errors="replace").strip()[-300:]}')
        if tar.returncode:
            return f'在 {dest} 解開取回的檔案失敗：{tar.stderr.decode(errors="replace").strip()[-300:]}'
        return None

    def remove(self, path):
        """Delete a folder vm made on the other host; None on success, else why."""
        try:
            result = self.host.run(None, 'rm', ['-rf', '--', path])
        except HostError as exc:
            return str(exc)
        return None if result.returncode == 0 else (result.stderr or result.stdout).strip()


def log_tail(path, lines=3):
    try:
        text = Path(path).read_text(errors='replace').strip().splitlines()
    except OSError:
        return ''
    return ' / '.join(text[-lines:])[-400:]


class DockerUnit:
    """A listed Docker machine, seen through the calls the shared rules need; `docker` is the
    docker of the machine's host."""
    kind = 'docker'

    def __init__(self, machine, docker):
        self.machine, self.docker = machine, docker
        self.memory_gb = float(machine['memory_gb'])
        self.host = machine_host(machine)

    def running(self):
        return self.docker.running(self.machine['container'])

    def cores(self):
        """(pinned core numbers, cores counted without numbers): the cpuset, else --cpus."""
        _, pinned = machine_cpuset(self.docker, self.machine)
        if pinned:
            return pinned, 0
        return set(), machine_cores(self.machine.get('create') or {}) or 0

    def stop(self):
        return self.docker.stop(self.machine['container'])


class AndroidUnit:
    """One AVD's emulator and its lease's adb server; `lease` is None for an emulator running
    without a lease."""
    kind = ANDROID
    route = None  # what ended the emulator in the last stop() (STOP_ROUTES)

    def __init__(self, avd, lease, android, tmp=None):
        self.avd, self.lease, self.android = avd, lease, android
        self.memory_gb = float((lease or {}).get('memory_gb') or ANDROID_DEFAULT_GB)
        self.host = lease_host(lease)
        self.tmp = tmp  # on another host: the lease's vm adb files folder, removed on stop

    def cores(self):
        """(core numbers the lease pinned the emulator to, 0); unpinned emulators count none."""
        return cpu_set((self.lease or {}).get('cores') or ''), 0

    def running(self):
        """True while the emulator or the lease's own adb server runs; None when unreadable."""
        emulator = self.android.running(self.avd)
        if emulator is not False or not per_lease_server(self.lease):
            return emulator
        servers = self.android.own_servers(self.lease)
        return None if servers is None else bool(servers)

    def stop(self):
        """The emulator first (console, then signals), then the lease's own adb server; no
        step needs an adb server, so a dead server never blocks it. `route` says what ended
        the emulator."""
        error = self.android.stop(self.avd)
        self.route = getattr(self.android, 'last_route', None)
        if error is None and per_lease_server(self.lease):
            error = self.android.stop_server(self.lease)
        if error is None and self.tmp:
            self.android.remove(self.tmp)  # leftovers of an interrupted vm adb; best effort
        return error


# ---------------------------------------------------------------- shared rules

def caller(human):
    """The borrower name of whoever runs this command."""
    if human:
        return HUMAN
    name = os.environ.get('HCOM_INSTANCE_NAME', '').strip()
    if not name:
        raise Refused('找不到 HCOM 實例名稱（HCOM_INSTANCE_NAME）。Agent 要在 HCOM 下執行 vm；'
                      '借用者一律取自 HCOM，不能自己指定。')
    return name


def is_android(key):
    return key.startswith(ANDROID_PREFIX)


def avd_of(key):
    return key[len(ANDROID_PREFIX):]


def target(machine, avd):
    """The lease key a command names: a machine name, or `android:<AVD>` for
    `android --avd <AVD>` (also accepted written as `android:<AVD>`)."""
    if machine == ANDROID or is_android(machine):
        name = avd if machine == ANDROID else avd_of(machine)
        if machine != ANDROID and avd and avd != name:
            raise Refused(f'{machine} 與 --avd {avd} 指的不是同一台。只用其中一種寫法。')
        if not name:
            raise Refused('Android 模擬器要用 --avd 指定名稱，例如 vm borrow android "<用途>" '
                          '--avd <名稱>；vm list android 列出可借的模擬器。')
        if not AVD_RE.match(name):
            raise Refused(f'模擬器名稱「{name}」不合規則（英數字、點、底線、連字號）。'
                          '用 vm list android 查看正確名稱。')
        return ANDROID_PREFIX + name
    if avd:
        raise Refused(f'--avd 只用在 Android 模擬器：vm borrow android "<用途>" --avd {avd}。')
    return machine


def rebuild_hint(name, machine):
    """What to do about a listed machine whose container does not exist."""
    host = machine_host(machine)
    if host != LOCAL:
        return (f'它在主機 {host} 上：借用者用 vm create {name} 由 vm 在那台建立容器（只建立不開機），'
                f'再 vm start {name}；不要自己到 {host} 執行 create.sh。')
    return (f'照 ~/vm/{machine.get("folder", name)}/create.sh 的 docker create 指令重建容器'
            f'（只建立不開機，不要用 docker run），再 vm start {name}。')


def borrow_hint(key):
    if is_android(key):
        return f'vm borrow android "<用途>" --avd {avd_of(key)}'
    return f'vm borrow {key} <用途>'


def command_name(key):
    """How a command names the machine, e.g. `win` or `android --avd pixel`."""
    return f'android --avd {avd_of(key)}' if is_android(key) else key


def machine_or_refuse(machines, name):
    if name not in machines:
        names = '、'.join(sorted(machines)) or '（清單是空的）'
        raise Refused(f'「{name}」不在機器清單上。可用的機器：{names}。'
                      '新機器先用 vm add 登記；Android 模擬器用 vm borrow android "<用途>" '
                      '--avd <名稱>。')
    return machines[name]


def describe(lease):
    return (f"{lease['borrower']} 借用中，用途：{lease['purpose']}，"
            f"到期 {taipei(parse(lease['expires_at']))}")


def own_lease(leases, name, who):
    lease = leases.get(name)
    if not lease:
        raise Refused(f'{name} 目前沒有人借用。要用請先 {borrow_hint(name)}。')
    if lease['borrower'] != who:
        raise Refused(f'{name} 由 {describe(lease)}。只有借用者能延長、開機或歸還；'
                      '請等它歸還或到期（vm list 查看），或改借其他機器。')
    return lease


def free_or_refuse(leases, name, who):
    """Refuse when `name` already has a lease."""
    lease = leases.get(name)
    if not lease:
        return
    if lease['borrower'] == who:
        what = command_name(name)
        raise Refused(f'你已經借了 {name}（到期 {taipei(parse(lease["expires_at"]))}）。'
                      f'要更久用 vm extend {what}，沒在執行用 vm start {what}。')
    raise Refused(f'{name} 由 {describe(lease)}。請等它歸還或到期，'
                  '或改借其他機器（vm list）。')


def hours_or_refuse(hours):
    if hours is None:
        return DEFAULT_HOURS
    if not 0 < hours <= MAX_HOURS:
        raise Refused(f'時間要大於 0、最多 {MAX_HOURS:g} 小時，收到 {hours:g}。'
                      f'改用 --hours 1 到 {MAX_HOURS:g} 之間的值，之後需要再 vm extend。')
    return hours


def docker_only(emulator_args):
    if emulator_args:
        raise Refused('--emulator-args 只用在 Android 模擬器。拿掉後再試。')


def emulator_args_or_refuse(text):
    """Extra emulator arguments from --emulator-args; vm sets the AVD, port and window."""
    words = shlex.split(text or '')
    bad = [w for w in words if w.split('=', 1)[0] in ANDROID_RESERVED_ARGS or w.startswith('@')]
    if bad:
        raise Refused(f'--emulator-args 不能含 {"、".join(bad)}：模擬器名稱、連線埠與無視窗由 vm '
                      '指定。拿掉這些再試。')
    return words


ADB_REFUSED_COMMANDS = {
    'connect': '會連線到網路上的裝置', 'pair': '會配對網路上的裝置',
    'disconnect': '會改動服務的網路連線', 'tcpip': '會讓裝置改聽網路連線',
    'mdns': '會在網路上找裝置', 'kill-server': 'vm 自己管理這筆借用的 adb 服務',
    'start-server': 'vm 自己管理這筆借用的 adb 服務', 'server': 'vm 自己管理這筆借用的 adb 服務',
    'nodaemon': 'vm 自己管理這筆借用的 adb 服務', 'fork-server': 'vm 自己管理這筆借用的 adb 服務'}
ADB_REFUSED_OPTIONS = {
    '-d': '會指向 USB 裝置（手機）', '-e': 'vm 已經指定你的模擬器',
    '-s': 'vm 已經指定你的模擬器名稱', '-P': 'vm 已經指定你的 adb 服務埠',
    '-H': '會改連別台主機的 adb 服務', '-L': '會改連別的 adb 服務',
    '-a': '會讓服務聽在所有網路介面', '--one-device': '會改變服務找裝置的方式'}
ADB_ATTACHED_OPTIONS = ('-s', '-P', '-H', '-L', '-t')  # also written with the value attached
ADB_VALUE_OPTIONS = ('-t',)  # allowed options whose value is the next word


def adb_args_or_refuse(args):
    """Check the adb arguments of `vm adb`: global options before the adb command and the
    command itself; vm adds its own -P and -s."""
    usage = '用法：vm adb android --avd <名稱> -- <adb 參數>，例如 -- install app.apk。'
    if not args:
        raise Refused('沒有 adb 參數。' + usage)
    i = 0
    while i < len(args) and args[i].startswith('-') and args[i] != '-':
        word = args[i]
        bad = next((opt for opt in ADB_REFUSED_OPTIONS if word == opt or word.startswith(opt + '=')
                    or (opt in ADB_ATTACHED_OPTIONS and word.startswith(opt))), None)
        if bad:
            raise Refused(f'vm adb 不接受 {bad}：{ADB_REFUSED_OPTIONS[bad]}。vm 會自動帶上你的服務埠'
                          f'與模擬器名稱，拿掉它再試。{usage}')
        i += 2 if word in ADB_VALUE_OPTIONS else 1
    if i >= len(args):
        raise Refused('缺少 adb 指令。' + usage)
    word = args[i]
    if word in ADB_REFUSED_COMMANDS:
        raise Refused(f'vm adb 不接受 {word}：{ADB_REFUSED_COMMANDS[word]}。要操作手機請使用者'
                      '同意後以 adb -s <手機序號> 直接下；模擬器的服務由 vm 管，不用自己開關。')
    return i


def pull_paths(args):
    """(remote, local) of `pull [-a] [-z ALGO] [-Z] [-q] REMOTE [LOCAL]`; None for several
    remotes."""
    words, i = [], 0
    while i < len(args):
        if args[i] == '-z':
            i += 2
            continue
        if not (args[i].startswith('-') and args[i] != '-'):
            words.append(args[i])
        i += 1
    if len(words) == 1:
        return words[0], '.'
    return tuple(words) if len(words) == 2 else None


def run_teed(argv, env):
    """Run a program with its output passed straight through and also kept: (exit code,
    stdout text, stderr text)."""
    child = subprocess.Popen(argv, env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    kept = {}

    def pump(source, sink, name):
        chunks = []
        for chunk in iter(lambda: source.read1(65536), b''):
            sink.write(chunk)
            sink.flush()
            chunks.append(chunk)
        kept[name] = b''.join(chunks).decode(errors='replace')

    threads = [threading.Thread(target=pump, args=(child.stdout, sys.stdout.buffer, 'out')),
               threading.Thread(target=pump, args=(child.stderr, sys.stderr.buffer, 'err'))]
    for thread in threads:
        thread.start()
    code = child.wait()
    for thread in threads:
        thread.join()
    return code, kept.get('out', ''), kept.get('err', '')


def cpuset_text(cores):
    """A cpuset text of core numbers, ranges joined: [8, 9, 10, 11, 14] -> '8-11,14'."""
    parts, run = [], []
    for core in sorted(cores):
        if run and core == run[-1] + 1:
            run.append(core)
            continue
        if run:
            parts.append(f'{run[0]}-{run[-1]}' if len(run) > 1 else str(run[0]))
        run = [core]
    if run:
        parts.append(f'{run[0]}-{run[-1]}' if len(run) > 1 else str(run[0]))
    return ','.join(parts)


def emulator_cores(extra, default):
    """How many cores an emulator boots with: `-cores N` in its extra arguments, else
    `default` (the AVD's hw.cpu.ncore), else ANDROID_DEFAULT_CORES."""
    for i, word in enumerate(extra or ()):
        value = word.split('=', 1)[1] if word.startswith('-cores=') else \
            (extra[i + 1] if word == '-cores' and i + 1 < len(extra) else None)
        if value is not None:
            if not value.isdigit() or int(value) < 1:
                raise Refused(f'-cores {value} 不是正整數。改成例如 --emulator-args "-cores 2"。')
            return int(value)
    return int(default) if default else ANDROID_DEFAULT_CORES


def lease_host(lease):
    """The host an emulator lease runs on (none recorded: this controller)."""
    return (lease or {}).get('host') or LOCAL


def start_wait():
    return float(os.environ.get('VM_ANDROID_START_WAIT') or ANDROID_START_WAIT_SECONDS)


def caller_session():
    """The session of the agent running this, None when not known. HCOM_TOOL says which client it
    is: one started inside another inherits that one's variable too."""
    var = {'codex': 'CODEX_THREAD_ID', 'claude': 'CLAUDE_CODE_SESSION_ID',
           'antigravity': 'ANTIGRAVITY_CONVERSATION_ID'}.get(os.environ.get('HCOM_TOOL'))
    return var and os.environ.get(var) or None


def new_lease(who, purpose, current, hours, powered_on_at):
    return {'borrower': who, 'human': who == HUMAN, 'purpose': purpose,
            'borrowed_at': iso(current), 'expires_at': iso(current + dt.timedelta(hours=hours)),
            'powered_on_at': powered_on_at, 'warned': False,
            'session_id': None if who == HUMAN else caller_session()}


def lease_identity(lease):
    """What stays the same for as long as it is the same borrowing."""
    return lease['borrower'], lease['borrowed_at']


def android_fields(info, port, extra):
    """The lease fields of an emulator lease, keyed by ANDROID_FIELDS."""
    return {'kind': ANDROID, 'avd': info['avd'], 'avd_home': info['avd_home'],
            'sdk': info['sdk'], 'memory_gb': info['memory_gb'], 'port': port,
            'serial': f'emulator-{port}' if port else None, 'emulator_args': extra}


def preexisting(procs, avd, baseline):
    """True when every process of this AVD was already running at the rollout baseline."""
    pids = {p['pid'] for p in procs or () if p['avd'] == avd}
    return bool(pids) and pids <= set(baseline or ())


def booting(lease, current):
    on = lease.get('powered_on_at')
    return bool(on) and current - parse(on) < BOOT_WINDOW


def machine_cpuset(docker, machine):
    """The cores a listed machine is pinned to: the container's CpusetCpus, or the create
    section's cpuset when the container cannot be read. Empty when unpinned."""
    found = docker.limits(machine['container'])
    text = found[1] if found else (machine.get('create') or {}).get('cpuset', '')
    return text or '', cpu_set(text or '')


def stop_machine(store, unit, name, lease, hcom, reason, release, by):
    """Stop the machine. On success drop the lease when `release`; on failure keep the
    lease, mark it stop-failed, log it and notify the borrower. True when stopped."""
    pending = (store.leases().get(name) or {}).get('stop_failed')
    release = release or bool(pending and pending['release'])  # a failed return still ends
    try:
        error = unit.stop()
    except HostError as exc:  # the host went away mid-way: like any failed stop, kept and retried
        error = str(exc)
    leases = store.leases()
    if error is None:
        if release:
            leases.pop(name, None)
        elif name in leases:
            leases[name].pop('stop_failed', None)
            leases[name]['powered_on_at'] = None
        store.save_leases(leases)
        store.log('stop', name, lease['borrower'] if lease else None, reason, by,
                  route=getattr(unit, 'route', None))
        return True
    store.log('stop-failed', name, lease['borrower'] if lease else None,
              f'{reason}: {error}', by, route=getattr(unit, 'route', None))
    if lease and name in leases:
        current = now()
        failed = leases[name].get('stop_failed') or {'reason': reason, 'release': release}
        failed['error'] = error
        last = failed.get('notified_at')
        if not lease.get('human') and (not last or current - parse(last)
                                       >= STOP_FAILED_NOTIFY_EVERY):
            hcom.send(lease['borrower'], f'vm：{name} 關機失敗（{error}）。借用保留，'
                      '看守程式會每輪重試。')
            failed['notified_at'] = iso(current)
        leases[name]['stop_failed'] = failed
        store.save_leases(leases)
    return False


def env_file_value(root, create, key):
    """The last `key=` value in the create section's env files (the value docker would use
    when no -e sets it), or None. Read like docker reads env files: leading blanks and a BOM
    dropped, `#` lines skipped, the name exactly `key`. A bare `key` line (docker takes the
    value from the caller's environment) is refused. Only that one line is used."""
    found = None
    for rel in create.get('env_files', []):
        try:
            lines = (Path(root) / rel).read_text(errors='replace').splitlines()
        except OSError:
            continue
        for line in lines:
            line = line.lstrip('\ufeff').lstrip()
            if not line or line.startswith('#'):
                continue
            name, eq, value = line.partition('=')
            if name != key and name.strip() == key:
                raise Refused(f'env 檔 {rel} 的「{name}」名稱前後有空白，docker 不收。'
                              f'改成 {key}=<大小>G 再登記。')
            if name == key and not eq:
                raise Refused(f'env 檔 {rel} 的 {key} 沒有寫值（docker 會改用執行時的環境變數）。'
                              f'寫成 {key}=<大小>G 再登記。')
            if eq and name == key:
                found = value
    return found


def image_kind(image):
    """The kind an image's repository name shows (dockurr/windows -> windows,
    sickcodes/docker-osx -> macos), or None. Tags and registries are ignored."""
    repo = image.lower().split('@')[0].rsplit('/', 1)[-1].split(':')[0]
    if repo == 'windows':
        return 'windows'
    if repo in ('docker-osx', 'osx', 'macos'):
        return 'macos'
    return None


def disk_or_refuse(disk_gb, create, kind, root):
    """The machine's disk cap in G from --disk-gb. A Windows machine (dockur/windows, whose
    disk is 64G unless DISK_SIZE says otherwise) must set DISK_SIZE, in -e or an env file, to
    the same size."""
    if disk_gb is None:
        raise Refused('少了 --disk-gb：這台的硬碟上限（G），例如 --disk-gb 100。vm add 用它檢查'
                      '最低／最高資源與主機剩餘硬碟。')
    if not disk_gb > 0:
        raise Refused('--disk-gb 要大於 0（單位 G），例如 --disk-gb 100。')
    size = (create.get('env') or {}).get('DISK_SIZE')
    if size is None:
        size = env_file_value(root, create, 'DISK_SIZE')
    if size is None and kind == 'windows':
        raise Refused(f'docker create 沒有設定 DISK_SIZE（dockur/windows 沒設時硬碟是 64G）。'
                      f'加上 -e DISK_SIZE={disk_gb:g}G，和 --disk-gb 一致後再登記。')
    if size is not None:
        found = memory_bytes(str(size))
        if found is None or found != round(disk_gb * GIB):
            raise Refused(f'docker create 的 DISK_SIZE={size} 和 --disk-gb {disk_gb:g} 不一致。'
                          '兩邊改成同一個大小再登記。')
    return disk_gb


QCOW2_MAGIC = b'QFI\xfb'
IMAGE_TOLERANCE_GB = 0.01  # --disk-gb may differ from the image this much (the hint has 2 decimals)


def image_size(path, image_format):
    """The disk size in bytes of a disk image in the format QEMU opens it with: a qcow2's
    virtual size from its header, a raw image's apparent size. Raises ValueError for other
    formats, a file that is not in the stated format, or one that is not a regular file."""
    info = os.stat(path)
    if not stat.S_ISREG(info.st_mode):
        raise ValueError(f'{path} 不是一般檔案')
    if image_format == 'raw':
        return info.st_size
    if image_format != 'qcow2':
        raise ValueError(f'IMAGE_FORMAT={image_format} 的容量 vm 讀不出來（只讀得懂 qcow2 與 raw）')
    with open(path, 'rb') as handle:
        head = handle.read(32)
    if head[:4] != QCOW2_MAGIC or len(head) < 32:
        raise ValueError(f'{path} 不是 qcow2 檔（Docker-OSX 沒設 IMAGE_FORMAT 時用 qcow2 開啟；'
                         f'raw 映像要加 -e IMAGE_FORMAT=raw）')
    return int.from_bytes(head[24:32], 'big')


def env_value(root, create, key):
    """What docker gives the container for `key`: -e wins over the env files."""
    inline = (create.get('env') or {}).get(key)
    return str(inline) if inline is not None else env_file_value(root, create, key)


def mac_image_path(root, create):
    """The host path of a Docker-OSX machine's disk image: IMAGE_PATH (in the container)
    mapped back through the create section's volumes. Raises ValueError saying why when it
    cannot be resolved."""
    inner = env_value(root, create, 'IMAGE_PATH')
    if not inner:
        raise ValueError('docker create 沒有設定 IMAGE_PATH（磁碟映像在容器內，vm 讀不到大小）')
    inner = os.path.normpath(str(inner))
    best = None
    for host, target in (create.get('volumes') or {}).items():
        target = os.path.normpath(target)
        if inside(inner, target) and (best is None or len(target) > len(best[1])):
            best = (host, target)
    if best is None:
        raise ValueError(f'IMAGE_PATH {inner} 不在任何 -v 掛載的資料夾裡，vm 找不到主機上的檔案')
    rest = os.path.relpath(inner, best[1])
    return Path(root) / best[0] / ('' if rest == '.' else rest)


def mac_disk_or_refuse(disk_gb, create, root, human):
    """A macOS machine's disk cap: the real size of the image IMAGE_PATH points to, which
    must equal --disk-gb. When it cannot be found or read only the user (--human) may go on
    with the declared size."""
    try:
        path = mac_image_path(root, create)
        size = image_size(path, env_value(root, create, 'IMAGE_FORMAT') or 'qcow2')
    except (ValueError, OSError) as exc:
        why = exc.strerror if isinstance(exc, OSError) and exc.strerror else str(exc)
        where = f'（{exc.filename}）' if isinstance(exc, OSError) and exc.filename else ''
        if human:
            return disk_gb
        raise Refused(f'讀不到這台 macOS 的磁碟映像大小：{why}{where}。vm 要用實際大小檢查最高值與主機'
                      f'剩餘硬碟；先把映像放到 IMAGE_PATH 對應的主機路徑再登記，或請使用者本人用 '
                      f'--human 登記。') from None
    if abs(size - disk_gb * GIB) > IMAGE_TOLERANCE_GB * GIB:
        shown = f'{size / GIB:.2f}'.rstrip('0').rstrip('.')
        raise Refused(f'磁碟映像 {path} 實際大小是 {shown}G，和 --disk-gb {disk_gb:g} 不一致。'
                      f'改成 --disk-gb {shown} 再登記。')
    return size / GIB  # the real size for the minimum, maximum and reserve checks


def machine_cores(create):
    """Cores a create section lets the machine use: the pinned cpuset, else --cpus; None
    when neither limits it."""
    pinned = cpu_set(create.get('cpuset') or '')
    if pinned:
        return len(pinned)
    cpus = create.get('cpus')
    return int(-(-cpus // 1)) if cpus else None


def resources_or_refuse(rules, entry, human):
    """Refuse a new machine below its kind's minimum, or above its maximum unless the user
    registers it (--human). Every failing item is named."""
    rule = rules.get(entry['kind']) or {}
    have = {'memory_gb': entry['memory_gb'], 'disk_gb': entry['disk_gb'],
            'cores': machine_cores(entry['create'])}
    low, high, unknown = [], [], []
    for field in RULE_FIELDS:
        value, unit, label = have[field], RULE_UNITS[field], RULE_NAMES[field]
        floor = (rule.get('min') or {}).get(field)
        ceiling = (rule.get('max') or {}).get(field)
        if value is None:
            if floor is not None or ceiling is not None:
                unknown.append(label)
            continue
        if floor is not None and value < floor:
            low.append(f'{label} {value:g}{unit} 低於最低 {floor:g}{unit}')
        if ceiling is not None and value > ceiling:
            high.append(f'{label} {value:g}{unit} 超過最高 {ceiling:g}{unit}')
    kind = entry['kind']
    if unknown:
        raise Refused(f'看不出這台用幾個{"、".join(unknown)}：docker create 要用 --cpuset-cpus '
                      f'固定核心（或 --cpus），vm 才能確認不超過 {kind} 的上限。補上後再登記。')
    if low:
        raise Refused(f'{kind} 機器的資源不夠：{"；".join(low)}。最低值不能免除，'
                      f'調高後再登記（規則在 {MACHINES_FILE} 的 rules.{kind}）。')
    if high and not human:
        raise Refused(f'{kind} 機器的資源太大：{"；".join(high)}。調低後再登記；確實需要'
                      f'超過上限要請使用者本人用 --human 登記（規則在 {MACHINES_FILE} 的 rules.{kind}）。')


class Transfer:
    """The files of one `vm adb install|push|pull` for an emulator on another host. The local
    paths (this controller, relative to the borrower's working folder) are checked before
    anything runs. On the first attempt a new folder under the lease's
    <vm_root>/android/tmp/<lease id>/ there gets the files of install and push, copied once (a
    retry reuses them), and adb there is given those paths; pull writes into that folder and
    `fetch` copies the result back to where adb would have written it here. `cleanup` deletes
    the folder."""

    def __init__(self, word, head, rest):
        self.word, self.head, self.rest = word, list(head), list(rest)
        self.android = self.folder = None
        self.locals, self.mapped = {}, {}  # index in rest -> local path / path there
        self.pull = None  # (index of the local path or None, local folder, name) for pull
        values = ('-z',)
        words, i = [], 0
        while i < len(self.rest):
            if self.rest[i] in values:
                i += 2
                continue
            if not (self.rest[i].startswith('-') and self.rest[i] != '-'):
                words.append(i)
            i += 1
        if word == 'install':  # adb install [options] APK: the APK is always the last word
            last = len(self.rest) - 1
            if last < 0 or self.rest[last].startswith('-') \
                    or not self.rest[last].lower().endswith('.apk'):
                raise Refused('模擬器在別台主機時，vm adb install 一次收一個 APK，寫在最後：'
                              'install [選項] <你這台的 .apk>（vm 要先把它傳過去）。')
            self.locals = {last: self.rest[last]}
        elif word == 'push':
            if len(words) < 2:
                raise Refused('用法：vm adb android --avd <名稱> -- push <你這台的檔案>... <裝置路徑>。')
            self.locals = {i: self.rest[i] for i in words[:-1]}
        else:
            if len(words) not in (1, 2):
                raise Refused('模擬器在別台主機時，vm adb pull 一次只收一個裝置路徑：pull <裝置路徑> '
                              '[<你這台的路徑>]。')
            remote = self.rest[words[0]]
            local = self.rest[words[1]] if len(words) == 2 else '.'
            final = os.path.join(local, os.path.basename(remote.rstrip('/'))) \
                if os.path.isdir(local) else local
            parent, name = os.path.split(os.path.abspath(final))
            if not name or name in ('.', '..') or not os.path.isdir(parent):
                raise Refused(f'pull 的目的地 {local} 不能用：{parent} 不是你這台上已存在的資料夾。')
            self.pull = (words[1] if len(words) == 2 else None, parent, name)
        for path in self.locals.values():
            if not os.path.exists(path):
                raise Refused(f'找不到你這台的 {path}（從目前的資料夾 {os.getcwd()} 找）。'
                              f'{word} 的檔案從你這台拿，路徑寫對再試。')

    def ready(self, android, base, attempt):
        """The adb words to run on the other host for this attempt; files go there once."""
        if self.folder is None:
            self.android = android
            self.folder = android.make_tmp(base)
            for n, (i, path) in enumerate(sorted(self.locals.items())):
                sub = f'{self.folder}/{n}'
                problem = android.put(path, sub)
                if problem:
                    raise Refused(f'{problem}；adb 指令沒有送出。')
                self.mapped[i] = f'{sub}/{os.path.basename(os.path.abspath(path))}'
        elif self.pull and attempt:
            android.remove(f'{self.folder}/{self.pull[2]}')  # a retry pulls afresh
        words = list(self.rest)
        for i, there in self.mapped.items():
            words[i] = there
        if self.pull:
            there = f'{self.folder}/{self.pull[2]}'
            if self.pull[0] is None:
                words.append(there)
            else:
                words[self.pull[0]] = there
        return [*self.head, self.word, *words]

    def fetch(self):
        """Copy what pull wrote there back here; None on success, else why."""
        return self.android.get(self.folder, self.pull[2], self.pull[1])

    def cleanup(self):
        if self.folder:
            self.android.remove(self.folder)


def tunnel_options(alias, pairs):
    """ssh arguments of a vm tunnel: background after the forwards are up, no remote command,
    its own connection (a shared one would keep the forwards after this process ends), and
    every forward bound to 127.0.0.1 on both ends."""
    words = ['-f', '-N', '-T', '-o', 'BatchMode=yes', '-o', 'ExitOnForwardFailure=yes',
             '-o', 'ControlMaster=no', '-o', 'ControlPath=none', '-o', 'GatewayPorts=no',
             '-o', f'ConnectTimeout={SSH_CONNECT_TIMEOUT_SECONDS}',
             '-o', f'ServerAliveInterval={TUNNEL_ALIVE_SECONDS}', '-o', 'ServerAliveCountMax=3']
    for local, remote in pairs:
        words += ['-L', f'127.0.0.1:{local}:127.0.0.1:{remote}']
    return words + ['--', alias]


def tunnel_alive(record, procs):
    """True while the tunnel's process (PID plus start time) is in `procs`."""
    return any(p['pid'] == record['pid'] and p['started'] == record['started'] for p in procs)


def tunnel_lines(records, host):
    """One line per forwarded port of the tunnels, for people."""
    return [f'  {label}：127.0.0.1:{local} → {host} 的 127.0.0.1:{remote}'
            for record in records for label, (local, remote) in record['ports'].items()]


# ---------------------------------------------------------------- actions

class Vm:
    def __init__(self, root, docker=None, hcom=None, android=None):
        ROOT['path'] = str(root)
        self.store = Store(root)
        self.docker = docker or Docker()
        self.hcom = hcom or Hcom(self.store)
        self.android = android or Android()
        self._hosts = {}  # Host objects of this command (of this watcher round)
        self._androids = {}  # Android objects of other hosts, likewise

    # ------------------------------------------------------------ hosts

    def host(self, name):
        """The Host `name`. One object per command (per watcher round), so a host found
        unreachable is not tried again in the same run."""
        if name not in self._hosts:
            entries = self.store.hosts()
            if name != LOCAL and name not in entries:
                raise Refused(f'主機 {name} 不在 {HOSTS_FILE} 裡。先用 vm host add {name} 登記。')
            self._hosts[name] = Host(name, entries.get(name), self.store.root, self.sweep)
        return self._hosts[name]

    def sweep(self, host):
        """Shred password files a lost connection left in the host's <vm_root>/.tmp/. Runs
        before vm's first contact with that host in every command and watcher round, always
        under the vm lock: an action that copies a password file there holds the lock until the
        file is gone, so a sweep never takes one still in use. A command that does not hold the
        lock waits for it (like every vm command at its start) just for the sweep. HostError
        when one cannot be removed: like an unreachable host, nothing else is done there (the
        status shows why, leases stay), and the next contact tries again."""
        if self.store.held:
            result = host.script(SWEEP_SCRIPT, SWEEP_NAME, [host.vm_root])
        else:
            with self.store.locked():
                result = host.script(SWEEP_SCRIPT, SWEEP_NAME, [host.vm_root])
        removed = [line.split('=', 1)[1] for line in result.stdout.splitlines()
                   if line.startswith('removed=')]
        if removed:
            self.store.log('tmp-sweep', None, None, f'主機 {host.name} 上斷線留下的密碼暫存檔已清除：'
                           f'{"、".join(removed)}', 'vm')
        if result.returncode:  # fail closed: nothing else is done on that host this run
            why = failure(result, 200)
            self.store.log('tmp-sweep-failed', None, None, f'主機 {host.name}：{why}', 'vm')
            raise HostError(f'主機 {host.name} 上斷線留下的密碼暫存檔刪不掉（{why}），vm 先不對那台做任何'
                            f'動作；請使用者清掉 {host.vm_root}/{REMOTE_TMP}/ 裡的 {SECRET_PREFIX}* 檔案。')

    def docker_on(self, host):
        """docker of a host: this controller's own, or the one on that host over SSH."""
        return self.docker if host == LOCAL else Docker(self.host(host))

    def android_on(self, host):
        """The emulators of a host: this controller's own, or the ones on that host over SSH."""
        if host == LOCAL:
            return self.android
        if host not in self._androids:
            self._androids[host] = Android(self.host(host))
        return self._androids[host]

    def android_of(self, lease):
        """The emulators of the host an Android lease runs on."""
        return self.android_on(lease_host(lease))

    def remote_root(self, host):
        """The vm_root of another host, a leading ~ resolved there."""
        where = self.host(host)
        return where.path(where.vm_root).rstrip('/')

    def lease_tmp(self, lease):
        """The folder vm adb uses on another host for this lease's files, or None here."""
        host = lease_host(lease)
        lease_id = (lease or {}).get('lease_id') or ''
        if host == LOCAL or not re.fullmatch(r'[0-9a-f]{16}', lease_id):
            return None
        return f'{self.remote_root(host)}/{REMOTE_ADB_TMP}/{lease_id}'

    def android_unit(self, avd, lease):
        tmp = None
        if lease and lease_host(lease) != LOCAL:
            try:
                tmp = self.lease_tmp(lease)
            except HostError:
                tmp = None
        return AndroidUnit(avd, lease, self.android_of(lease), tmp)

    def limits_of(self, host):
        """{'memory_gb', 'cores', 'disk_gb'} a host gives to VMs (any may be missing: no
        limit). `local` without limits in host.yaml: total memory minus the 8G reserve and all
        cores but two; its disk is only checked against the real free space."""
        limits = dict((self.store.hosts().get(host) or {}).get('limits') or {})
        if host != LOCAL:
            return limits
        here = self.host(LOCAL)
        derived = {'cores': max(1, here.cpu_count() - LOCAL_RESERVED_CORES)}
        total = here.memory()[0]
        if total and total > RESERVE_GB:
            derived['memory_gb'] = round(total - RESERVE_GB, 2)
        return {**derived, **limits}

    def low_memory_on(self, host):
        """True while the watcher holds its low-memory stop on that host."""
        state = self.store.state()
        if host == LOCAL:
            return bool(state.get('low_memory'))
        return host in (state.get('host_low_memory') or {})

    def admit(self, units, leases, name, need, current, host_name=LOCAL, cores=None):
        """Refuse to boot `name` on `host_name` when the watcher holds that host's low-memory
        stop; when that host's available memory minus the needs of its machines still booting
        is short of this need plus the reserve; when the memory of its running machines plus
        this one is over its memory limit; or when their cores plus this one's (`cores`: pinned
        numbers, count without numbers) are over its core limit. Only machines on the same host
        count."""
        here = host_name == LOCAL
        if self.low_memory_on(host_name):
            raise Refused(('可用記憶體不足，看守程式已把所有虛擬機關機，暫停開機。' if here else
                           f'主機 {host_name} 可用記憶體不足，看守程式已把那台的虛擬機關機，暫停在那台開機。')
                          + f'等可用記憶體回到 {RESERVE_GB:g}G 以上再試。')
        host = self.host(host_name)
        running = {other: unit for other, unit in units.items()
                   if other != name and unit.host == host_name and unit.running()}
        pending = sum(unit.memory_gb for other, unit in running.items()
                      if other in leases and booting(leases[other], current))
        free = host.memory()[1] - pending
        at = '' if here else f'主機 {host_name} '
        if free < need + RESERVE_GB:
            extra = f'（已扣掉開機中機器的 {pending:g}G）' if pending else ''
            raise Refused(f'記憶體不夠開 {name}：{at}可用 {free:.1f}G{extra}，需要 '
                          f'{need:g}G＋保留 {RESERVE_GB:g}G（留給主機），還缺 {need + RESERVE_GB - free:.1f}G。'
                          '等別的機器歸還或關機後再試。')
        limits = self.limits_of(host_name)
        used = sum(unit.memory_gb for unit in running.values())
        cap = limits.get('memory_gb')
        if cap is not None and used + need > cap + 1e-6:
            raise Refused(f'開 {name} 會超過主機 {host_name} 分給虛擬機的記憶體上限：正在執行的 '
                          f'{round(used, 2):g}G＋這台 {need:g}G＝{round(used + need, 2):g}G，上限 {cap:g}G'
                          f'（{HOSTS_FILE}）。等同一台主機上別的機器歸還或關機後再試。')
        cap = limits.get('cores')
        if cap is not None and cores is not None:
            taken, loose = set(cores[0]), cores[1]
            for unit in running.values():
                pinned, count = unit.cores()
                taken |= pinned
                loose += count
            if len(taken) + loose > cap:
                raise Refused(f'開 {name} 會超過主機 {host_name} 分給虛擬機的核心上限：正在執行的機器加上'
                              f'這台共 {len(taken) + loose} 核，上限 {cap:g} 核（{HOSTS_FILE}）。'
                              '等同一台主機上別的機器歸還或關機後再試。')

    def cores_or_refuse(self, machines, name, units=None):
        """Refuse to boot `name` when its pinned cores overlap those of another machine running
        now on the same host (listed machines and emulator leases pinned there). Unpinned
        machines are not compared."""
        machine = machines[name]
        host = machine_host(machine)
        docker = self.docker_on(host)
        text, mine = machine_cpuset(docker, machine)
        if not mine:
            return
        clashes = []
        for other, theirs_machine in sorted(machines.items()):
            if other == name or machine_host(theirs_machine) != host \
                    or docker.running(theirs_machine['container']) is not True:
                continue
            their_text, theirs = machine_cpuset(docker, theirs_machine)
            shared = mine & theirs
            if shared:
                clashes.append(f'{other}（核心 {their_text}）共用核心 {cores_text(shared)}')
        for other, unit in sorted((units or {}).items()):
            if unit.kind != ANDROID or unit.host != host:
                continue
            theirs = unit.cores()[0]
            shared = mine & theirs
            if shared and unit.running():
                clashes.append(f'{other}（核心 {cores_text(theirs)}）共用核心 {cores_text(shared)}')
        if clashes:
            raise Refused(f'{name} 固定在核心 {text}，和正在執行的 {"；".join(clashes)}，兩台同時開會互搶，'
                          f'所以沒有開機。等那台歸還或關機後再試；要長期同時用請使用者把其中一台改到'
                          f'不重疊的核心（machines.yaml 的 create.cpuset 並用 docker update --cpuset-cpus）。')

    def cores_for(self, units, name, host_name, count):
        """Core numbers to pin a new emulator `name` on `host_name` to: the lowest `count`
        cores no machine running there is pinned to. Refused when there are not that many free
        cores, even when the core limit is not reached."""
        taken = set()
        for other, unit in units.items():
            if other != name and unit.host == host_name and unit.running():
                taken |= unit.cores()[0]
        total = self.host(host_name).cpu_count()
        chosen = pick_cores(total, taken, count)
        if chosen is None:
            raise Refused(f'主機 {host_name} 沒有 {count} 個空閒核心可給 {name}（共 {total} 核，'
                          f'已被占用 {cores_text(taken) or "無"}），即使核心數沒有超過上限也不開機。'
                          '等同一台主機上別的機器歸還或關機後再試。')
        return chosen

    def usage(self, host, machines, units):
        """{'memory_gb', 'cores', 'pinned', 'disk_gb'} a host's VMs use: memory and cores
        of its running machines, the disk caps of the machines registered on it."""
        memory, pinned, loose = 0.0, set(), 0
        for unit in units.values():
            if unit.host == host and unit.running():
                memory += unit.memory_gb
                cores, count = unit.cores()
                pinned |= cores
                loose += count
        return {'memory_gb': round(memory, 2), 'cores': len(pinned) + loose, 'pinned': pinned,
                'disk_gb': self.disk_used(host, machines)}

    def disk_used(self, host, machines):
        """The disk caps registered on a host: its machines' disk_gb and its AVDs' data
        partitions."""
        return sum(float(m.get('disk_gb') or 0) for m in machines.values()
                   if machine_host(m) == host) + \
            sum(float(a.get('disk_gb') or 0) for a in self.store.avds().values()
                if a.get('host') == host)

    # ------------------------------------------------------------ machines

    def unit(self, name, lease, machines):
        """The machine behind a lease key, or None for a Docker name not on the list."""
        if is_android(name):
            return self.android_unit(avd_of(name), lease)
        machine = machines.get(name)
        return DockerUnit(machine, self.docker_on(machine_host(machine))) if machine else None

    def units(self, machines, leases, procs=()):
        """Every listed machine, every Android lease, and each running emulator in `procs`."""
        found = {name: DockerUnit(m, self.docker_on(machine_host(m)))
                 for name, m in machines.items()}
        for key, lease in leases.items():
            if is_android(key):
                found[key] = self.android_unit(avd_of(key), lease)
        for proc in procs or ():
            key = ANDROID_PREFIX + proc['avd']
            found.setdefault(key, AndroidUnit(proc['avd'], None, self.android))
        return found

    def config_warnings(self, machines, name):
        """Warning lines about machine `name`: memory_gb vs the container's limit, and cores shared
        with another listed machine on the same host. Never refuses: unreadable containers (and
        unreachable hosts) are skipped."""
        try:
            return self._config_warnings(machines, name)
        except HostError:
            return []

    def _config_warnings(self, machines, name):
        machine = machines[name]
        host = machine_host(machine)
        docker = self.docker_on(host)
        found = docker.limits(machine['container'])
        if found is None:
            return []
        limit, cpuset = found
        lines = []
        listed = float(machine['memory_gb'])
        if limit == 0:
            lines.append(f'警告：{name} 登記的記憶體是 {listed:g}G，但容器 {machine["container"]} '
                         f'沒有記憶體上限。用 docker update --memory {listed:g}g --memory-swap '
                         f'{listed:g}g {machine["container"]} 補上，或修正 machines.yaml 的 memory_gb。')
        elif limit != round(listed * GIB):
            lines.append(f'警告：{name} 登記的記憶體是 {listed:g}G，容器 {machine["container"]} '
                         f'的上限是 {limit / GIB:.6g}G（{limit} 位元組）。兩邊要一致：改 machines.yaml 的 memory_gb，'
                         f'或用 docker update --memory 調整容器。')
        mine = cpu_set(cpuset)
        for other, theirs in sorted(machines.items()) if mine else ():
            if other == name or machine_host(theirs) != host:
                continue
            other_found = docker.limits(theirs['container'])
            shared = mine & cpu_set(other_found[1]) if other_found else set()
            if shared:
                lines.append(f'警告：{name}（核心 {cpuset}）與 {other}（核心 {other_found[1]}）'
                             f'共用核心 {cores_text(shared)}，兩台同時開機會互搶。用 docker update '
                             f'--cpuset-cpus 把其中一台改到不重疊的核心。')
        return lines

    def keep_warnings(self, machines):
        """Warning lines for listed machines docker-clean would delete after a long stop.
        Only machines on this host: the keep list here protects only containers here."""
        machines = {n: m for n, m in machines.items() if machine_host(m) == LOCAL}
        if not machines:
            return []
        try:
            path = keep_list_path()
            kept = keep_list_names(path)
        except (ConfigError, RealHostBlocked) as exc:
            return [f'警告：{exc}，無法確認登記的機器有沒有受保護；停機久了的容器可能被清理工具刪掉。']
        return [f'警告：{name} 的容器 {m["container"]} 不在 docker-clean 保留清單 {path}，'
                f'停機久了會被清理工具刪掉。把它加到 keep.container_names'
                f'（vm add 登記的機器會自動加入）。'
                for name, m in sorted(machines.items()) if m['container'] not in kept]

    def log_path(self, avd, host=LOCAL):
        """Where an emulator's output goes: ~/vm/android/<AVD>.log here, <vm_root>/android/
        <AVD>.log on another host (a path there)."""
        if host != LOCAL:
            return f'{self.remote_root(host)}/{ANDROID}/{avd}.log'
        return self.store.root / ANDROID / f'{avd}.log'

    def free_port(self, leases, procs, name, prefer=None, host=LOCAL):
        """An emulator console port on `host` that no other lease there or running emulator
        uses and whose console and adb ports no program listens on. Never asks an adb server."""
        taken = {lease.get('port') for key, lease in leases.items()
                 if key != name and is_android(key) and lease_host(lease) == host}
        taken |= {p['port'] for p in procs if p['port']}
        busy = set(self.android_on(host).listeners() or ())
        for port in ([prefer] if prefer in ANDROID_PORTS else []) + list(ANDROID_PORTS):
            if port not in taken and port not in busy and port + 1 not in busy:
                return port
        raise Refused(f'沒有空的模擬器連線埠（{ANDROID_PORTS[0]}–{ANDROID_PORTS[-1]} 都在用）。'
                      '等別的模擬器歸還後再試。')

    def free_adb_port(self, leases, name, prefer=None):
        """A port for the lease's own adb server: `prefer` while nothing but that lease's own
        server listens there, else one no other lease records and nothing listens on."""
        lease = leases[name]
        host = lease_host(lease)
        android = self.android_of(lease)
        taken = {other.get('adb_port') for key, other in leases.items()
                 if key != name and is_android(key) and lease_host(other) == host}
        if prefer and prefer not in taken and \
                android.server({**lease, 'adb_port': prefer})[0] in ('ok', 'gone'):
            return prefer
        busy = set(android.listeners() or ())
        for port in ADB_SERVER_PORTS:
            if port not in taken and port not in busy:
                return port
        raise Refused(f'沒有空的 adb 服務埠（{ADB_SERVER_PORTS[0]}–{ADB_SERVER_PORTS[-1]} 都在用）。'
                      '等別的模擬器歸還後再試。')

    def notify(self, lease, text):
        """Tell the borrower and its orchestrator over HCOM (never the user)."""
        if lease.get('human'):
            return
        borrower = lease['borrower']

        def tell():
            self.hcom.send(borrower, text)
            boss = self.hcom.orchestrator(borrower)
            if boss:
                self.hcom.send(boss, f'{text}（借用者 {borrower}）')
        self.store.after_unlock(tell)

    def record_server(self, key, leases, pid, started):
        leases[key]['adb_pid'], leases[key]['adb_started_at'] = pid, started
        self.store.save_leases(leases)

    def check_devices(self, key, leases, by, restart=True):
        """Read the lease's server's device list: ('ok', own emulator listed), ('extra',
        serials) when another device is still there after rereads within a second, or
        ('unreadable', why). An unreadable list follows the server check first: a vanished
        server is started again, isolated (`restart`), and the list read once more."""
        lease = leases[key]
        own = lease['serial']
        android = self.android_of(lease)
        serials = android.devices(lease)
        if serials is None and restart and android.server(lease)[0] == 'gone':
            try:
                self.record_server(key, leases, *android.start_server(lease))
                self.store.log('adb-restart', key, lease['borrower'],
                               f'讀不到裝置清單且 adb 服務不見了，已在埠 {lease["adb_port"]} '
                               '以隔離環境重開', by)
            except ServerError:
                pass
            serials = android.devices(lease)
        if serials is None:
            return 'unreadable', f'讀不到 adb 服務（埠 {lease["adb_port"]}）的裝置清單'
        if not serials - {own}:
            return 'ok', own in serials
        for delay in DEVICE_REREAD_SECONDS:
            time.sleep(delay)
            again = android.devices(lease)
            if again is not None and not again - {own}:
                return 'ok', own in again
        return 'extra', sorted(serials - {own})

    def device_problem(self, key, lease, verdict, detail, by, ending=False):
        """Log and notify a failed device check; the reason text. `ending`: found right
        before a return, which goes on anyway."""
        port = lease['adb_port']
        if verdict == 'extra':
            text = (f'{key} 的專用 adb 服務（埠 {port}）裡多出不明裝置 {"、".join(detail)}，'
                    '1 秒內重讀仍在；' + ('歸還照常進行（模擬器與服務接著關掉，結果看 vm 回覆或 vm list），'
                                       '請查明這個裝置從哪來'
                                       if ending else
                                       '這筆借用的模擬器與服務已停下，借用保留。查明前不要再開機，'
                                       f'確認沒問題後可用 vm start {command_name(key)} 重開'))
            self.store.log('adb-extra-device', key, lease['borrower'], text, by)
        else:
            text = (f'{key}：{detail}，這筆借用的 adb 操作已停下；歸還與收尾不受影響')
            self.store.log('adb-unreadable', key, lease['borrower'], text, by)
        self.notify(lease, f'vm：{text}。')
        return text

    def port_taken(self, key, lease, pids, by):
        """Log and notify (at most every 10 minutes) another program on the lease's server
        port, which vm leaves alone; the reason text."""
        text = (f'{key} 的 adb 服務埠 {lease["adb_port"]} 被別的程式占用（pid '
                f'{"、".join(str(p or "?") for p in pids)}），vm 不送指令也不動它，'
                '這筆借用的 adb 操作已停下')
        last = lease.get('adb_notified_at')
        if not last or now() - parse(last) >= ADB_NOTIFY_EVERY:
            self.store.log('adb-port-taken', key, lease['borrower'], text, by)
            self.notify(lease, f'vm：{text}。')
            lease['adb_notified_at'] = iso(now())
        return text

    def wait_registration(self, key, leases, by):
        """None once the lease's emulator is listed alone on its server; else the reason
        (an extra device, an unreadable list, or no own emulator after the wait), notified."""
        lease = leases[key]
        wait = float(os.environ.get('VM_ANDROID_REGISTER_WAIT') or ANDROID_REGISTER_WAIT_SECONDS)
        deadline = time.monotonic() + wait
        while True:
            verdict, detail = self.check_devices(key, leases, by)
            if verdict != 'ok':
                return self.device_problem(key, lease, verdict, detail, by)
            if detail:
                return None
            if time.monotonic() >= deadline:
                text = (f'{key}：等了 {wait:g} 秒，專用 adb 服務（埠 {lease["adb_port"]}）裡仍沒有'
                        f'自己的模擬器 {lease["serial"]}，照開機失敗處理，模擬器與服務已停下、借用保留')
                self.store.log('adb-no-device', key, lease['borrower'], text, by)
                self.notify(lease, f'vm：{text}。')
                return text
            time.sleep(1)

    def boot_android(self, key, leases, info, port, extra, by):
        """Boot the lease's emulator under the lease's own adb server: record the lease as
        starting, start the server isolated, check its device list, start the emulator with
        the same isolation and wait until it is listed alone. None on success; on failure the
        server and emulator of this lease are cleaned up, the lease is kept switched off for
        a retry, and the reason is returned."""
        lease = leases[key]
        lease.update(port=port, serial=f'emulator-{port}', emulator_args=extra,
                     powered_on_at=iso(now()), starting=True)
        self.store.save_leases(leases)
        error = self._boot_steps(key, leases, info, port, extra, by)
        if error is None:
            lease.pop('starting', None)
            self.store.save_leases(leases)
            return None
        self.fail_boot(key, leases, error, by)
        return error

    def _boot_steps(self, key, leases, info, port, extra, by):
        lease = leases[key]
        android = self.android_of(lease)
        state, detail = android.server(lease)
        if state == 'unknown':
            return detail
        if state == 'foreign':
            return self.port_taken(key, lease, detail, by)
        try:
            started = (detail, android.started_at(detail)) if state == 'ok' else \
                android.start_server(lease)
        except ServerError as exc:
            return str(exc)
        self.record_server(key, leases, *started)
        verdict, found = self.check_devices(key, leases, by)
        if verdict != 'ok':
            return self.device_problem(key, lease, verdict, found, by)
        host = lease_host(lease)
        error = android.start(info, port, extra, self.log_path(avd_of(key), host),
                              adb_env(lease) if host == LOCAL else adb_vars(lease),
                              lease.get('cores'))
        if error:
            return error
        return self.wait_registration(key, leases, by)

    def fail_boot(self, key, leases, error, by, action='boot-failed'):
        """Clean up a failed or interrupted boot: stop this lease's emulator (found by its AVD
        name) and own adb server, and keep the lease switched off so it can be retried. A
        cleanup that fails follows the stop-failed flow."""
        lease = leases[key]
        unit = self.android_unit(avd_of(key), lease)
        try:
            cleanup = unit.stop()
        except HostError as exc:
            cleanup = str(exc)
        lease.pop('starting', None)
        lease['powered_on_at'] = None
        if cleanup:
            lease['stop_failed'] = {'reason': '開機失敗後收拾', 'release': False,
                                    'error': cleanup}
        self.store.save_leases(leases)
        self.store.log(action, key, lease['borrower'],
                       error + (f'；收拾失敗：{cleanup}' if cleanup else ''), by, route=unit.route)

    def clear_unleased(self, key, procs, by, host=LOCAL):
        """An emulator of this AVD runs without a lease. One kept at the first watcher round is
        refused untouched (only on this controller: every emulator vm boots elsewhere is vm's);
        any other is stopped (console or signals, never adb) so the borrow can boot it again
        under its own adb server. The fresh process list."""
        avd = avd_of(key)
        android = self.android_on(host)
        baseline = self.store.state().get('android_baseline')
        if baseline is None:  # the watcher has not taken its rollout baseline yet
            baseline = [p['pid'] for p in procs]
        if host == LOCAL and preexisting(procs, avd, baseline):
            raise Refused(f'{key} 是首次巡查時保留的模擬器（vm 管理模擬器之前就在執行），'
                          '保留中不能借用，原本開它的 Agent 也不能接手；vm 不會動它。'
                          '要用請請使用者放行，或等它結束後再借。')
        error = android.stop(avd)
        if error:
            self.store.log('stop-failed', key, None, f'借用前關掉沒有借用的模擬器：{error}', by)
            raise Refused(f'{key} 沒有借用卻在執行；vm 要先關掉它再以專用 adb 服務重開，'
                          f'但關不掉：{error}')
        self.store.log('stop', key, None, '借用前先關掉沒有借用的模擬器', by,
                       route=android.last_route)
        self.forget_unleased(key)
        return self.processes_or_refuse(android)

    def last_device_check(self, key, leases, by):
        """Before a return: read the device list once (rereads included) when the server is
        up; an extra device is logged and notified but never holds the return back."""
        lease = leases[key]
        android = self.android_of(lease)
        if not per_lease_server(lease) or not android.running(avd_of(key)) \
                or android.server(lease)[0] != 'ok':
            return
        verdict, detail = self.check_devices(key, leases, by, restart=False)
        if verdict == 'extra':
            self.device_problem(key, lease, verdict, detail, by, ending=True)

    def processes_or_refuse(self, android=None):
        android = android or self.android
        procs = android.processes()
        if procs is None:
            at = f' {android.host.name} ' if android.host else ''
            raise Refused(f'讀不到主機{at}的程式清單（ps 失敗），無法確認模擬器狀態。稍後再試。')
        return procs

    def avd_inventory(self, need=None):
        """Where AVD names are, across hosts: {'places': {name: {host, ...}}, 'found':
        {host: {name: [folder, ...]}}, 'unregistered': {name: host}, 'skipped': {host: why}}.
        This controller's AVD folders are read here; every other host that may hold emulators
        is asked over SSH, except one the watcher last found unreachable; one that cannot be
        reached is skipped (noted), unless it is `need`, which is then refused. Registered
        AVDs (avds in machines.yaml) count on their host even when it was not read."""
        hosts = self.store.hosts()
        registered = self.store.avds()
        down = self.store.state().get('hosts_down') or {}
        found = {LOCAL: {n: [str(f) for f in fs] for n, fs in self.android.avds().items()}}
        skipped = {}
        for host in sorted(h for h in hosts if h != LOCAL):
            entry = hosts[host] or {}
            kinds = entry.get('kinds')
            if host != need and (kinds is not None and ANDROID not in kinds):
                continue
            if host != need and host in down:
                skipped[host] = '看守上一輪連不上'
                continue
            try:
                sdk = self.host(host).path(entry.get('android_sdk'))
                found[host] = self.android_on(host).avds(self.remote_root(host), sdk)
            except HostError as exc:
                if host == need:
                    raise
                skipped[host] = exc.why
        places, unregistered = {}, {}
        for host, names in found.items():
            for name in names:
                places.setdefault(name, set()).add(host)
                if host != LOCAL and (registered.get(name) or {}).get('host') != host:
                    unregistered[name] = host
        for name, avd in registered.items():
            places.setdefault(name, set()).add(avd['host'])
        return {'places': places, 'found': found, 'unregistered': unregistered,
                'skipped': skipped}

    def status_rows(self, only=None, extra_avds=(), inventory=None):
        """One row per machine, Android lease and running emulator here, plus `extra_avds`
        ({AVD: host} or names of AVDs here) not running. `inventory` (avd_inventory) adds the
        cross-host marks: a name on two hosts, an unregistered AVD on another host, a
        registered one its host does not have."""
        machines, leases, current = self.store.machines(), self.store.leases(), now()
        procs = self.android.processes()
        units = self.units(machines, leases, procs)
        extra = extra_avds if isinstance(extra_avds, dict) else {a: LOCAL for a in extra_avds}
        for avd, host in extra.items():
            units.setdefault(ANDROID_PREFIX + avd, AndroidUnit(avd, None, self.android_on(host)))
            if host != LOCAL and units[ANDROID_PREFIX + avd].lease is None:
                units[ANDROID_PREFIX + avd].host = host
        running_avds = None if procs is None else {p['avd'] for p in procs}
        remote_avds = {}  # host -> running AVD names there, or the HostError
        baseline = self.store.state().get('android_baseline')
        if baseline is None:  # the watcher has not taken its rollout baseline yet
            baseline = [p['pid'] for p in procs or ()]
        inv = inventory or {}
        rows = []
        for name in sorted(units):
            if only and not only(name):
                continue
            lease, unit = leases.get(name), units[name]
            down = None
            if unit.kind == ANDROID and unit.host == LOCAL:
                running = None if running_avds is None else unit.avd in running_avds
            elif unit.kind == ANDROID:
                if unit.host not in remote_avds:
                    try:
                        there = unit.android.processes()
                        remote_avds[unit.host] = None if there is None else {p['avd'] for p in there}
                    except HostError as exc:
                        remote_avds[unit.host] = exc
                there = remote_avds[unit.host]
                if isinstance(there, HostError):
                    running, down = None, there.why
                else:
                    running = None if there is None else unit.avd in there
            else:
                try:
                    running = unit.running()
                except HostError as exc:
                    running, down = None, exc.why
            if down:
                status = f'{STATUS_HOST_DOWN}（{down}）'
            elif lease and lease.get('stop_failed'):
                status = STATUS_STOP_FAILED
            elif running and lease and booting(lease, current):
                status = STATUS_BOOTING
            elif running:
                status = STATUS_RUNNING
            elif running is None:
                status = STATUS_OFF + ('（讀不到程式清單）' if unit.kind == ANDROID
                                       else '（容器未建立）')
            else:
                status = STATUS_OFF
            unleased = bool(running and not lease and unit.kind == ANDROID)
            row = {'machine': name, 'status': status, 'borrower': None, 'purpose': None,
                   'expires': None, 'remaining': None, 'serial': None, 'unleased': unleased,
                   'preexisting': unleased and unit.host == LOCAL
                   and preexisting(procs, unit.avd, baseline),
                   'host': unit.host, 'marks': []}
            if unit.kind == ANDROID and inv:
                row['marks'] = self.avd_marks(unit.avd, inv)
            if lease:
                expires = parse(lease['expires_at'])
                row.update(borrower=lease['borrower'], purpose=lease['purpose'],
                           expires=taipei(expires), remaining=remaining(expires, current),
                           serial=lease.get('serial'))
            rows.append(row)
        return rows

    def avd_marks(self, avd, inv):
        """What keeps an AVD from being borrowed, as row notes."""
        marks = []
        places = inv['places'].get(avd, set())
        if len(places) > 1:
            marks.append(f'同名模擬器在 {"、".join(sorted(places))} 兩台主機上，改名前不能借'
                         '（avdmanager move avd -n 改名）')
        elif avd in inv['unregistered']:
            marks.append(f'未登記：主機 {inv["unregistered"][avd]} 上沒經 vm add android 建立，'
                         '不能借')
        registered = self.store.avds().get(avd)
        if registered and registered['host'] in inv['found'] \
                and avd not in inv['found'][registered['host']]:
            marks.append(f'已登記在主機 {registered["host"]}，但那台上找不到這台模擬器，不能借')
        return marks

    def avd_host(self, avd):
        """The host an AVD is registered on, else this controller."""
        return (self.store.avds().get(avd) or {}).get('host') or LOCAL

    def list(self, only=None, avd=None):
        machines = self.store.machines()
        if only == ANDROID and not avd:
            inv = self.avd_inventory()
            extra = {}
            for name, hosts in inv['places'].items():
                registered = self.avd_host(name)
                extra[name] = LOCAL if LOCAL in hosts else \
                    registered if registered != LOCAL else sorted(hosts)[0]
            rows = self.status_rows(is_android, extra, inv)
            notes = [f'注意：主機 {h} 連不上（{why}），沒有列出它上面未借用的模擬器。'
                     for h, why in sorted(inv['skipped'].items())]
            if not rows:
                searched = '、'.join(str(d) for d in avd_dirs()) or '（沒有模擬器資料夾）'
                return '\n'.join([f'主機上沒有找到模擬器（搜尋 {searched}）。先用 avdmanager create avd 建立。',
                                  *notes])
            return '\n'.join([*(self.row_line(r) for r in rows), *notes])
        key = target(only, avd) if only else None
        if key and is_android(key):
            host = self.avd_host(avd_of(key))
            lease = self.store.leases().get(key)
            if lease:
                host = lease_host(lease)
            rows = self.status_rows(lambda n: n == key, {avd_of(key): host})
            if not lease and rows[0]['status'] == STATUS_OFF and host == LOCAL:
                self.android.find(avd_of(key))  # refuses with the borrowable names
        else:
            if key:
                machine_or_refuse(machines, key)
            rows = self.status_rows(lambda n: not key or n == key)
        if not rows:
            return ('機器清單是空的。用 vm add 登記第一台機器；Android 模擬器用 '
                    'vm list android 查看。')
        lines = [self.row_line(r) for r in rows]
        if key and is_android(key):
            lease = self.store.leases().get(key)
            if lease and lease.get('serial'):
                how = (f"操作：vm adb {command_name(key)} -- <adb 參數>（例如 -- install app.apk，"
                       "只有借用者能用）" if per_lease_server(lease) else
                       '這筆是舊借用，沒有專用 adb 服務：vm return 後重借才能用 vm adb')
                host = lease_host(lease)
                at = '' if host == LOCAL else f'主機 {host} 上的'
                cores = f"；固定核心 {lease['cores']}" if lease.get('cores') else ''
                lines.append(f"{how}；模擬器名稱 {lease['serial']}；模擬器資料夾 {at}"
                             f"{lease['avd_home']}；SDK {at}{lease['sdk']}；開機紀錄 {at}"
                             f"{self.log_path(avd_of(key), host)}{cores}")
        elif key and machine_host(machines[key]) != LOCAL:
            machine = machines[key]
            ports = '、'.join(f'{label} {port}' for label, port in machine.get('ports', {}).items())
            lines.append(f"在主機 {machine_host(machine)} 上（vm 經 SSH 操作）；那台的連線埠只綁它自己的 "
                         f"127.0.0.1" + (f'：{ports}' if ports else ''))
            lines.append(self.tunnel_hint(key, machine))
            lines.extend(self.tunnel_status(key, machine_host(machine)))
            lines.extend(self.config_warnings(machines, key))
        elif key:
            machine = machines[key]
            ports = '、'.join(f'{label} 127.0.0.1:{port}'
                             for label, port in machine.get('ports', {}).items())
            lines.append(f"連線：ssh -F {self.store.root / 'ssh/config'} {machine['ssh_host']}"
                         + (f'；連線埠 {ports}' if ports else ''))
            if 'create' in machine:
                lines.append(f"重建容器：bash {self.store.root / machine.get('folder', key) / CREATE_SCRIPT}"
                             f'（只建立不開機，由 {MACHINES_FILE} 產生）')
            lines.extend(self.config_warnings(machines, key))
            lines.extend(self.keep_warnings({key: machine}))
        else:
            lines.append('Android 模擬器：vm list android 列出主機上全部模擬器。')
            lines.extend(self.keep_warnings(machines))
        lines.extend(self.store.notes)
        state = self.store.state()
        if state.get('low_memory'):
            lines.append('注意：可用記憶體不足，看守程式暫停所有開機。')
        for host in sorted(state.get('host_low_memory') or {}):
            lines.append(f'注意：主機 {host} 可用記憶體不足，看守程式暫停在那台開機。')
        return '\n'.join(lines)

    def tunnel_status(self, name, host):
        """Lines about the tunnels vm opened for `name`'s lease."""
        records = (self.store.leases().get(name) or {}).get('tunnels') or []
        if not records:
            return []
        procs = self.android.all_processes()
        if procs is not None and not any(tunnel_alive(r, procs) for r in records):
            return [f'轉接：已中斷（ssh 程式已結束，例如連線斷過）；要用再 vm tunnel {name}。']
        return [f'轉接（vm 開的，vm tunnel {name} --close 關閉）：', *tunnel_lines(records, host)]

    @staticmethod
    def row_line(r):
        line = Vm._row_line(r)
        line = line if r.get('host', LOCAL) == LOCAL else f"{line}｜主機 {r['host']}"
        return ''.join([line, *(f'｜{m}' for m in r.get('marks') or ())])

    @staticmethod
    def _row_line(r):
        adb = f"｜模擬器名稱 {r['serial']}" if r['serial'] else ''
        if r['borrower']:
            return (f"{r['machine']}：{r['status']}｜借用者 {r['borrower']}｜"
                    f"用途 {r['purpose']}｜到期 {r['expires']}（{r['remaining']}）{adb}")
        if r['preexisting']:
            return (f"{r['machine']}：{r['status']}｜沒有人借用（首次巡查保留中：vm 管理模擬器之前就在"
                    "執行，看守不會因此關機；保留中不能借用，原本開它的 Agent 也不能接手，要用請請使用者"
                    "放行或等它結束）")
        if r['unleased']:
            return (f"{r['machine']}：{r['status']}｜沒有人借用（看守程式 {GRACE_MINUTES} 分鐘後會"
                    f"關機；vm borrow android \"<用途>\" --avd {avd_of(r['machine'])} 會先關掉它，"
                    "再以專用 adb 服務重開）")
        return f"{r['machine']}：{r['status']}｜沒有人借用"

    def borrow(self, name, purpose, hours, human, avd=None, emulator_args=None):
        who = caller(human)
        hours = hours_or_refuse(hours)
        key = target(name, avd)
        if not purpose.strip():
            raise Refused(f'用途是空的。請寫明用途，例如 vm borrow {command_name(key)} "測試安裝程式"'
                          if not is_android(key) else
                          f'用途是空的。請寫明用途，例如 vm borrow android "測試登入" --avd {avd_of(key)}。')
        if is_android(key):
            return self.borrow_android(key, purpose, hours, who,
                                       emulator_args_or_refuse(emulator_args))
        docker_only(emulator_args)
        with self.store.locked():
            machines, leases, current = self.store.machines(), self.store.leases(), now()
            machine = machine_or_refuse(machines, name)
            free_or_refuse(leases, name, who)
            left = self.close_stray_tunnels(name)
            if left:
                raise Refused(f'{name} 上一筆借用的轉接（pid {"、".join(str(r["pid"]) for r in left)}）'
                              f'還關不掉，先不借出，免得連到你的機器。看守會每輪再試；稍後再借或請使用者處理。')
            host = machine_host(machine)
            docker = self.docker_on(host)
            running = docker.running(machine['container'])
            if running:
                raise Refused(f'{name} 沒有人借用卻在執行，看守程式會把它關機。等 vm list 顯示'
                              f'關機後再 vm borrow {name}。')
            if running is None:  # container gone: lease without booting, borrower recreates it
                leases[name] = new_lease(who, purpose, current, hours, None)
                self.store.save_leases(leases)
                self.store.log('borrow', name, who, f'{purpose}（容器不存在，未開機）', who)
                return (f'已借用 {name}，到期 {taipei(parse(leases[name]["expires_at"]))}，但容器 '
                        f'{machine["container"]} 不存在所以沒有開機。{rebuild_hint(name, machine)}'
                        f'用完請 vm return {name}。')
            units = self.units(machines, leases)
            self.cores_or_refuse(machines, name, units)
            self.admit(units, leases, name, float(machine['memory_gb']), current, host,
                       units[name].cores())
            error = docker.start(machine['container'])
            if error:
                self.store.log('borrow-failed', name, who, f'開機失敗：{error}', who)
                raise Refused(f'{name} 開機失敗，借用沒有成立：{error}')
            leases[name] = new_lease(who, purpose, current, hours, iso(current))
            self.store.save_leases(leases)
            self.store.log('borrow', name, who, purpose, who)
            warnings = self.config_warnings(machines, name)
        connect = [] if host == LOCAL else [self.tunnel_hint(name, machine)]
        return '\n'.join([f'已借用 {name}，到期 {taipei(parse(leases[name]["expires_at"]))}。'
                          f'用完請 vm return {name}。', *connect, *warnings])

    def tunnel_hint(self, name, machine):
        """How to reach a machine on another host: vm tunnel, and the forward it opens."""
        host = machine_host(machine)
        alias = self.store.hosts()[host]['ssh']
        forwards = ' '.join(f'-L 127.0.0.1:{port}:127.0.0.1:{port}'
                            for port in (machine.get('ports') or {}).values())
        return (f'連線：它在主機 {host} 上，連接埠只綁那台的 127.0.0.1。用 vm tunnel {name} 開轉接'
                f'（等同 ssh -N {forwards} {alias}，本機也只綁 127.0.0.1；本機埠被占用時 vm 會換埠並印出），'
                f'歸還或到期時 vm 自動關掉。Agent 不要自己手開轉接（host-guard 會擋）。')

    def avd_or_refuse(self, avd):
        """(host, info) of the AVD a borrow names. A name on two hosts is refused until one
        is renamed; an AVD on another host must be registered (vm add android) and present
        there; any other is looked up on this controller as before."""
        registered = self.store.avds().get(avd)
        need = registered['host'] if registered else None
        inv = self.avd_inventory(need)
        places = inv['places'].get(avd, set())
        if len(places) > 1:
            raise Refused(f'模擬器名稱「{avd}」同時出現在 {"、".join(sorted(places))}，vm 分不出要借哪一台，'
                          '改名前不能借（vm list android 會標示）。請把其中一台用 avdmanager move avd -n '
                          '改名（另一台主機上的請使用者處理）。')
        if registered:
            host = registered['host']
            folders = inv['found'].get(host, {}).get(avd)
            if not folders:
                raise Refused(f'模擬器「{avd}」登記在主機 {host}，但那台上找不到它（可能被刪除或改名）。'
                              '請使用者確認後處理 machines.yaml 的 avds 段落，或用 vm add android 重建。')
            if len(folders) > 1:
                raise Refused(f'模擬器「{avd}」在主機 {host} 的 {"、".join(folders)} 都有，vm 分不出要開哪一台。'
                              '請使用者刪掉多的那份。')
            return host, self.remote_info(avd, registered, folders[0])
        if avd in inv['unregistered']:
            host = inv['unregistered'][avd]
            raise Refused(f'模擬器「{avd}」在主機 {host} 上，但沒有經 vm add android --host {host} 登記，'
                          f'不能借（也沒有開機）。主機 {host} 上的模擬器要用 vm add android --host {host} '
                          '建立；這台請使用者決定要刪掉或改名。')
        return LOCAL, self.android.find(avd)

    def remote_info(self, avd, registered, folder):
        """What booting a registered AVD on another host needs: the info fields of
        Android.find, with the host's SDK."""
        host = registered['host']
        sdk = (self.store.hosts().get(host) or {}).get('android_sdk')
        if not sdk:
            raise Refused(f'主機 {host} 在 {HOSTS_FILE} 沒有 android_sdk，vm 不知道用哪個 Android SDK 開機。'
                          '請使用者補上那台的 android_sdk（與 java_home）後再試。')
        return {'avd': avd, 'avd_home': folder, 'sdk': self.host(host).path(sdk).rstrip('/'),
                'memory_gb': round(float(registered['memory_gb']) + ANDROID_OVERHEAD_GB, 2),
                'cores': int(registered['cores']), 'host': host}

    def core_count(self, extra, registered, host):
        """The cores an emulator boots with (see emulator_cores). On another host its AVD was
        checked against the android maximum when it was made, so -cores may not ask for more
        than it was registered with."""
        count = emulator_cores(extra, registered)
        if host != LOCAL and registered and count > registered:
            raise Refused(f'--emulator-args 的 -cores {count} 超過這台模擬器登記的 {registered} 核心'
                          f'（vm add android 時依 android 的最高值檢查過）。拿掉 -cores 或改小再試。')
        return count

    def pin_emulator(self, units, leases, key, host, count, need, current):
        """Core numbers for an emulator about to boot on `host`: the lowest `count` free cores
        there, after the memory, limit and core checks of that host. Their cpuset text."""
        chosen = self.cores_for(units, key, host, count)
        self.admit(units, leases, key, need, current, host, (set(chosen), 0))
        return cpuset_text(chosen)

    def borrow_android(self, key, purpose, hours, who, extra):
        avd = avd_of(key)
        what = command_name(key)
        with self.store.locked():
            machines, leases, current = self.store.machines(), self.store.leases(), now()
            free_or_refuse(leases, key, who)
            host, info = self.avd_or_refuse(avd)
            android = self.android_on(host)
            procs = self.processes_or_refuse(android)
            if any(p['avd'] == avd for p in procs):
                procs = self.clear_unleased(key, procs, who, host)
            units = self.units(machines, leases, procs if host == LOCAL else ())
            cores = self.pin_emulator(units, leases, key, host,
                                      self.core_count(extra, info['cores'], host),
                                      info['memory_gb'], current)
            port = self.free_port(leases, procs, key, host=host)
            leases[key] = {**new_lease(who, purpose, current, hours, None),
                           **android_fields(info, port, extra),
                           'lease_id': secrets.token_hex(8), 'adb_port': None,
                           'adb_pid': None, 'adb_started_at': None, 'cores': cores}
            if host != LOCAL:
                leases[key]['host'] = host
            leases[key]['adb_port'] = self.free_adb_port(leases, key)
            self.store.log('borrow', key, who, purpose + ('' if host == LOCAL else f'（主機 {host}）'),
                           who)
            error = self.boot_android(key, leases, info, port, extra, who)
            expires = taipei(parse(leases[key]['expires_at']))
        if error:
            raise Refused(f'{key} 開機失敗，借用保留（到期 {expires}）：{error}。'
                          f'可以再試 vm start {what}，不用了請 vm return {what}。')
        at = '' if host == LOCAL else (f'在主機 {host} 上（vm adb 經 SSH 在那台執行；install、push '
                                       '的檔案從你這台拿，pull 的檔案存回你這台），')
        return (f'已借用 {key}，{at}模擬器名稱 emulator-{port}，固定核心 {cores}，到期 {expires}。'
                f'一律用 vm adb {what} -- <adb 參數> 操作，例如 vm adb {what} -- install app.apk；'
                f'開機要一兩分鐘，可用 vm adb {what} -- wait-for-device 等它。不要直接下 adb，'
                f'也不要自己設定 adb 相關的環境變數。用完請 vm return {what}。')

    def adb(self, name, args, human, avd=None):
        """Run adb for the caller's own emulator through the lease's own server: vm adds
        `-P <server port> -s <serial>` and the isolation environment. The exit code of adb.
        pull, push and install are tried again (at most ADB_RETRIES times) when the emulator's
        link to its server dropped; see `adb_retry`. A pull whose size check fails ends with
        1 even though adb said 0. For an emulator on another host adb runs there over SSH, and
        the files of install and push are copied there first (once, also across retries) and
        the file of pull copied back here; see Transfer."""
        who = caller(human)
        key = target(name, avd)
        if not is_android(key):
            raise Refused('vm adb 只用在 Android 模擬器：vm adb android --avd <名稱> -- <adb 參數>。')
        at = adb_args_or_refuse(args)
        word = args[at]
        host = lease_host(self.store.leases().get(key))
        if host != LOCAL and word in REMOTE_REFUSED_FILE_COMMANDS:
            raise Refused(f'{key} 在主機 {host} 上，vm adb 只會替 install、push、pull 搬檔案；{word} 要讀'
                          f'你這台的檔案，在那台用不到。改用 install（一次一個 APK）或 push。')
        if word not in ADB_RETRY_COMMANDS:
            lease, _ = self.adb_attempt(key, who, args, None, False)
            argv, env = self.android_of(lease).adb_command(lease, ['-s', lease['serial'], *args])
            try:
                return subprocess.run(argv, env=env).returncode
            except OSError as exc:
                raise Refused(f'無法執行 adb：{exc}') from exc
        transfer = Transfer(word, args[:at], args[at + 1:]) if host != LOCAL else None
        try:
            return self._adb_retrying(key, who, args, at, word, transfer)
        finally:
            if transfer:
                transfer.cleanup()

    def _adb_retrying(self, key, who, args, at, word, transfer):
        code, lease_id = 1, None
        for attempt in range(ADB_RETRIES + 1):
            try:
                lease, before = self.adb_attempt(key, who, args, lease_id, True)
            except Refused as exc:
                if attempt == 0:
                    raise
                print(f'vm：重試前核對沒過，不再重試：{exc}', file=sys.stderr)
                return code or 1  # the last attempt failed even when adb said 0 (size check)
            lease_id = lease['lease_id']
            android = self.android_of(lease)
            words = args
            if transfer:
                words = transfer.ready(android, self.lease_tmp(lease), attempt)
            argv, env = android.adb_command(lease, ['-s', lease['serial'], *words])
            try:
                code, out, err = run_teed(argv, env)
            except OSError as exc:
                raise Refused(f'無法執行 adb：{exc}') from exc
            if code == 0 and transfer and word == 'pull':
                problem = transfer.fetch()
                if problem:
                    print(f'vm：{problem}', file=sys.stderr)
                    return 1
            verdict, note = self.adb_retry(lease, word, args[at + 1:], code, out, err, before)
            if verdict == 'done':
                return code
            if verdict == 'stop' or attempt == ADB_RETRIES:
                if note:
                    print(f'vm：{note}', file=sys.stderr)
                if verdict == 'retry':
                    print(f'vm：重試 {ADB_RETRIES} 次仍失敗，結束碼沿用最後一次。', file=sys.stderr)
                return code if code else 1
            print(f'vm：{note}，第 {attempt + 1}/{ADB_RETRIES} 次重試 {word}。', file=sys.stderr)
        return code

    def adb_attempt(self, key, who, args, lease_id, check_list):
        """Every check before adb goes through the lease's server, under the lock: the
        caller's lease (unchanged from `lease_id` on a retry), a running emulator on its
        recorded port, the server check, and with `check_list` the device-list check (an extra
        device stops the lease). (lease copy, own transport id)."""
        what = command_name(key)
        with self.store.locked():
            leases = self.store.leases()
            lease = own_lease(leases, key, who)
            if lease_id and lease.get('lease_id') != lease_id:
                raise Refused(f'{key} 的借用在重試之間換過了（借用編號不同）')
            if not per_lease_server(lease):
                raise Refused(f'{key} 是舊借用，沒有專用 adb 服務。vm return {what} 後重借，'
                              '再用 vm adb。')
            if lease.get('starting'):
                raise Refused(f'{key} 上一次開機沒有完成。先 vm start {what}。')
            if lease.get('stop_failed'):
                raise Refused(f'{key} 正在處理關機失敗，看守會重試；用 vm list {what} 看結果。')
            android = self.android_of(lease)
            procs = self.processes_or_refuse(android)
            ports = {p['port'] for p in procs if p['avd'] == avd_of(key)}
            if not ports:
                raise Refused(f'{key} 沒在執行。先 vm start {what}。')
            if ports != {lease['port']}:
                raise Refused(f'{key} 的模擬器不在借用紀錄的連線埠 {lease["port"]} 上，vm 不送指令。'
                              f'vm return {what} 後重借。')
            error = self.adb_ready(key, leases, who)
            if error:
                raise Refused(error)
            before = None
            if check_list:
                verdict, detail = self.check_devices(key, leases, who)
                if verdict != 'ok':
                    text = self.device_problem(key, lease, verdict, detail, who)
                    if verdict == 'extra':
                        self.fail_boot(key, leases, text, who, action='adb-halted')
                    raise Refused(text)
                before = (android.device_states(lease) or {}).get(lease['serial'], ('', None))
                if before[0] != 'device':
                    raise Refused(f'{key} 的模擬器目前不在服務上可用（{before[0] or "沒有列出"}），'
                                  '稍後再試')
            return dict(lease), before and before[1]

    def adb_retry(self, lease, word, rest, code, out, err, before):
        """What to do after one attempt of pull/push/install: ('done', None), ('retry', why)
        or ('stop', why). A link drop shows as `device ... not found` or a new transport id
        once the emulator is back on its server (waited for up to 5 s). pull is retried on any
        drop and when the written size differs from the device file. push and install are
        retried only when the very first request already found no device, so nothing was
        sent; a drop after that leaves the result uncertain."""
        serial = lease['serial']
        if code == 0:
            if word != 'pull':
                return 'done', None
            problem = self.pull_size_problem(lease, rest)
            return ('done', None) if problem is None else ('retry', problem)
        not_found = f"device '{serial}' not found"
        nothing_sent = not out.strip() and all(not_found in line for line in err.splitlines()
                                               if line.strip()) and not_found in err
        after = self.wait_device(lease, before)
        dropped = not_found in err or after != before  # gone, or back as a new transport
        if not dropped:
            return 'stop', None  # adb's own error: retrying would give the same answer
        if after is None:
            if self.android_of(lease).server(lease)[0] != 'ok':
                return 'stop', (f'{lease["adb_port"]} 埠已不是這筆借用的 adb 服務，vm 不再送指令，'
                                '不再重試')
            return 'stop', (f'{serial} 和它的 adb 服務斷線後，{ADB_REREGISTER_WAIT_SECONDS} 秒內沒有'
                            '重新出現，不再重試')
        why = f'{serial} 和它的 adb 服務斷線（transport {before}→{after}），已重新連上'
        if word == 'pull' or nothing_sent:
            return 'retry', why
        return 'stop', (f'{why}，但 {word} 在斷線前已經送出，結果不確定（可能已部分或全部完成）。'
                        '請自己確認裝置上的狀態再決定要不要重下指令')

    def wait_device(self, lease, before):
        """The emulator's transport id once it is listed as `device` on the lease's server:
        for the first ADB_DROP_SETTLE_SECONDS only a transport other than `before` counts (a
        dropped link can stay listed for a moment), after that any. None when it is not back
        within ADB_REREGISTER_WAIT_SECONDS, or when the port is no longer the lease's server."""
        start = time.monotonic()
        android = self.android_of(lease)
        while True:
            if android.server(lease)[0] != 'ok':
                return None
            state = (android.device_states(lease) or {}).get(lease['serial'])
            waited = time.monotonic() - start
            if state and state[0] == 'device' and (state[1] != before
                                                   or waited >= ADB_DROP_SETTLE_SECONDS):
                return state[1]
            if waited >= ADB_REREGISTER_WAIT_SECONDS:
                return None
            time.sleep(0.25)

    def pull_size_problem(self, lease, rest):
        """None when the pulled file has the size of the device file (or cannot be compared
        because several files or a folder were pulled); else what is wrong."""
        paths = pull_paths(rest)
        if paths is None:
            return None
        remote, local = paths
        if os.path.isdir(local):
            local = os.path.join(local, os.path.basename(remote.rstrip('/')))
        android = self.android_of(lease)
        if android.server(lease)[0] != 'ok':
            return '服務埠已不是這筆借用的 adb 服務，無法核對大小'
        result = android.adb(lease, ['-s', lease['serial'], 'shell', 'stat', '-L', '-c',
                                     '%s:%F', shlex.quote(remote)])
        size, _, kind = result.stdout.strip().partition(':')
        if result.returncode or not size.isdigit():
            return f'讀不到裝置上 {remote} 的大小，無法核對'
        if kind != 'regular file':
            return None
        try:
            written = os.path.getsize(local)
        except OSError:
            return f'找不到寫出的 {local}'
        if written != int(size):
            return f'寫出的 {local} 是 {written} 位元組，裝置上是 {size} 位元組'
        return None

    def adb_ready(self, key, leases, by):
        """Check the lease's server right before adb goes through it. Its own server: record
        PID and start time. Gone: start it again, isolated, and wait for the emulator to show
        up. Another program on the port: touch nothing and notify. None when adb may go."""
        lease = leases[key]
        what = command_name(key)
        android = self.android_of(lease)
        state, detail = android.server(lease)
        if state == 'ok':
            if detail != lease.get('adb_pid'):
                self.record_server(key, leases, detail, android.started_at(detail))
            return None
        if state == 'unknown':
            return f'{detail}，無法確認 adb 服務是不是這筆借用的，這次不送 adb 指令。稍後再試。'
        if state == 'foreign':
            text = self.port_taken(key, lease, detail, by)
            self.store.save_leases(leases)
            return f'{text}。等占用的程式結束後再試，或 vm return {what} 後重借。'
        try:
            self.record_server(key, leases, *android.start_server(lease))
        except ServerError as exc:
            return f'{key} 的 adb 服務不見了，重開失敗：{exc}'
        self.store.log('adb-restart', key, lease['borrower'],
                       f'adb 服務不見了，已在埠 {lease["adb_port"]} 以隔離環境重開', by)
        error = self.wait_registration(key, leases, by)
        if error:
            self.fail_boot(key, leases, error, by)
            return f'{error}。可以 vm start {what} 重開。'
        return None

    def lease_cores(self, lease):
        """The core count of an emulator lease: the AVD's registered or configured cores, else
        the number pinned at its last boot."""
        avd = lease.get('avd')
        registered = self.store.avds().get(avd) if avd else None
        if registered and registered.get('host') == lease.get('host'):
            return registered['cores']
        if lease_host(lease) == LOCAL and avd:
            try:
                return self.android.find(avd)['cores']
            except Refused:
                pass
        return len(cpu_set(lease.get('cores') or '')) or None

    def forget_unleased(self, key):
        state = self.store.state()
        seen = state.get('android_unleased') or {}
        if key in seen:
            seen.pop(key)
            state['android_unleased'] = seen
            self.store.save_state(state)

    def extend(self, name, hours, human, avd=None):
        who = caller(human)
        hours = hours_or_refuse(hours)
        key = target(name, avd)
        with self.store.locked():
            machines, leases, current = self.store.machines(), self.store.leases(), now()
            if not is_android(key):
                machine_or_refuse(machines, key)
            lease = own_lease(leases, key, who)
            new = max(parse(lease['expires_at']), current) + dt.timedelta(hours=hours)
            limit = current + dt.timedelta(hours=MAX_HOURS)
            if new > limit:
                raise Refused(f'延長後到期 {taipei(new)}，超過現在起 {MAX_HOURS:g} 小時'
                              f'（最晚 {taipei(limit)}）。改用較短的 --hours。')
            lease['expires_at'] = iso(new)
            lease['warned'] = False
            if lease.get('stop_failed'):  # keep the extended lease once the retry stops it
                lease['stop_failed']['release'] = False
            self.store.save_leases(leases)
            self.store.log('extend', key, who, f'到期改為 {iso(new)}', who)
        return f'{key} 延長到 {taipei(new)}。'

    def return_(self, name, human, avd=None):
        who = caller(human)
        key = target(name, avd)
        with self.store.locked():
            machines, leases = self.store.machines(), self.store.leases()
            if not is_android(key):
                machine_or_refuse(machines, key)
            lease = own_lease(leases, key, who)
            unit = self.unit(key, lease, machines)
            unit.running()  # an unreachable host refuses before anything is changed
            stuck = self.end_tunnels(key, who, '歸還')
            running = unit.running()  # read right before acting
            if running is None and unit.kind == ANDROID:
                raise Refused('讀不到主機的程式清單（ps 失敗），無法確認模擬器狀態，借用保留。'
                              f'稍後再 vm return {command_name(key)}。')
            if running:
                if unit.kind == ANDROID:
                    self.last_device_check(key, leases, who)
                if not stop_machine(self.store, unit, key, lease, self.hcom, '歸還', True, who):
                    raise Refused(f'{key} 關機失敗，借用保留，看守程式會每輪重試；'
                                  f'用 vm list {command_name(key)} 看結果。')
            else:
                leases.pop(key)
                self.store.save_leases(leases)
                self.store.log('return', key, who, '歸還（未在執行）', who)
        if stuck:
            return (f'已歸還 {key}，機器已關機。警告：轉接沒能關掉（{"；".join(stuck)}），看守會每輪再試，'
                    f'關掉前這台不會再借出。')
        return f'已歸還 {key}，機器已關機。'

    def start(self, name, human, avd=None, emulator_args=None):
        who = caller(human)
        key = target(name, avd)
        if not is_android(key):
            docker_only(emulator_args)
        extra = emulator_args_or_refuse(emulator_args) if emulator_args else None
        with self.store.locked():
            machines, leases, current = self.store.machines(), self.store.leases(), now()
            if not is_android(key):
                machine_or_refuse(machines, key)
            lease = own_lease(leases, key, who)
            unit = self.unit(key, lease, machines)
            if is_android(key):
                procs = self.processes_or_refuse(unit.android)
                if lease.get('starting'):  # a boot that never finished: clean it up first
                    self.fail_boot(key, leases, '上一次開機中途被中斷', who)
                    procs = self.processes_or_refuse(unit.android)
                ports = {p['port'] for p in procs if p['avd'] == unit.avd}
                if ports:
                    port = ports.pop() if len(ports) == 1 else None
                    if port and port != lease.get('port'):  # restarted elsewhere: follow it
                        lease.update(port=port, serial=f'emulator-{port}')
                        self.store.save_leases(leases)
                    return f'{key} 已經在執行。' + ('' if per_lease_server(lease) else
                                                 '這筆是舊借用，沒有專用 adb 服務：vm return 後重借'
                                                 '才能用 vm adb。')
                if extra is None:
                    extra = lease.get('emulator_args') or []
                units = self.units(machines, leases, procs if unit.host == LOCAL else ())
                lease['cores'] = self.pin_emulator(units, leases, key, unit.host,
                                                   self.core_count(extra, self.lease_cores(lease),
                                                                   unit.host),
                                                   unit.memory_gb, current)
                port = self.free_port(leases, procs, key, prefer=lease.get('port'),
                                      host=unit.host)
                if not per_lease_server(lease):  # an old lease boots under its own server from now on
                    lease.update(lease_id=secrets.token_hex(8), adb_port=None, adb_pid=None,
                                 adb_started_at=None)
                lease['adb_port'] = self.free_adb_port(leases, key, prefer=lease.get('adb_port'))
                error = self.boot_android(key, leases, lease, port, extra, who)
                if error:
                    raise Refused(f'{key} 開機失敗，借用保留，可以再試 vm start '
                                  f'{command_name(key)}：{error}')
            else:
                machine = machines[key]
                running = unit.running()
                if running:
                    return '\n'.join([f'{key} 已經在執行。',
                                      *self.config_warnings(machines, key)])
                if running is None:
                    raise Refused(f'{key} 的容器 {machine["container"]} 不存在。'
                                  f'{rebuild_hint(key, machine)}')
                units = self.units(machines, leases)
                self.cores_or_refuse(machines, key, units)
                self.admit(units, leases, key, unit.memory_gb, current, unit.host, unit.cores())
                error = unit.docker.start(machine['container'])
                if error:
                    self.store.log('start-failed', key, who, error, who)
                    raise Refused(f'{key} 開機失敗，借用保留，可以再試 vm start {key}：{error}')
            lease['powered_on_at'] = iso(current)
            self.store.save_leases(leases)
            self.store.log('start', key, who, '借用者開機', who)
            warnings = [] if is_android(key) else self.config_warnings(machines, key)
        serial = (f'（模擬器名稱 {lease["serial"]}，固定核心 {lease.get("cores")}；用 vm adb '
                  f'{command_name(key)} -- <adb 參數> 操作）') if is_android(key) else ''
        return '\n'.join([f'{key} 開機中{serial}。', *warnings])

    def add(self, name, container, memory_gb, ports, ssh_host, purpose, hours, human,
            create_file=None, disk_gb=None, kind=None, host=None):
        who = caller(human)
        hours = hours_or_refuse(hours)
        if not NAME_RE.match(name) or name == ANDROID:
            raise Refused('機器名只能用小寫英數字與連字號，32 字以內，也不能叫 android，例如 win2。'
                          '換個名字再登記。')
        if not CONTAINER_RE.match(container):
            raise Refused(f'容器名稱「{container}」不合 Docker 規則，改用英數字、底線、點或連字號。')
        if not memory_gb > 0:
            raise Refused('記憶體需求要大於 0（單位 G），例如 --memory-gb 16。')
        if not purpose.strip():
            raise Refused('用途是空的。請用 --purpose 寫明用途，例如 --purpose "安裝新系統"。')
        with self.store.locked():
            machines, leases, current = self.store.machines(), self.store.leases(), now()
            if name in machines:
                raise Refused(f'{name} 已經在機器清單上。換個名字，或用 vm borrow {name} 借用。')
            if any(m['container'] == container for m in machines.values()):
                raise Refused(f'容器 {container} 已經登記給別的機器。換一個容器名稱。')
            if self.store.broken:
                raise Refused(self.store.broken)
            if not (self.store.root / MACHINES_FILE).exists() and \
                    (self.store.root / OLD_MACHINES_FILE).exists():
                raise Refused(f'{OLD_MACHINES_FILE} 還沒轉成 {MACHINES_FILE}（原因見上面的訊息）。'
                              f'先請使用者處理，再登記新機器。')
            host_name = host or LOCAL
            where = self.host(host_name)
            if host_name != LOCAL and self.store.hosts_broken:
                raise Refused(self.store.hosts_broken)
            entry = {'container': container, 'memory_gb': memory_gb,
                     'ports': ports, 'ssh_host': ssh_host, 'folder': name}
            if host_name != LOCAL:
                entry['host'] = host_name
            root = self.store.root if host_name == LOCAL else where.vm_root
            create = self.create_section(name, entry, create_file, root)
            entry['kind'] = self.kind_or_refuse(kind, create)
            kinds = (self.store.hosts().get(host_name) or {}).get('kinds')
            if kinds is not None and entry['kind'] not in kinds:
                raise Refused(f'主機 {host_name} 只放 {"、".join(kinds) or "（沒有種類）"} 機器（{HOSTS_FILE} 的 '
                              f'kinds），不能登記 {entry["kind"]}。改登記到別台主機，或請使用者改 kinds。')
            entry['disk_gb'] = disk_or_refuse(disk_gb, create, entry['kind'], self.store.root)
            if entry['kind'] == 'macos':
                if host_name != LOCAL:
                    raise Refused(f'macOS 機器只能登記在這台主機（{LOCAL}），不能放在 {host_name}。')
                entry['disk_gb'] = mac_disk_or_refuse(entry['disk_gb'], create, self.store.root,
                                                      human)
            entry['create'] = create
            resources_or_refuse(self.store.rules, entry, human)
            self.host_disk_or_refuse(name, entry['disk_gb'], host_name, machines)
            (self.store.root / name).mkdir(parents=True, exist_ok=True)
            self.store.add_machine(name, entry)
            leases[name] = new_lease(who, purpose, current, hours, None)
            expires = parse(leases[name]['expires_at'])
            self.store.save_leases(leases)
            self.store.log('add', name, who, purpose, who)
        script = self.store.root / name / CREATE_SCRIPT
        added = f'已登記 {name}，你是借用者（到期 {taipei(expires)}），尚未開機。'
        if host_name == LOCAL:
            return '\n'.join([added, f'{script} 已由 {MACHINES_FILE} 產生。下一步：bash {script} 建立容器'
                                     f'（docker create，不開機），再用 vm start {name} 開機。',
                              *self.keep_add(name, container)])
        try:
            built = self.build(name, who)
        except Refused as exc:
            raise Refused(f'{added}但在主機 {host_name} 建立容器沒有完成：{exc} '
                          f'處理後用 vm create {name} 再建立（不要自己到 {host_name} 執行 create.sh）。') \
                from None
        return '\n'.join([added, *built])

    def add_android(self, avd, host, memory_gb, cores, disk_gb, image=None, device=None,
                    human=False):
        """Create an AVD on another host with avdmanager there and register it (the avds
        section of machines.yaml): hw.ramSize, hw.cpu.ncore and the data partition from the
        given sizes, after the android rules (min/max), the host's kinds, a name no host has
        yet, and the host's disk checks. Emulators on this controller are still made with
        avdmanager directly."""
        who = caller(human)
        if not host or host == LOCAL:
            raise Refused('這台的模擬器照舊用 avdmanager create avd 建立，不經 vm add。vm add android 只用在'
                          '別台主機：vm add android --host <主機> --avd <名稱> --memory-gb <G> --cores <N> '
                          '--disk-gb <G>。')
        if not avd or not AVD_RE.match(avd):
            raise Refused('用 --avd 給模擬器名稱（英數字、點、底線、連字號，64 字以內），例如 --avd lab-a35。')
        missing = [flag for flag, value in (('--memory-gb', memory_gb), ('--cores', cores),
                                            ('--disk-gb', disk_gb)) if value is None]
        if missing:
            raise Refused(f'少了 {"、".join(missing)}：模擬器的記憶體（hw.ramSize，G）、核心數與資料分割大小（G）。')
        if not memory_gb > 0 or not disk_gb > 0 or not cores > 0:
            raise Refused('--memory-gb、--cores、--disk-gb 都要大於 0。')
        image = image or DEFAULT_ANDROID_IMAGE
        device = device or DEFAULT_ANDROID_DEVICE
        if not IMAGE_RE.match(image):
            raise Refused(f'--image {image} 要寫成 sdkmanager 的名稱，例如 {DEFAULT_ANDROID_IMAGE}。')
        if not DEVICE_RE.match(device):
            raise Refused(f'--device {device} 要是 avdmanager list device 裡的名稱，例如 {DEFAULT_ANDROID_DEVICE}。')
        with self.store.locked():
            machines = self.store.machines()
            if self.store.broken:
                raise Refused(self.store.broken)
            hosts = self.store.hosts()
            if self.store.hosts_broken:
                raise Refused(self.store.hosts_broken)
            if host not in hosts:
                raise Refused(f'主機 {host} 不在 {HOSTS_FILE} 裡。先用 vm host add {host} 登記。')
            entry = hosts[host] or {}
            kinds = entry.get('kinds')
            if kinds is not None and ANDROID not in kinds:
                raise Refused(f'主機 {host} 只放 {"、".join(kinds) or "（沒有種類）"} 機器（{HOSTS_FILE} 的 kinds），'
                              f'不能放 Android 模擬器。改放別台主機，或請使用者改 kinds。')
            if not entry.get('android_sdk') or not entry.get('java_home'):
                raise Refused(f'主機 {host} 在 {HOSTS_FILE} 沒有 android_sdk 或 java_home，vm 不知道用哪個 Android '
                              'SDK 與 JDK 建立模擬器。先在那台備妥（見 vm 技能「多台主機」），再請使用者補上這兩欄。')
            resources_or_refuse(self.store.rules, {'kind': ANDROID, 'memory_gb': memory_gb,
                                                   'disk_gb': disk_gb, 'create': {'cpus': cores}},
                                human)
            if avd in self.store.avds():
                raise Refused(f'模擬器 {avd} 已經登記在主機 {self.store.avds()[avd]["host"]}。換個名稱。')
            places = self.avd_inventory(host)['places'].get(avd)
            if places:
                raise Refused(f'模擬器名稱 {avd} 已經在 {"、".join(sorted(places))} 上，名稱在所有主機間不能重複。'
                              '換個名稱再建立。')
            self.host_disk_or_refuse(avd, disk_gb, host, machines)
            where = self.host(host)
            disk = f'{disk_gb:g}G' if float(disk_gb).is_integer() else f'{round(disk_gb * 1024)}M'
            result = where.run(None, 'sh', [
                '-c', AVD_CREATE_SCRIPT, AVD_CREATE_NAME, where.path(entry['android_sdk']).rstrip('/'),
                where.path(entry['java_home']).rstrip('/'), f'{self.remote_root(host)}/{REMOTE_AVD_FOLDER}',
                avd, image, device, str(round(memory_gb * 1024)), str(cores), disk], timeout=600)
            if result.returncode or 'ok' not in result.stdout.split():
                raise Refused(f'在主機 {host} 上建立模擬器 {avd} 失敗：'
                              f'{(result.stderr or result.stdout).strip()[-600:]}')
            registered = {'host': host, 'memory_gb': memory_gb, 'cores': cores,
                          'disk_gb': disk_gb, 'image': image, 'device': device}
            self.store.add_avd(avd, registered)
            self.store.log('add', ANDROID_PREFIX + avd, who,
                           f'主機 {host} 建立模擬器：' + json.dumps(registered, ensure_ascii=False), who)
        return (f'已在主機 {host} 建立並登記模擬器 {avd}（記憶體 {memory_gb:g}G、{cores} 核心、資料分割 '
                f'{disk_gb:g}G，{image}）。要用請 vm borrow android "<用途>" --avd {avd}。')

    def host_disk_or_refuse(self, name, disk_gb, host_name, machines):
        """Refuse a new machine whose disk cap does not fit its host: the caps of the machines
        already registered there plus this one must stay within the host's disk limit, and the
        host's real free disk must hold this cap plus the 50G margin."""
        cap = self.limits_of(host_name).get('disk_gb')
        if cap is not None:
            used = self.disk_used(host_name, machines)
            if used + disk_gb > cap + 1e-6:
                raise Refused(f'主機 {host_name} 分給虛擬機的硬碟上限是 {cap:g}G：已登記的機器共 {used:g}G＋'
                              f'{name} 的 {disk_gb:g}G＝{used + disk_gb:g}G，超過上限。改小 --disk-gb'
                              f'（不能低於最低值）或改登記到別台主機。')
        if host_name == LOCAL:
            free = free_disk_gb(self.store.root)
            at = '主機'
        else:
            free = self.host(host_name).probe()['disk_free_gb']
            at = f'主機 {host_name} 的'
        if free < disk_gb + DISK_MARGIN_GB:
            raise Refused(f'{at}硬碟不夠登記 {name}：剩 {math.floor(free * 10) / 10:.1f}G，需要這台的硬碟上限 '
                          f'{disk_gb:g}G＋保留 {DISK_MARGIN_GB:g}G＝'
                          f'{disk_gb + DISK_MARGIN_GB:g}G。先清出空間'
                          f'或改小 --disk-gb（不能低於最低值）再登記。')

    def kind_or_refuse(self, kind, create):
        """The machine kind from --kind, else guessed from the image (dockur/windows,
        Docker-OSX); refused when neither names a kind in the rules."""
        kinds = [k for k in self.store.rules if k != ANDROID]
        guess = image_kind(create['image'])
        if kind is not None and guess is not None and kind != guess:
            raise Refused(f'映像 {create["image"]} 是 {guess}，和 --kind {kind} 不合。拿掉 --kind 或改成 '
                          f'{guess} 再登記。')
        kind = kind or guess
        if kind is None or kind == ANDROID or kind not in self.store.rules:
            what = f'機器種類 {kind}' if kind else f'從映像 {create["image"]} 看不出機器種類'
            raise Refused(f'{what}不在 {MACHINES_FILE} 的 rules 裡。用 --kind 指定'
                          f'（{"、".join(kinds) or "rules 是空的"}）；新種類請使用者先在 rules '
                          f'加上它的最低／最高資源。')
        return kind

    def create_section(self, name, entry, create_file, root=None):
        """The create section of a new machine, read from the docker create command it is
        built with; paths in it lie under `root`, the data root of the machine's host."""
        root = root or self.store.root
        hint = (f'把建立容器的 docker create 指令（照官方說明，容器名稱 {entry["container"]}、'
                f'掛載只用 {Path(str(root)) / name} 底下、連線埠只綁 127.0.0.1 並用登記的埠、'
                f'--memory 與 --memory-swap 等於 --memory-gb、--cpuset-cpus 選不重疊的核心，'
                f'密碼用 --env-file 指向 ssh/ 底下的檔案）存成檔案，用 --create-file 給 vm add。')
        if not create_file:
            raise Refused(f'少了 --create-file。{hint}')
        try:
            text = Path(create_file).expanduser().read_text()
        except OSError as exc:
            raise Refused(f'讀不到 {create_file}（{exc.strerror}）。{hint}') from None
        try:
            return parse_create(text, root, name, entry)
        except ConfigError as exc:
            raise Refused(f'{create_file} 的 docker create 指令不能用：{exc} 修正後再執行 vm add。') \
                from None

    def keep_add(self, name, container):
        """Puts a new machine's container on the docker-clean keep list; lines to show."""
        try:
            path = keep_list_path()
            added = keep_list_add(path, container)
        except (ConfigError, OSError, RealHostBlocked) as exc:
            self.store.log('keep-list', name, None, f'沒加入：{exc}', 'vm')
            return [f'警告：{exc}，{container} 沒加進 docker-clean 保留清單；停機久了可能被清理工具'
                    f'刪掉。請使用者把它加到 keep.container_names。']
        if added:
            self.store.log('keep-list', name, None, f'{container} 加入 {path}', 'vm')
            return [f'{container} 已加進 docker-clean 保留清單 {path}。']
        return [f'{container} 已在 docker-clean 保留清單 {path}。']

    # ------------------------------------------------------------ containers on another host

    def create(self, name, human):
        """Create the container of a borrowed machine on another host (vm create)."""
        who = caller(human)
        machines, leases = self.store.machines(), self.store.leases()
        if name == ANDROID or is_android(name):
            raise Refused('vm create 只用在別台主機上的 Docker 機器；模擬器用 vm add android。')
        machine = machine_or_refuse(machines, name)
        own_lease(leases, name, who)
        if machine_host(machine) == LOCAL:
            raise Refused(f'{name} 在這台主機上：照 ~/vm/{machine_folder(name, machine)}/{CREATE_SCRIPT} '
                          f'建立容器（只建立不開機），再 vm start {name}。vm create 只用在別台主機上的機器。')
        return '\n'.join(self.build(name, who))

    def build(self, name, who):
        """Create machine `name`'s container on its host from its create section, without
        booting it; lines to show. The image comes first, outside the lock (a first download
        may take long). Then, under the lock: the mounted folders are made, each env file
        (passwords) is copied from this controller to <vm_root>/.tmp/ there, docker create
        reads it, and it is shredded whether that worked or not. Ports stay bound to that host's
        127.0.0.1 (the create section allows nothing else)."""
        machine = machine_or_refuse(self.store.machines(), name)
        host = self.host(machine_host(machine))
        docker = Docker(host)
        try:
            error = docker.ensure_image(machine['create']['image'])
        except HostError as exc:
            raise Refused(f'在主機 {host.name} 準備映像 {machine["create"]["image"]} 時失敗（{exc.why}），'
                          f'沒有建立容器。連回後再 vm create {name}。') from None
        if error:
            raise Refused(f'主機 {host.name} 取不到映像 {machine["create"]["image"]}：{error}。'
                          f'沒有建立容器；處理後再 vm create {name}。')
        with self.store.locked():
            machines, leases = self.store.machines(), self.store.leases()
            machine = machine_or_refuse(machines, name)
            own_lease(leases, name, who)
            container = machine['container']
            try:
                if docker.running(container) is not None:
                    raise Refused(f'主機 {host.name} 上已經有容器 {container}，vm 不覆蓋。'
                                  f'是這台的容器就直接 vm start {name}；不是的話請使用者處理。')
                texts = []
                for rel in machine['create'].get('env_files', []):
                    try:
                        texts.append((self.store.root / rel).read_text())
                    except OSError as exc:
                        raise Refused(f'讀不到 env 檔 {self.store.root / rel}（{exc.strerror}），'
                                      f'沒有建立容器。') from None
                notes = self.create_on_host(name, machine, host, docker, texts)
            except HostError as exc:
                self.store.log('create-failed', name, who, f'主機 {host.name}：{exc.why}', who)
                raise Refused(f'在主機 {host.name} 建立 {name} 的途中失敗（{exc.why}），容器可能建好了也可能'
                              f'沒有。傳過去的密碼暫存檔若還在，連回後 vm 第一次接觸 {host.name} 時會先清掉。'
                              f'連回後先 vm status {name}：顯示「容器未建立」才再 vm create {name}。') from None
            except Refused as exc:
                self.store.log('create-failed', name, who, str(exc), who)
                raise
            self.store.log('create', name, who, f'在主機 {host.name} 建立容器 {container}', who)
        lines = [f'已在主機 {host.name} 建立容器 {container}（只建立，沒有開機；連接埠只綁那台的 '
                 f'127.0.0.1）。下一步 vm start {name} 開機。', *notes]
        return lines + self.keep_add_remote(name, host, container)

    def create_on_host(self, name, machine, host, docker, texts):
        """The steps of build() on the host, under the lock; warning lines. Every password copy
        is shredded before this returns or raises; one that cannot be (the connection dropped)
        stays until the next sweep."""
        create = machine['create']
        uploaded, notes = [], []
        try:
            volumes = [os.path.normpath(v) for v in create.get('volumes', {})]
            result = host.script(PREPARE_SCRIPT, PREPARE_NAME, [host.vm_root, *volumes])
            root = (result.stdout.strip().splitlines() or [''])[-1]
            if result.returncode or not root.startswith('/'):
                raise Refused(f'在主機 {host.name} 準備資料夾 {host.vm_root} 失敗：'
                              f'{failure(result)}。沒有建立容器。')
            for i, text in enumerate(texts):
                file_name = f'{SECRET_PREFIX}{name}-{secrets.token_hex(4)}-{i}'
                path = f'{root}/{REMOTE_TMP}/{file_name}'
                uploaded.append(path)  # before sending: a dropped link may leave part of it
                result = host.script(PUT_SECRET_SCRIPT, PUT_SECRET_NAME, [root, file_name],
                                     input=text)
                if result.returncode:
                    raise Refused(f'把 env 檔傳到主機 {host.name} 失敗：{failure(result)}。沒有建立容器。')
            error = docker.create(create_args(name, machine, root, env_paths=uploaded))
            if error:
                raise Refused(f'主機 {host.name} 上的 docker create 失敗：{error}')
        finally:
            if uploaded:
                notes.extend(self.shred_on_host(name, host, uploaded))
        return notes

    def shred_on_host(self, name, host, paths):
        """Shred the password copies on the host; warning lines when they could not be."""
        try:
            result = host.script(SHRED_SCRIPT, SHRED_NAME, paths)
            if result.returncode == 0:
                return []
            why = failure(result, 200)
        except HostError as exc:
            why = exc.why
        self.store.log('tmp-left', name, None, f'主機 {host.name} 上的密碼暫存檔沒刪掉（{why}），'
                       '下次接觸那台時清除', 'vm')
        return [f'警告：主機 {host.name} 上的密碼暫存檔這次沒刪掉（{why}）；vm 下次接觸 {host.name} 時會先清掉。']

    def keep_add_remote(self, name, host, container):
        """Put the container on the host's own docker-clean keep list when it has one."""
        where = f'主機 {host.name} 的 {REMOTE_KEEP_LIST}'
        try:
            result = host.script(KEEP_READ_SCRIPT, KEEP_READ_NAME, [REMOTE_KEEP_LIST])
            if result.returncode == 3:
                return [f'{where} 不存在（那台沒有 docker-clean），不用加保留清單。']
            if result.returncode:
                raise ConfigError(f'讀不到 {where}：{failure(result, 200)}')
            after = keep_list_text(result.stdout, container, where)
            if after is None:
                return [f'{container} 已在 {where}。']
            result = host.script(KEEP_WRITE_SCRIPT, KEEP_WRITE_NAME, [REMOTE_KEEP_LIST],
                                 input=after)
            if result.returncode:
                raise ConfigError(f'寫不進 {where}：{failure(result, 200)}')
        except (ConfigError, HostError) as exc:
            why = exc.why if isinstance(exc, HostError) else str(exc)
            self.store.log('keep-list', name, None, f'沒加入：{why}', 'vm')
            return [f'警告：{why}，{container} 沒加進 {where}；停機久了可能被清理工具刪掉。'
                    f'請使用者把它加到 keep.container_names。']
        self.store.log('keep-list', name, None, f'{container} 加入{where}', 'vm')
        return [f'{container} 已加進{where}。']

    # ------------------------------------------------------------ tunnels (vm tunnel)

    def tunnel(self, name, human, close=False):
        """Open (or with `close`, close) the borrower's SSH forward to a machine on another
        host: one `ssh -f -N` process forwarding each of the machine's ports from 127.0.0.1
        here to 127.0.0.1 there, recorded in the lease by PID and start time."""
        who = caller(human)
        if name == ANDROID or is_android(name):
            raise Refused('vm tunnel 只用在別台主機上的 Docker 機器；模擬器用 vm adb 操作。')
        with self.store.locked():
            machines, leases = self.store.machines(), self.store.leases()
            machine = machine_or_refuse(machines, name)
            lease = own_lease(leases, name, who)
            if close:
                if not lease.get('tunnels'):
                    return f'{name} 沒有 vm 開的轉接。'
                errors = self.end_tunnels(name, who, '借用者關閉')
                if errors:
                    raise Refused(f'{name} 的轉接沒能全部關掉（{"；".join(errors)}）；看守會每輪再試。')
                return f'已關閉 {name} 的轉接。'
            if lease.get('stop_failed'):
                raise Refused(f'{name} 正在等關機（{lease["stop_failed"]["reason"]}），不開轉接。'
                              f'用 vm status {name} 看結果。')
            host_name = machine_host(machine)
            if host_name == LOCAL:
                raise Refused(f'{name} 在這台主機上，連接埠已在本機 127.0.0.1，不用轉接；'
                              f'vm status {name} 列出連線方式。')
            ports = machine.get('ports') or {}
            if not ports:
                raise Refused(f'{name} 沒有登記連接埠（machines.yaml 的 ports），沒有東西可轉接。')
            procs = self.android.all_processes()
            if procs is None:
                raise Refused('讀不到程式清單（ps 失敗），無法確認既有的轉接。稍後再試。')
            records = lease.get('tunnels') or []
            alive = [r for r in records if tunnel_alive(r, procs)]
            if alive:
                return '\n'.join([f'{name} 的轉接已經開著：', *tunnel_lines(alive, host_name)])
            if records:  # ended on its own (e.g. the link dropped): open a new one
                lease.pop('tunnels')
                self.store.save_leases(leases)
                self.store.log('tunnel-gone', name, who, '轉接程式已自行結束', who)
            busy = self.android.listeners()
            if busy is None:
                raise Refused('讀不到本機正在用的連接埠（ss 失敗），沒有開轉接。稍後再試。')
            taken = set(busy) | self.tunnel_ports_taken() | {
                port for m in machines.values() if machine_host(m) == LOCAL
                for port in (m.get('ports') or {}).values()}
            pairs = {}
            for label, remote in ports.items():
                local = next((p for p in [remote, *TUNNEL_PORTS]
                              if p >= 1024 and p not in taken), None)
                if local is None:
                    raise Refused(f'本機沒有空的連接埠可轉接（{TUNNEL_PORTS[0]}–{TUNNEL_PORTS[-1]} 都在用）。')
                taken.add(local)
                pairs[label] = [local, remote]
            host = self.host(host_name)
            host.ensure_swept()  # vm's first contact with that host may be this tunnel
            record = self.open_tunnel(name, host, pairs)
            lease['tunnels'] = [record]
            self.store.save_leases(leases)
            self.store.log('tunnel-open', name, who, '、'.join(
                f'{label} 127.0.0.1:{l} -> {host_name}:127.0.0.1:{r}' for label, (l, r) in pairs.items())
                + f'（pid {record["pid"]}）', who)
        return '\n'.join([f'已開 {name} 的轉接（vm 代開，本機只綁 127.0.0.1）：',
                          *tunnel_lines([record], host_name),
                          f'歸還或到期時 vm 自動關掉；要先關用 vm tunnel {name} --close。'])

    def open_tunnel(self, name, host, pairs):
        """Start the ssh forward and find its process; the lease record, or Refused."""
        words = tunnel_options(host.entry['ssh'], pairs.values())
        argv = command('VM_SSH', 'ssh') + words
        log_path = self.store.root / TUNNEL_DIR / f'{name}.log'
        log_path.parent.mkdir(parents=True, exist_ok=True)
        try:
            with open(log_path, 'w') as log:
                # stderr goes to a file: ssh -f keeps it open in the background, so a pipe
                # would never reach its end.
                result = subprocess.run(argv, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                                        stderr=log, timeout=TUNNEL_START_SECONDS,
                                        start_new_session=True)
        except subprocess.TimeoutExpired:
            raise Refused(f'開轉接時主機 {host.name} {TUNNEL_START_SECONDS} 秒沒有回應，沒有開成。'
                          f'vm host check {host.name} 確認連線後再試。') from None
        except OSError as exc:
            raise Refused(f'無法執行 ssh 開轉接：{exc}') from None
        tail = log_tail(log_path)
        if result.returncode:
            raise Refused(f'轉接沒有開成（ssh 結束碼 {result.returncode}）：{tail or "沒有訊息"}。'
                          f'主機連不上時等它連回；連接埠被占用時再試一次（vm 會換埠）。')
        locals_ = [local for local, _ in pairs.values()]
        deadline = time.monotonic() + TUNNEL_LISTEN_WAIT_SECONDS
        while True:
            found = self.android.listeners() or {}
            owners = {pid for port in locals_ for pid in found.get(port, [])}
            if len(owners) == 1 and None not in owners and all(found.get(p) for p in locals_):
                pid = owners.pop()
                started = self.android.started_at(pid)
                if started:
                    return {'pid': pid, 'started': started, 'ports': pairs,
                            'opened_at': iso(now())}
            if time.monotonic() >= deadline:
                left = self.end_unconfirmed(words)
                raise Refused(f'ssh 回報轉接已開，但找不到聽在 127.0.0.1:{"、".join(map(str, locals_))} 的'
                              f'程式（{tail or "沒有訊息"}），沒有開成。' + (
                                  f'找到的 ssh（pid {"、".join(map(str, left))}）關不掉，請使用者處理。'
                                  if left else '再試一次。'))
            time.sleep(0.2)

    def end_unconfirmed(self, words):
        """End the background ssh whose command line ends with `words` (this tunnel's options,
        forwards and host), whose forward could not be confirmed; the PIDs left running."""
        left = []
        for proc in self.android.all_processes() or ():
            if proc['argv'][-len(words):] == words:
                error = self.close_tunnel({'pid': proc['pid'], 'started': proc['started']})
                if error:
                    left.append(proc['pid'])
        return left

    def tunnel_ports_taken(self):
        """Local ports recorded by any lease's tunnel or a tunnel still being closed."""
        records = [r for lease in self.store.leases().values() for r in lease.get('tunnels') or ()]
        records += self.store.state().get('stray_tunnels') or []
        return {pair[0] for r in records for pair in r['ports'].values()}

    def close_tunnel(self, record):
        """SIGTERM, then SIGKILL, the tunnel's ssh process, each after ps confirms its PID and
        start time; None once it is gone, else the reason."""
        wait = float(os.environ.get('VM_TUNNEL_STOP_WAIT') or TUNNEL_STOP_WAIT_SECONDS)
        for signal_name in ('-TERM', '-KILL'):
            procs = self.android.all_processes()
            if procs is None:
                return '讀不到程式清單（ps 失敗），無法確認轉接是否已關'
            if not tunnel_alive(record, procs):
                return None
            self.android.signal(signal_name, record['pid'])
            deadline = time.monotonic() + wait
            while True:
                procs = self.android.all_processes()
                if procs is not None and not tunnel_alive(record, procs):
                    return None
                if time.monotonic() >= deadline:
                    break
                time.sleep(0.1)
        return f'轉接程式（pid {record["pid"]}）結束不了'

    def end_tunnels(self, name, by, reason):
        """Close every tunnel of `name`'s lease and drop them from it. One that cannot be closed
        is kept in watch-state.json's stray_tunnels: the watcher retries it every round and the
        machine is not lent again until it is gone. The reasons of those that failed."""
        leases = self.store.leases()
        lease = leases.get(name)
        records = lease.pop('tunnels', None) if lease else None
        if not records:
            return []
        self.store.save_leases(leases)
        errors, left = [], []
        for record in records:
            error = self.close_tunnel(record)
            if error:
                errors.append(error)
                left.append({**record, 'machine': name})
        if left:
            state = self.store.state()
            state['stray_tunnels'] = (state.get('stray_tunnels') or []) + left
            self.store.save_state(state)
        self.store.log('tunnel-close', name, lease['borrower'], reason + (
            f'；沒關掉：{"；".join(errors)}' if errors else ''), by)
        return errors

    def close_stray_tunnels(self, only=None):
        """Retry closing the tunnels end_tunnels could not (only machine `only`'s when given);
        those still open."""
        state = self.store.state()
        strays = state.get('stray_tunnels') or []
        if not strays:
            return []
        left = []
        for record in strays:
            if only is not None and record['machine'] != only:
                left.append(record)
                continue
            error = self.close_tunnel(record)
            if error:
                left.append(record)
            else:
                self.store.log('tunnel-close', record['machine'], None,
                               f'先前沒關掉的轉接（pid {record["pid"]}）已關閉', 'vm')
        if left != strays:
            state = self.store.state()
            state['stray_tunnels'] = left
            self.store.save_state(state)
        return [r for r in left if only is None or r['machine'] == only]

    def reclaim(self, name, to_human, hours, purpose, avd=None):
        hours = hours_or_refuse(hours)
        key = target(name, avd)
        told = None  # the lease whose borrower was told; only that one is taken back
        while True:
            with self.store.locked():
                lease = self._reclaimable(key, to_human)
                if told and lease_identity(lease) != lease_identity(told):
                    raise Refused(f'{key} 在通知借用者時已換成另一筆借用，沒有收回。用 vm list '
                                  f'{command_name(key)} 確認後再試。')
                if told or lease.get('human'):
                    return self._reclaim(key, lease, to_human, hours, purpose)
            # Outside the lock, since hcom may hang, and before anything is taken away.
            self.hcom.send(lease['borrower'], f'vm：使用者強制收回了你借的 {key}，'
                           f'機器將{"轉給使用者" if to_human else "關機"}。請停止使用這台機器。')
            told = lease

    def _reclaimable(self, key, to_human):
        machines, lease = self.store.machines(), self.store.leases().get(key)
        if not is_android(key):
            machine_or_refuse(machines, key)
        if not lease:
            raise Refused(f'{key} 沒有人借用，直接用 vm borrow --human {command_name(key)} '
                          '<用途>。')
        if not to_human:
            self.unit(key, lease, machines).running()  # an unreachable host refuses before
            # anyone is told
        return lease

    def _reclaim(self, key, lease, to_human, hours, purpose):
        """Take the lease back, under the lock its caller holds."""
        machines, leases, current = self.store.machines(), self.store.leases(), now()
        self.end_tunnels(key, HUMAN, '強制收回')
        self.store.log('reclaim', key, lease['borrower'], '轉給使用者' if to_human else '關機', HUMAN)
        if to_human:
            kept = {k: v for k, v in lease.items() if k in ANDROID_FIELDS}
            leases[key] = {**new_lease(HUMAN, purpose or '強制收回', current, hours,
                                       lease.get('powered_on_at')), **kept}
            expires = parse(leases[key]['expires_at'])
            self.store.save_leases(leases)
            return f'{key} 已轉給使用者，到期 {taipei(expires)}。'
        unit = self.unit(key, lease, machines)
        if unit.running():  # checked again right before acting
            if not stop_machine(self.store, unit, key, lease, self.hcom, '強制收回', True, HUMAN):
                raise Refused(f'{key} 關機失敗，借用保留，看守程式會每輪重試；'
                              f'用 vm list {command_name(key)} 看結果。')
        else:
            leases.pop(key)
            self.store.save_leases(leases)
            self.store.log('release', key, lease['borrower'], '強制收回（未在執行）', HUMAN)
        return f'{key} 已收回並關機。'

    # ------------------------------------------------------------ host commands

    def inspect_host(self, name, entry, wanted, kinds):
        """Check a host against what vm needs: (limits, problems, lines). `wanted` holds the
        limits given on the command line (missing ones get the suggested value: memory total
        minus 8G, all cores but two, free disk minus 50G); every given limit must fit the
        host's real totals. Another host must also be reachable over SSH without a password,
        run Docker without sudo, give this account read and write access to /dev/kvm, have
        /dev/net/tun, and have the disk limit plus 50G free. Android tools missing on a host
        meant for emulators are only noted. HostDown when SSH cannot reach it. (vm host check
        passes no disk limit: the registered one is not compared with the free disk again,
        since the machines' own disks use it up as they fill.)"""
        host = Host(name, entry, self.store.root, self.sweep)
        problems, lines = [], []
        if host.local:
            memory_gb, _ = host.memory()
            cores = host.cpu_count()
            disk_free = free_disk_gb(self.store.root)
            info = {'root': str(self.store.root)}
        else:
            info = host.probe(entry.get('android_sdk'), entry.get('java_home'))
            memory_gb, cores, disk_free = info['memory_gb'], info['cores'], info['disk_free_gb']
            lines.append(f'SSH：免密碼可連（{entry["ssh"]}），家目錄 {info["home"]}。')
            if info['docker'] != 'ok':
                problems.append('Docker 不能免 sudo 使用' + (
                    '（找不到 docker 指令）' if info['docker'] == 'missing' else
                    '：把這個帳號加進 docker 群組後重新登入'))
            if info['kvm'] != 'ok':
                problems.append('這個帳號不能讀寫 /dev/kvm' + (
                    '（主機沒有 /dev/kvm）' if info['kvm'] == 'missing' else
                    '：請使用者調整裝置權限（例如加進 kvm 群組後重新登入），完成的判準是這個帳號實際讀寫得到'))
            if info['tun'] != 'ok':
                problems.append('沒有 /dev/net/tun（Windows 容器的網路要用）')
        suggested = {'memory_gb': math.floor(memory_gb - RESERVE_GB) if memory_gb else None,
                     'cores': cores - LOCAL_RESERVED_CORES,
                     'disk_gb': math.floor(disk_free - DISK_MARGIN_GB)}
        totals = {'memory_gb': memory_gb, 'cores': cores}
        limits, used_suggestion = {}, []
        for field in HOST_LIMITS:
            value = wanted.get(field)
            label, unit = RULE_NAMES[field], {'cores': ''}.get(field, 'G')
            if value is None:
                value = suggested[field]
                if value is None or value <= 0:
                    problems.append(f'{label}不夠給虛擬機（建議值算出來是 {value}）')
                    continue
                used_suggestion.append(f'{label} {value:g}{unit}')
            elif not value > 0:
                problems.append(f'{label}上限要大於 0')
                continue
            total = totals.get(field)
            if total is not None and value > total + 1e-6:
                problems.append(f'{label}上限 {value:g}{unit} 超過主機實際的 {total:.4g}{unit}')
            limits[field] = value
        if 'disk_gb' in limits and disk_free < limits['disk_gb'] + DISK_MARGIN_GB:
            problems.append(f'硬碟剩 {math.floor(disk_free * 10) / 10:.1f}G，不夠硬碟上限 '
                            f'{limits["disk_gb"]:g}G＋保留 {DISK_MARGIN_GB:g}G')
        if used_suggestion:
            lines.append(f'沒給的上限用建議值：{"、".join(used_suggestion)}'
                         f'（記憶體＝總量−{RESERVE_GB:g}G、核心＝總數−{LOCAL_RESERVED_CORES}、'
                         f'硬碟＝剩餘−{DISK_MARGIN_GB:g}G）。')
        lines.append(f'主機實際：記憶體 {memory_gb:.1f}G、核心 {cores}、硬碟剩 '
                     f'{math.floor(disk_free * 10) / 10:.1f}G（{info["root"]}）。')
        if not host.local and ANDROID in (kinds or []):
            if not entry.get('android_sdk'):
                lines.append('注意：這台要放 Android 模擬器，但沒有給 --android-sdk；模擬器要等 Android SDK 與 '
                             'JDK 備妥並寫進 host.yaml 才能用。')
            for missing in info['android_missing'] + info['java_missing']:
                lines.append(f'注意：Android 環境缺 {missing}；備妥前這台不能放模擬器。')
        return limits, problems, lines, info

    def host_add(self, name, ssh, wanted, kinds, vm_root, android_sdk, java_home, human):
        who = caller(human)
        if not NAME_RE.match(name):
            raise Refused('主機名只能用小寫英數字與連字號，32 字以內，例如 lab。')
        local = name == LOCAL
        if local and (ssh or vm_root or android_sdk or java_home):
            raise Refused(f'{LOCAL} 是這台中控主機，只能給上限與種類（--memory-gb、--cores、--disk-gb、--kinds）。')
        ssh = None if local else (ssh or name)
        if ssh is not None and not SSH_ALIAS_RE.match(ssh):
            raise Refused(f'SSH 名稱「{ssh}」不合規則；用 ~/.ssh/config 裡的 Host 名稱，例如 --ssh lab。')
        for label, path in (('--vm-root', vm_root), ('--android-sdk', android_sdk),
                            ('--java-home', java_home)):
            if path and not path.startswith(('/', '~')):
                raise Refused(f'{label} {path} 要是那台主機上的完整路徑（/ 或 ~ 開頭）。')
        with self.store.locked():
            self.store.machines()
            if kinds is not None:
                bad = [k for k in kinds if k not in self.store.rules]
                if bad or not kinds:
                    raise Refused(f'--kinds 的 {"、".join(bad) or "（空的）"} 不在 {MACHINES_FILE} 的 rules 裡'
                                  f'（可用：{"、".join(self.store.rules)}）。')
            hosts = self.store.hosts()
            if self.store.hosts_broken:
                raise Refused(self.store.hosts_broken)
            if name in hosts:
                raise Refused(f'主機 {name} 已經登記。要改上限請使用者手改 {HOSTS_FILE}，再 vm host check {name}。')
            entry = {} if local else {'ssh': ssh, 'vm_root': vm_root or DEFAULT_VM_ROOT}
            if android_sdk:
                entry['android_sdk'] = android_sdk
            if java_home:
                entry['java_home'] = java_home
            try:
                limits, problems, lines, info = self.inspect_host(name, entry, wanted, kinds)
            except HostDown as exc:
                raise Refused(f'主機 {name} 不能登記：SSH 免密碼連不上 {ssh}（{exc.why}）。先確認 '
                              f'ssh {ssh} 不用輸入密碼就能登入。') from None
            if problems:
                raise Refused(f'主機 {name} 不能登記，缺：' + '；'.join(problems) + '。補齊後再 vm host add。'
                              + ('\n' + '\n'.join(lines) if lines else ''))
            if not local:
                entry['vm_root'] = info['root']  # resolved where the host is, e.g. ~/vm
                for field, key in (('android_sdk', 'sdk'), ('java_home', 'java')):
                    if field in entry and info.get(key):
                        entry[field] = info[key]
            entry['limits'] = limits
            if kinds is not None:
                entry['kinds'] = list(kinds)
            self.store.add_host(name, entry)
            self.store.log('host-add', None, None,
                           f'{name}：' + json.dumps(entry, ensure_ascii=False), who)
        return '\n'.join([f'已登記主機 {name}（{HOSTS_FILE}），分給虛擬機的上限：{limits_text(limits)}。',
                          *lines])

    def host_check(self, name):
        """Run the host checks again on a registered host; refused when one fails."""
        with self.store.locked():
            self.store.machines()
            hosts = self.store.hosts()
            if name != LOCAL and name not in hosts:
                raise Refused(f'主機 {name} 不在 {HOSTS_FILE} 裡。先用 vm host add {name} 登記。')
            entry = hosts.get(name) or {}
            limits = self.limits_of(name)
        wanted = {f: v for f, v in limits.items() if f != 'disk_gb'}
        try:
            _, problems, lines, info = self.inspect_host(name, entry, {**wanted, 'disk_gb': None},
                                                         entry.get('kinds'))
        except HostDown as exc:
            raise Refused(f'主機 {name}：SSH 免密碼連不上（{exc.why}）。') from None
        lines = [l for l in lines if not l.startswith('沒給的上限')]
        lines.insert(0, f'上限（{HOSTS_FILE}）：{limits_text(limits) or "沒有"}。')
        if problems:
            raise Refused(f'主機 {name} 檢查沒過：' + '；'.join(problems) + '。\n' + '\n'.join(lines))
        return '\n'.join([f'主機 {name} 檢查通過。', *lines])

    def host_list(self):
        """Every host with its limits and what its VMs use now."""
        with self.store.locked():
            machines, leases = self.store.machines(), self.store.leases()
            hosts = self.store.hosts()
            procs = self.android.processes()
            units = self.units(machines, leases, procs)
        lines = []
        for name in [LOCAL, *sorted(h for h in hosts if h != LOCAL)]:
            entry = hosts.get(name) or {}
            limits = self.limits_of(name)
            where = f'ssh {entry["ssh"]}' if name != LOCAL else '這台中控主機'
            cap = limits_text(limits)
            if name == LOCAL and not entry.get('limits'):
                cap += '（預設：實際值扣掉留給主機的部分；硬碟只看實際剩餘）'
            try:
                use = self.usage(name, machines, units)
                pinned = f'（{cores_text(use["pinned"])}）' if use['pinned'] else ''
                used = (f'用量：記憶體 {use["memory_gb"]:g}G、核心 {use["cores"]}{pinned}、'
                        f'硬碟 {use["disk_gb"]:g}G')
            except HostError as exc:
                used = f'{STATUS_HOST_DOWN}（{exc.why}）'
            kinds = f'｜種類 {"、".join(entry["kinds"])}' if entry.get('kinds') else ''
            lines.append(f'{name}：{where}｜上限：{cap}｜{used}{kinds}')
        lines.extend(self.store.notes)
        return '\n'.join(lines)

    # ------------------------------------------------------------ watcher

    def watch_once(self):
        """One watcher round, entirely inside the lock and on freshly read files. Each host
        is asked afresh: one found unreachable is not asked again this round."""
        self._hosts, self._androids = {}, {}
        present, asked = None, time.monotonic()
        if any(not lease.get('human') for lease in self.store.leases().values()):
            present = self.hcom.present()  # before the lock: hcom may hang
        with self.store.locked():
            if time.monotonic() - asked > PRESENT_SECONDS:
                present = None  # an agent may have come back since: judge nobody this round
            stopped_now = self._low_memory()
            machines, leases = self.store.machines(), self.store.leases()
            procs = self.android.processes()
            names = sorted(set(machines) | {k for k in leases if is_android(k)}
                           | {ANDROID_PREFIX + p['avd'] for p in procs or ()})
            state = self.store.state()
            seen = dict(state.get('android_unleased') or {})
            unleased = {}
            baseline = self._baseline(procs, leases)
            for name in names:
                lease = self.store.leases().get(name)
                unit = self.unit(name, lease, machines)
                if unit is None:
                    continue
                current = now()
                try:
                    running = unit.running()
                except HostError as exc:  # nothing is known about it: keep the lease as it is
                    if lease:
                        self._host_unreachable(name, unit, lease, current, exc)
                    continue
                if lease and lease.get('host_down_notified'):
                    leases = self.store.leases()
                    leases[name].pop('host_down_notified', None)
                    self.store.save_leases(leases)
                if running is None and unit.kind == ANDROID:
                    continue  # the process list failed: nothing is known about it this round
                if not lease:
                    if running and unit.kind == ANDROID:
                        if preexisting(procs, unit.avd, baseline):
                            continue  # running before vm managed emulators: never auto-stopped
                        since = self._unleased(name, unit, seen.get(name), current)
                        if since:
                            unleased[name] = since
                    elif running:
                        stop_machine(self.store, unit, name, None, self.hcom,
                                     '沒有借用卻在執行', False, 'watch')
                    continue
                if lease.get('starting') and unit.kind == ANDROID:
                    # The lock is ours, so the vm run that was booting it has ended mid-boot.
                    leases = self.store.leases()
                    self.fail_boot(name, leases, '開機中途被中斷', 'watch')
                    self.notify(lease, f'vm：{name} 開機中途被中斷，模擬器與它的 adb 服務已收拾，'
                                f'借用保留；要用請 vm start {command_name(name)}。')
                    continue
                failed = lease.get('stop_failed')
                if failed and name in stopped_now:
                    continue  # the low-memory stop already tried this round
                if failed:
                    if running is False or running is None:
                        self._settle_stopped(name, failed)
                    else:
                        self.store.log('retry-stop', name, lease['borrower'],
                                       failed['reason'], 'watch')
                        stop_machine(self.store, unit, name, lease, self.hcom,
                                     failed['reason'], failed['release'], 'watch')
                    continue
                expires = parse(lease['expires_at'])
                if current >= expires:
                    self._end(name, unit, lease, running, '到期')
                    continue
                if not lease.get('human'):
                    if self._absent(name, unit, lease, running, present, current):
                        continue
                    if not lease.get('warned') and current >= expires - WARN_BEFORE:
                        self.hcom.send(lease['borrower'],
                                       f'vm：你借的 {name} 將於 {taipei(expires)} 到期並關機。'
                                       f'還要用請 vm extend {command_name(name)}，'
                                       f'用完請 vm return {command_name(name)}。')
                        leases = self.store.leases()
                        leases[name]['warned'] = True
                        self.store.save_leases(leases)
                        self.store.log('remind', name, lease['borrower'], '10 分鐘後到期',
                                       'watch')
            self.close_stray_tunnels()
            if procs is None:
                return  # the process list failed: keep what was known
            self._orphan_servers()
            state = self.store.state()
            alive = {p['pid'] for p in procs}
            changed = {'android_unleased': unleased,
                       'android_baseline': [pid for pid in baseline if pid in alive]}
            if any(state.get(k) != v for k, v in changed.items()):
                state.update(changed)
                self.store.save_state(state)

    def _orphan_servers(self):
        """End adb servers vm made for a lease that no longer exists: one listening on a lease
        server port, run by this user and marked with a VM_ADB_LEASE no current lease has
        (e.g. an adb client restarted it after the lease ended). Unmarked programs are never
        touched."""
        found = self.android.listeners()
        if found is None:
            return
        current = {lease.get('lease_id') for lease in self.store.leases().values()}
        for port in ADB_SERVER_PORTS:
            for pid in set(found.get(port, [])):
                mark = process_mark(pid) if pid else None
                if not mark or mark[0] != os.getuid() or not mark[1] or mark[1] in current:
                    continue
                error = self.android.stop_server({'lease_id': mark[1], 'adb_port': port})
                self.store.log('orphan-server', None, None,
                               f'結束沒有借用的 adb 服務（埠 {port}，借用編號 {mark[1]}）'
                               + (f'失敗：{error}' if error else ''), 'watch')

    def _baseline(self, procs, leases):
        """PIDs of emulators that were running without a lease when the watcher first
        handled emulators (the rollout). Taken once, on the first round with a process list;
        those processes are listed and logged but never stopped for having no lease."""
        state = self.store.state()
        if 'android_baseline' in state or procs is None:
            return state.get('android_baseline') or []
        found = [p for p in procs if ANDROID_PREFIX + p['avd'] not in leases]
        for proc in found:
            self.store.log('baseline', ANDROID_PREFIX + proc['avd'], None,
                           f'vm 管理模擬器之前就在執行（pid {proc["pid"]}），看守不會因沒有借用而關機',
                           'watch')
        state['android_baseline'] = sorted(p['pid'] for p in found)
        self.store.save_state(state)
        return state['android_baseline']

    def _unleased(self, name, unit, since, current):
        """An emulator running without a lease: log it the first time, stop it once it has
        been seen unleased for the grace period. The first-seen time, or None when stopped."""
        if not since:
            since = iso(current)
            self.store.log('unleased', name, None,
                           f'沒有借用卻在執行，{GRACE_MINUTES} 分鐘內'
                           '沒人借用就關機', 'watch')
        if current - parse(since) >= ANDROID_UNLEASED_GRACE and stop_machine(
                self.store, unit, name, None, self.hcom, '沒有借用卻在執行', False, 'watch'):
            return None
        return since

    def _settle_stopped(self, name, failed):
        leases = self.store.leases()
        borrower = leases[name]['borrower']
        if failed['release']:
            leases.pop(name)
        else:
            leases[name].pop('stop_failed')
            leases[name]['powered_on_at'] = None
        self.store.save_leases(leases)
        self.store.log('stop', name, borrower, f"{failed['reason']}（已關機）", 'watch')

    def _end(self, name, unit, lease, running, reason):
        self.end_tunnels(name, 'watch', reason)
        if running:
            stop_machine(self.store, unit, name, lease, self.hcom, reason, True, 'watch')
        else:
            leases = self.store.leases()
            leases.pop(name, None)
            self.store.save_leases(leases)
            self.store.log('release', name, lease['borrower'], reason, 'watch')

    def _absent(self, name, unit, lease, running, present, current):
        """Track how long the borrower has been gone from HCOM; reclaim after the limit.
        Unknown presence (hcom failed) changes nothing. True when the lease ended."""
        if present is None:
            return False
        leases = self.store.leases()
        if lease['borrower'] in present:
            if leases[name].get('absent_since'):
                leases[name]['absent_since'] = None
                self.store.save_leases(leases)
            return False
        since = leases[name].get('absent_since')
        if not since:
            leases[name]['absent_since'] = iso(current)
            self.store.save_leases(leases)
            self.store.log('absent', name, lease['borrower'], '借用者不在 HCOM 上', 'watch')
            return False
        if current - parse(since) > ABSENT_LIMIT:
            self._end(name, unit, lease, running, '借用者離開 HCOM 超過 30 分鐘')
            return True
        return False

    def _host_unreachable(self, name, unit, lease, current, exc):
        """A lease whose host SSH cannot reach this round: the lease stays and nobody else can
        borrow it. The reminder still goes out; past its expiry (or with a stop pending) vm
        cannot stop the machine, so the borrower and its orchestrator are told once that the stop
        waits until the host is back, when the watcher checks it and takes it back."""
        expires = parse(lease['expires_at'])
        leases = self.store.leases()
        why = exc.why
        if current >= expires or lease.get('stop_failed'):
            if lease.get('host_down_notified'):
                return
            what = '已到期' if current >= expires else '要關機'
            if current >= expires:
                self.end_tunnels(name, 'watch', '到期（主機連不上）')
                leases = self.store.leases()
            text = (f'vm：{name} {what}，但它所在的主機 {unit.host} 連不上（{why}），vm 現在無法關機，'
                    f'借用保留、不會借給別人。主機連回後看守會先核對狀態再收回；在那之前請不要再用它。')
            self.notify(lease, text)
            leases[name]['host_down_notified'] = iso(current)
            self.store.save_leases(leases)
            self.store.log('host-down-deferred', name, lease['borrower'],
                           f'主機 {unit.host} 連不上，{what}的關機延後：{why}', 'watch')
        elif not lease.get('human') and not lease.get('warned') \
                and current >= expires - WARN_BEFORE:
            self.hcom.send(lease['borrower'],
                           f'vm：你借的 {name} 將於 {taipei(expires)} 到期並關機。'
                           f'還要用請 vm extend {command_name(name)}，'
                           f'用完請 vm return {command_name(name)}。')
            leases[name]['warned'] = True
            self.store.save_leases(leases)
            self.store.log('remind', name, lease['borrower'], '10 分鐘後到期', 'watch')

    def _host_seen(self, host, down):
        """Log a host going away (`down`: why) or coming back, once per change."""
        state = self.store.state()
        hosts_down = dict(state.get('hosts_down') or {})
        if down and host not in hosts_down:
            hosts_down[host] = iso(now())
            self.store.log('host-down', None, None, f'主機 {host} 連不上：{down}', 'watch')
        elif not down and host in hosts_down:
            hosts_down.pop(host)
            self.store.log('host-up', None, None, f'主機 {host} 連回，看守接著核對它的機器', 'watch')
        else:
            return
        state['hosts_down'] = hosts_down
        self.store.save_state(state)

    def _low_memory(self):
        """Each host on its own: one whose available memory is below the reserve gets its
        running machines stopped (leases kept) and boots there paused; machines on other hosts
        are not touched. The names it tried to stop."""
        tried = set()
        hosts = [LOCAL, *sorted(h for h in self.store.hosts() if h != LOCAL)]
        for host in hosts:
            try:
                free = self.host(host).memory()[1]
            except HostError as exc:
                self._host_seen(host, exc.why)
                continue
            if host != LOCAL:
                self._host_seen(host, None)
            tried |= self._low_memory_on(host, free)
        return tried

    def _low_memory_on(self, host, free):
        state = self.store.state()
        here = host == LOCAL
        flags = dict(state.get('host_low_memory') or {})
        low = state.get('low_memory') if here else host in flags
        at = '' if here else f'主機 {host} '
        if free >= RESERVE_GB:
            if low:
                if here:
                    state['low_memory'] = False
                    state.pop('since', None)
                else:
                    flags.pop(host)
                    state['host_low_memory'] = flags
                self.store.save_state(state)
                self.store.log('low-memory-end', None, None, f'{at}可用 {free:.1f}G', 'watch')
            return set()
        if not low:
            if here:
                state.update(low_memory=True, since=iso(now()))
            else:
                flags[host] = iso(now())
                state['host_low_memory'] = flags
            self.store.save_state(state)
            self.store.log('low-memory', None, None, f'{at}可用 {free:.1f}G', 'watch')
        machines, leases = self.store.machines(), self.store.leases()
        units = self.units(machines, leases, self.android.processes() if here else ())
        tried = set()
        for name in sorted(units):
            unit = units[name]
            if unit.host != host:
                continue
            try:
                if not unit.running():
                    continue
            except HostError:
                continue
            tried.add(name)
            lease = leases.get(name)
            reason = f'{at}可用記憶體 {free:.1f}G 低於 {RESERVE_GB:g}G'
            stopped = stop_machine(self.store, unit, name, lease, self.hcom, reason, False,
                                   'watch')
            if stopped and lease and not lease.get('human'):
                kept = name in self.store.leases()
                self.hcom.send(lease['borrower'], f'vm：{at or "主機"}可用記憶體不足，{name} 已關機。' + (
                    f'借用保留，記憶體恢復後可用 vm start {command_name(name)} 再開。' if kept
                    else '你先前的歸還已完成，借用已清除。'))
        return tried


# ---------------------------------------------------------------- command line

def port_pair(text):
    label, sep, port = text.partition('=')
    if not sep or not label or not port.isdigit():
        raise argparse.ArgumentTypeError('連線埠寫成 名稱=埠號，例如 ssh=2222')
    return label, int(port)


def parser():
    top = argparse.ArgumentParser(prog='vm', description='借用主機上的虛擬機與 Android 模擬器。')
    top.add_argument('--root', help='資料根目錄（預設 $VM_HOME 或 ~/vm）')
    sub = top.add_subparsers(dest='action', required=True)

    def android(p, args=False):
        p.add_argument('--avd', help='Android 模擬器名稱（機器寫 android 時必填）')
        if args:
            p.add_argument('--emulator-args', help='額外的模擬器參數，例如 "-cores 2"')

    for action in ('list', 'status'):
        p = sub.add_parser(action, help='列出機器狀態與借用（android 列出全部模擬器）')
        p.add_argument('machine', nargs='?')
        android(p)
    p = sub.add_parser('borrow', help='借用並開機')
    p.add_argument('machine')
    p.add_argument('purpose')
    p.add_argument('--hours', type=float)
    p.add_argument('--human', action='store_true')
    android(p, True)
    p = sub.add_parser('extend', help='延長自己的借用')
    p.add_argument('machine')
    p.add_argument('--hours', type=float)
    p.add_argument('--human', action='store_true')
    android(p)
    p = sub.add_parser('return', help='歸還並關機')
    p.add_argument('machine')
    p.add_argument('--human', action='store_true')
    android(p)
    p = sub.add_parser('start', help='替自己借到的機器開機')
    p.add_argument('machine')
    p.add_argument('--human', action='store_true')
    android(p, True)
    p = sub.add_parser('adb', help='對自己借的模擬器下 adb 指令：vm adb android --avd <名稱> -- <adb 參數>')
    p.add_argument('machine')
    p.add_argument('--human', action='store_true')
    android(p)
    p = sub.add_parser('tunnel', help='替自己借的別台主機上的機器開 SSH 轉接（--close 關閉）')
    p.add_argument('machine')
    p.add_argument('--close', action='store_true')
    p.add_argument('--human', action='store_true')
    p = sub.add_parser('create', help='在別台主機上建立自己借的機器的容器（不開機）')
    p.add_argument('machine')
    p.add_argument('--human', action='store_true')
    p = sub.add_parser('add', help='登記新機器（登記者成為借用者，不開機）；android --host 在別台主機建立模擬器')
    p.add_argument('machine')
    p.add_argument('--container')
    p.add_argument('--memory-gb', type=float)
    p.add_argument('--port', type=port_pair, action='append', default=[])
    p.add_argument('--ssh-host')
    p.add_argument('--purpose')
    p.add_argument('--avd', help='（android）模擬器名稱')
    p.add_argument('--cores', type=int, help='（android）核心數（hw.cpu.ncore）')
    p.add_argument('--image', help=f'（android）系統映像（預設 {DEFAULT_ANDROID_IMAGE}）')
    p.add_argument('--device', help=f'（android）avdmanager 裝置（預設 {DEFAULT_ANDROID_DEVICE}）')
    p.add_argument('--create-file', help='存著建立容器的 docker create 指令的檔案')
    p.add_argument('--disk-gb', type=float, help='硬碟上限（G）')
    p.add_argument('--kind', help='機器種類（rules 裡的名稱；預設從映像判斷）')
    p.add_argument('--host', help=f'放在哪台主機（{HOSTS_FILE} 裡的名稱；預設這台 {LOCAL}）')
    p.add_argument('--hours', type=float)
    p.add_argument('--human', action='store_true')
    p = sub.add_parser('reclaim', help='（只限使用者）強制收回')
    p.add_argument('machine')
    how = p.add_mutually_exclusive_group(required=True)
    how.add_argument('--to-human', action='store_true')
    how.add_argument('--stop', action='store_true')
    p.add_argument('--hours', type=float)
    p.add_argument('--purpose')
    android(p)
    p = sub.add_parser('host', help=f'宿主機：add 登記、list 上限與用量、check 重跑檢查（{HOSTS_FILE}）')
    hosts = p.add_subparsers(dest='host_action', required=True)
    h = hosts.add_parser('add', help='檢查後登記一台主機')
    h.add_argument('name')
    h.add_argument('--ssh', help='SSH 名稱（~/.ssh/config 的 Host；預設等於主機名）')
    h.add_argument('--memory-gb', type=float, help='分給虛擬機的記憶體上限（G；預設總量−8G）')
    h.add_argument('--cores', type=int, help='分給虛擬機的核心數上限（預設總數−2）')
    h.add_argument('--disk-gb', type=float, help='分給虛擬機的硬碟上限（G；預設剩餘−50G）')
    h.add_argument('--kinds', type=lambda t: [k.strip() for k in t.split(',') if k.strip()],
                   help='允許的機器種類，逗號分隔，例如 android,windows（預設不限）')
    h.add_argument('--vm-root', help='那台主機上的資料夾（預設 ~/vm）')
    h.add_argument('--android-sdk', help='那台主機上的 Android SDK 資料夾')
    h.add_argument('--java-home', help='那台主機上的 JDK 資料夾')
    h.add_argument('--human', action='store_true')
    h = hosts.add_parser('list', help='每台主機的上限與目前用量')
    h = hosts.add_parser('check', help='重跑登記時的檢查')
    h.add_argument('name')
    p = sub.add_parser('watch', help='看守程式（由 systemd 服務執行）')
    p.add_argument('--once', action='store_true')
    p.add_argument('--interval', type=float, default=WATCH_INTERVAL_SECONDS)
    return top


def adb_action(argv):
    """True when the command word (after the global --root option) is `adb` and a `--`
    follows it."""
    if '--' not in argv:
        return False
    words, i = argv[:argv.index('--')], 0
    while i < len(words) and words[i].startswith('-'):
        i += 2 if words[i] == '--root' else 1
    return i < len(words) and words[i] == 'adb'


def main(argv=None):
    argv = list(sys.argv[1:] if argv is None else argv)
    rest = []
    if adb_action(argv):  # `vm adb ... -- <adb arguments>`: the rest goes to adb as is
        cut = argv.index('--')
        argv, rest = argv[:cut], argv[cut + 1:]
    args = parser().parse_args(argv)
    vm = Vm(data_root(args.root))
    try:
        for note in (migrate(vm.store), ensure_rules(vm.store)):
            if note:
                print(f'vm：{note}', file=sys.stderr)
        if args.action == 'adb':
            return vm.adb(args.machine, rest, args.human, args.avd)
        elif args.action in ('list', 'status'):
            print(vm.list(args.machine, args.avd))
        elif args.action == 'borrow':
            print(vm.borrow(args.machine, args.purpose, args.hours, args.human, args.avd,
                            args.emulator_args))
        elif args.action == 'extend':
            print(vm.extend(args.machine, args.hours, args.human, args.avd))
        elif args.action == 'return':
            print(vm.return_(args.machine, args.human, args.avd))
        elif args.action == 'start':
            print(vm.start(args.machine, args.human, args.avd, args.emulator_args))
        elif args.action == 'tunnel':
            print(vm.tunnel(args.machine, args.human, args.close))
        elif args.action == 'create':
            print(vm.create(args.machine, args.human))
        elif args.action == 'add' and args.machine == ANDROID:
            print(vm.add_android(args.avd, args.host, args.memory_gb, args.cores, args.disk_gb,
                                 args.image, args.device, args.human))
        elif args.action == 'add':
            missing = [flag for flag, value in (('--container', args.container),
                                                ('--memory-gb', args.memory_gb),
                                                ('--ssh-host', args.ssh_host),
                                                ('--purpose', args.purpose)) if value is None]
            unused = [flag for flag, value in (('--avd', args.avd), ('--cores', args.cores),
                                               ('--image', args.image), ('--device', args.device))
                      if value is not None]
            if missing or unused:
                raise Refused((f'少了 {"、".join(missing)}。' if missing else '') +
                              (f'{"、".join(unused)} 只用在 vm add android --host。' if unused else '') +
                              '用法見 vm 技能「新增機器」。')
            print(vm.add(args.machine, args.container, args.memory_gb, dict(args.port),
                         args.ssh_host, args.purpose, args.hours, args.human,
                         args.create_file, args.disk_gb, args.kind, args.host))
        elif args.action == 'host' and args.host_action == 'add':
            wanted = {'memory_gb': args.memory_gb, 'cores': args.cores, 'disk_gb': args.disk_gb}
            print(vm.host_add(args.name, args.ssh, {k: v for k, v in wanted.items() if v is not None},
                              args.kinds, args.vm_root, args.android_sdk, args.java_home,
                              args.human))
        elif args.action == 'host' and args.host_action == 'list':
            print(vm.host_list())
        elif args.action == 'host' and args.host_action == 'check':
            print(vm.host_check(args.name))
        elif args.action == 'reclaim':
            print(vm.reclaim(args.machine, args.to_human, args.hours, args.purpose, args.avd))
        elif args.action == 'watch':
            if not args.once:
                vm.store.reporter = threading.Event()
                threading.Thread(target=keep_claims_reported, daemon=True,
                                 args=(vm.store.root, args.interval, vm.store.reporter)).start()
            while True:
                try:
                    vm.watch_once()
                    if vm.store.broken:
                        print(f'watch: {vm.store.broken}', file=sys.stderr, flush=True)
                except Exception as exc:  # keep watching; the next round reads fresh files
                    if args.once:
                        raise
                    print(f'watch: {type(exc).__name__}: {exc}', file=sys.stderr, flush=True)
                if args.once:
                    report_claims(vm.store.root)
                    break
                time.sleep(args.interval)
    except Refused as exc:
        print(f'vm：{exc}', file=sys.stderr)
        return 1
    if vm.store.broken and args.action not in ('list', 'status', 'watch', 'host'):
        print(f'vm：警告：{vm.store.broken} 修正前沿用上次讀到的機器清單。', file=sys.stderr)
    return 0


if __name__ == '__main__':
    sys.exit(main())
