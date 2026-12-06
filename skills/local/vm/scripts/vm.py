#!/usr/bin/env -S uv run --quiet --script
# /// script
# requires-python = ">=3.10"
# dependencies = ["ruamel.yaml>=0.18"]
# ///
"""Lend the host's virtual machines (full-OS Docker containers and the host's Android
emulators) to agents and the user.

`vm.py <action>` is the borrowing command; `vm.py watch` is the single watcher that
reminds, expires, reclaims and powers off. Both take one lock around every state change.
Standard library plus ruamel.yaml for machines.yaml (declared above, so `uv run --script`
installs it; started any other way without it, the script re-runs itself that way).
Times are stored and computed in UTC and shown in Asia/Taipei.

Replaceable for tests (environment variables):
  VM_HOME     data root (default ~/vm); --root overrides it
  VM_DOCKER   docker command (default `docker`), split like a shell would
  VM_HCOM     hcom command (default `hcom`)
  VM_MEMINFO  meminfo file (default /proc/meminfo)
  VM_NOW      fixed current time, ISO 8601 with offset
  VM_PS       process lister (default `ps`), called as `ps -ww -eo pid=,args=`
  VM_ADB      adb command (default `adb`)
  VM_KILL     kill command (default `kill`), called as `kill -TERM|-KILL <pid>`
  VM_EMULATOR emulator command (default <SDK>/emulator/emulator of the AVD's SDK)
  VM_ANDROID_AVD_DIRS  AVD folders to search, separated by `:` (default: see avd_dirs)
  VM_ANDROID_SDKS      Android SDK roots to search, separated by `:` (default: see sdk_roots)
  VM_ANDROID_STOP_WAIT seconds to wait for a graceful emulator stop (default 120)
  VM_ANDROID_SETTLE    seconds a new emulator must keep running to count as started (default 5)
  VM_TRASH    trash command (default `trash-put`), used once to move the old machines.json
  VM_KEEP_LIST docker-clean keep list (default ~/.config/docker-clean/containers.yaml)

Safety: with a data root in a temporary folder (tests, trials), a program whose variable
above is unset is never run; the call fails instead, so a test can never reach the host's
real containers, emulators, agents or keep list. VM_REAL_HOST=1 lifts that on purpose.
"""
import argparse
import datetime as dt
import fcntl
import glob
import json
import os
import re
import shlex
import subprocess
import sys
import tempfile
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

NAME_RE = re.compile(r'^[a-z0-9][a-z0-9-]{0,31}$')
CONTAINER_RE = re.compile(r'^[A-Za-z0-9][A-Za-z0-9_.-]*$')

# Android emulators: one lease per AVD, keyed `android:<AVD name>`.
ANDROID = 'android'
ANDROID_PREFIX = ANDROID + ':'
AVD_RE = re.compile(r'^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$')
ANDROID_PORTS = range(5554, 5684, 2)  # emulator console ports; adb serial emulator-<port>
ANDROID_OVERHEAD_GB = 2.0  # emulator process memory on top of the AVD's hw.ramSize
ANDROID_DEFAULT_GB = 4.0  # need when the AVD's hw.ramSize cannot be read
ANDROID_START_WAIT_SECONDS = 30
ANDROID_SETTLE_SECONDS = 5  # an emulator must still run this long after it appears
ANDROID_TERM_WAIT_SECONDS = 15
ANDROID_UNLEASED_GRACE = dt.timedelta(minutes=10)
GRACE_MINUTES = int(ANDROID_UNLEASED_GRACE.total_seconds() // 60)
ANDROID_BOOT_ARGS = ['-no-window', '-no-audio', '-no-boot-anim', '-gpu', 'swiftshader_indirect']
ANDROID_FIELDS = ('kind', 'avd', 'avd_home', 'sdk', 'memory_gb', 'port', 'serial',
                  'emulator_args')
ANDROID_RESERVED_ARGS = {'-avd', '-port', '-ports', '-no-window'}

STATUS_OFF = '關機'
STATUS_BOOTING = '開機中'
STATUS_RUNNING = '執行中'
STATUS_STOP_FAILED = '關機失敗'


class Refused(Exception):
    """An action that is not allowed; the message says why and what to do next."""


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
MACHINE_FIELDS = ('container', 'memory_gb', 'ports', 'ssh_host', 'folder', 'create')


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


def check_config(data):
    """The machines of a loaded machines.yaml document; raises ConfigError when unusable."""
    if data is None:
        return {}
    if not isinstance(data, dict) or not isinstance(data.get('machines', {}) or {}, dict):
        raise ConfigError('最上層要是 machines: 底下一台一個機器名。')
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


def index_of(machines):
    """What host-guard reads: every machine without its create section."""
    return {'generated_by': f'vm 由 {MACHINES_FILE} 產生，不要手改',
            'machines': {name: {k: v for k, v in m.items() if k != 'create'}
                         for name, m in machines.items()}}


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


def create_args(name, machine, root_word='$ROOT'):
    """The docker create arguments for a machine's create section; host paths start with
    `root_word` (the data root)."""
    create = machine['create']
    memory = memory_text(machine['memory_gb'])
    args = ['--name', machine['container']]
    for path in create.get('env_files', []):
        args += ['--env-file', f'{root_word}/{path}']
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
            f'ROOT={shlex.quote(os.path.normpath(str(root)))}\n'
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
    """Adds `container` to keep.container_names by inserting one line, so comments, order and
    every other entry stay exactly as they are. Returns True when added, False when already
    there; raises ConfigError when the file cannot be changed safely."""
    text = path.read_text() if path.exists() else None
    if text is None:
        raise ConfigError(f'找不到 docker-clean 保留清單 {path}')
    try:
        before = safe_yaml().load(text)
    except YAMLError as exc:
        raise ConfigError(f'讀不懂 docker-clean 保留清單 {path}：{exc}') from None
    if container in kept_names(before):
        return False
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
    write_text(path, after_text, path.stat().st_mode & 0o7777)
    return True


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
        text = MACHINES_HEADER + yaml_text(build_document(entries))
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

    def last_good(self, reason):
        """A machines.yaml that cannot be read: lending, returning and the watcher go on with
        the last good list in machines.index.json, so a typo never leaves machines running
        unowned. Without that copy every command is refused."""
        self.broken = reason
        try:
            machines = check_config(read_json(self.root / INDEX_FILE, None))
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
            self.broken = None
            machines = (data or {}).get('machines') or {}
            self.refresh(machines)
            return machines
        old = self.root / OLD_MACHINES_FILE  # not migrated (yet)
        try:
            machines = check_config(read_json(old, None))
        except ValueError as exc:
            raise Refused(f'{old} 讀不懂（{exc}），請使用者修正。') from None
        if not old.exists():
            return {}
        self.refresh(machines)
        return machines

    def refresh(self, machines):
        """Writes machines.index.json and the create.sh of every machine with a create
        section when the generated text differs. These are generated copies, written atomically
        and outside the lock; a create.sh vm did not generate is never overwritten."""
        index = self.root / INDEX_FILE
        text = json.dumps(index_of(machines), ensure_ascii=False, indent=2) + '\n'
        if not index.exists() or index.read_text() != text:
            write_text(index, text)
        for name, machine in machines.items():
            if 'create' not in machine:
                continue
            try:
                check_create(name, machine, machine['create'])
                script = create_script(name, machine, self.root)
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
        path = self.root / MACHINES_FILE
        doc = round_trip_yaml().load(path.read_text()) if path.exists() else None
        if doc is None:
            doc = CommentedMap()
        if doc.get('machines') is None:
            doc['machines'] = CommentedMap()
        doc['machines'][name] = machine_node(entry)
        text = yaml_text(doc)
        if not path.exists():
            text = MACHINES_HEADER + text
        loaded = check_config(safe_yaml().load(text))
        if loaded.get(name) != entry:
            raise Refused(f'寫入 {path} 後讀回的內容不一致，沒有登記。')
        write_text(path, text)
        self.refresh(loaded)

    def leases(self):
        return read_json(self.root / LEASES_FILE, {'leases': {}})['leases']

    def save_leases(self, leases):
        write_json(self.root / LEASES_FILE, {'leases': leases})

    def state(self):
        return read_json(self.root / STATE_FILE, {'low_memory': False})

    def save_state(self, state):
        write_json(self.root / STATE_FILE, state)

    def log(self, action, machine, borrower, reason, by):
        entry = {'time': iso(now()), 'action': action, 'machine': machine,
                 'borrower': borrower, 'reason': reason, 'by': by}
        with open(self.root / LOG_FILE, 'a') as handle:
            handle.write(json.dumps(entry, ensure_ascii=False) + '\n')

    def locked(self, wait=LOCK_WAIT_SECONDS):
        return Lock(self.root / LOCK_FILE, wait)


class Lock:
    def __init__(self, path, wait):
        self.path, self.wait = path, wait

    def __enter__(self):
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self.handle = open(self.path, 'a')
        deadline = time.monotonic() + self.wait
        told = False
        while True:
            try:
                fcntl.flock(self.handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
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
        fcntl.flock(self.handle, fcntl.LOCK_UN)
        self.handle.close()


# ---------------------------------------------------------------- outside world

PROGRAM_VARS = ('VM_DOCKER', 'VM_HCOM', 'VM_PS', 'VM_ADB', 'VM_KILL', 'VM_EMULATOR',
                'VM_TRASH')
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
    root = ROOT['path']
    if root is not None and temporary(root) and os.environ.get('VM_REAL_HOST') != '1':
        raise RealHostBlocked(f'{var} 沒設定，且資料根目錄 {root} 在暫存資料夾，'
                              f'不執行主機上真正的 {default}（測試請給假程式）')
    return shlex.split(default)


class Docker:
    def _run(self, args, timeout=60):
        try:
            return subprocess.run(command('VM_DOCKER', 'docker') + args, capture_output=True,
                                  text=True, timeout=timeout)
        except (OSError, subprocess.TimeoutExpired) as exc:
            return subprocess.CompletedProcess(args, 1, '', str(exc))

    def running(self, container):
        """True or False; None when the container does not exist or docker failed."""
        result = self._run(['inspect', '-f', '{{.State.Running}}', container])
        if result.returncode != 0:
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

    def stop(self, container):
        """Graceful stop with a 2-minute grace; None on success, else the reason."""
        result = self._run(['stop', '-t', str(STOP_GRACE_SECONDS), container],
                           timeout=STOP_GRACE_SECONDS + 60)
        if result.returncode != 0:
            return (result.stderr or result.stdout).strip() or f'exit {result.returncode}'
        if self.running(container):
            return 'docker stop 回報成功，但容器還在執行'
        return None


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


class Hcom:
    def _run(self, args):
        try:
            return subprocess.run(command('VM_HCOM', 'hcom') + args, capture_output=True,
                                  text=True, timeout=30)
        except (OSError, subprocess.TimeoutExpired) as exc:
            return subprocess.CompletedProcess(args, 1, '', str(exc))

    def send(self, name, text):
        """True when hcom accepted the message."""
        return self._run(['send', f'@{name}', '--from', 'vm', '--intent', 'inform',
                          '--', text]).returncode == 0

    def present(self):
        """Names of agents alive on HCOM; None when hcom could not be asked."""
        result = self._run(['list', '--json'])
        if result.returncode != 0:
            return None
        try:
            agents = json.loads(result.stdout)
        except ValueError:
            return None
        names = set()
        for agent in agents:
            if agent.get('status') == 'inactive':
                continue
            names.update(n for n in (agent.get('name'), agent.get('base_name')) if n)
        return names


def available_gb():
    path = os.environ.get('VM_MEMINFO') or '/proc/meminfo'
    for line in Path(path).read_text().splitlines():
        if line.startswith('MemAvailable:'):
            return int(line.split()[1]) / 1024 / 1024
    raise RuntimeError(f'{path} has no MemAvailable line')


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


class Android:
    """The host's Android emulators: find AVDs, list, start and stop emulator processes.
    Every outside program (ps, adb, kill, emulator) is replaceable through VM_* variables."""

    def _run(self, var, default, args, timeout=30):
        try:
            return subprocess.run(command(var, default) + args, capture_output=True, text=True,
                                  timeout=timeout)
        except (OSError, subprocess.TimeoutExpired) as exc:
            return subprocess.CompletedProcess(args, 1, '', str(exc))

    def avds(self):
        """{AVD name: [folder, ...]} of every AVD in the searched folders."""
        found = {}
        for folder in avd_dirs():
            for ini in sorted(folder.glob('*.ini')):
                if (folder / (ini.stem + '.avd')).is_dir() or config_value(ini, 'path'):
                    found.setdefault(ini.stem, []).append(folder)
        return found

    def find(self, name):
        """{'avd', 'avd_home', 'sdk', 'memory_gb'} of a borrowable AVD, or Refused."""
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
        return {'avd': name, 'avd_home': str(home), 'sdk': str(sdk), 'memory_gb': round(need, 2)}

    def processes(self):
        """[{'pid', 'avd', 'port'}] of running Android emulator processes; None when ps failed."""
        result = self._run('VM_PS', 'ps', ['-ww', '-eo', 'pid=,args='])
        if result.returncode != 0:
            return None
        found = []
        for line in result.stdout.splitlines():
            pid, _, args = line.strip().partition(' ')
            if not pid.isdigit():
                continue
            argv = args.split()
            avd = emulator_avd(argv)
            if avd:
                found.append({'pid': int(pid), 'avd': avd, 'port': emulator_port(argv)})
        return found

    def running(self, avd):
        """True or False; None when the process list could not be read."""
        procs = self.processes()
        return None if procs is None else any(p['avd'] == avd for p in procs)

    def adb_ports(self):
        """Console ports of emulators adb knows (`emulator-<port>`); empty when adb failed."""
        result = self._run('VM_ADB', 'adb', ['devices'])
        return {int(m.group(1)) for m in re.finditer(r'^emulator-(\d+)\s', result.stdout, re.M)} \
            if result.returncode == 0 else set()

    def start(self, info, port, extra, log_path):
        """Start the AVD without a window on `port`; None once its process runs, else the reason."""
        sdk = Path(info['sdk'])
        args = ['-avd', info['avd'], '-port', str(port), *ANDROID_BOOT_ARGS, *extra]
        env = {**os.environ, 'ANDROID_HOME': str(sdk), 'ANDROID_SDK_ROOT': str(sdk),
               'ANDROID_AVD_HOME': info['avd_home']}
        log_path.parent.mkdir(parents=True, exist_ok=True)
        try:
            program = command('VM_EMULATOR', shlex.quote(str(sdk / 'emulator/emulator')))
            with open(log_path, 'w') as log:
                child = subprocess.Popen(program + args, env=env, stdin=subprocess.DEVNULL,
                                         stdout=log, stderr=subprocess.STDOUT,
                                         start_new_session=True)
        except OSError as exc:
            return f'無法執行模擬器程式：{exc}'
        deadline = time.monotonic() + ANDROID_START_WAIT_SECONDS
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
                    f'{ANDROID_START_WAIT_SECONDS} 秒內沒看到模擬器程式'
                return what + (f'：{tail}' if tail else '')
            time.sleep(0.2)

    def _settled(self, avd, log_path):
        """None when the emulator still runs after the settle time, else why it died: a
        broken image or busy KVM shows up as an engine that exits right after it starts."""
        settle = float(os.environ.get('VM_ANDROID_SETTLE') or ANDROID_SETTLE_SECONDS)
        deadline = time.monotonic() + settle
        while True:
            if self.running(avd) is False:  # a failed ps proves nothing either way
                tail = log_tail(log_path)
                return '模擬器啟動後隨即結束' + (f'：{tail}' if tail else '')
            if time.monotonic() >= deadline:
                return None
            time.sleep(0.5)

    def stop(self, avd):
        """Graceful stop (`adb emu kill`, then SIGTERM), SIGKILL as the last step. None once no
        process of this AVD is left, else the reason. The adb port is read from this AVD's own
        process right before the kill, never from a lease, so a stale port cannot reach
        another emulator."""
        wait = float(os.environ.get('VM_ANDROID_STOP_WAIT') or STOP_GRACE_SECONDS)
        notes = []
        procs = self.processes()
        ports = {p['port'] for p in procs or () if p['avd'] == avd and p['port']}
        port = ports.pop() if len(ports) == 1 else None
        if port:
            result = self._run('VM_ADB', 'adb', ['-s', f'emulator-{port}', 'emu', 'kill'])
            if result.returncode:
                notes.append(f'adb emu kill 失敗：{(result.stderr or result.stdout).strip()}')
            elif self._gone(avd, wait):
                return None
        for signal_name, seconds in (('-TERM', min(wait, ANDROID_TERM_WAIT_SECONDS)),
                                     ('-KILL', min(wait, 5))):
            procs = self.processes()
            if procs is None:
                return '讀不到程式清單（ps 失敗），無法確認模擬器是否已關' + \
                    (f'；{"；".join(notes)}' if notes else '')
            mine = [p for p in procs if p['avd'] == avd]
            if not mine:
                return None
            for proc in mine:
                result = self._run('VM_KILL', 'kill', [signal_name, str(proc['pid'])])
                if result.returncode:
                    notes.append(f'kill {signal_name} {proc["pid"]} 失敗：'
                                 f'{(result.stderr or result.stdout).strip()}')
            if self._gone(avd, seconds):
                return None
        left = [str(p['pid']) for p in self.processes() or [] if p['avd'] == avd]
        return f'模擬器 {avd} 的程式（pid {"、".join(left) or "?"}）結束不了' + \
            (f'；{"；".join(notes)}' if notes else '')

    def _gone(self, avd, seconds):
        deadline = time.monotonic() + seconds
        while True:
            if self.running(avd) is False:
                return True
            if time.monotonic() >= deadline:
                return False
            time.sleep(0.2)


def log_tail(path, lines=3):
    try:
        text = Path(path).read_text(errors='replace').strip().splitlines()
    except OSError:
        return ''
    return ' / '.join(text[-lines:])[-400:]


class DockerUnit:
    """A listed Docker machine, seen through the calls the shared rules need."""
    kind = 'docker'

    def __init__(self, machine, docker):
        self.machine, self.docker = machine, docker
        self.memory_gb = float(machine['memory_gb'])

    def running(self):
        return self.docker.running(self.machine['container'])

    def stop(self):
        return self.docker.stop(self.machine['container'])


class AndroidUnit:
    """One AVD's emulator; `lease` is None for an emulator running without a lease."""
    kind = ANDROID

    def __init__(self, avd, lease, android):
        self.avd, self.lease, self.android = avd, lease, android
        self.memory_gb = float((lease or {}).get('memory_gb') or ANDROID_DEFAULT_GB)

    def running(self):
        return self.android.running(self.avd)

    def stop(self):
        return self.android.stop(self.avd)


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


def new_lease(who, purpose, current, hours, powered_on_at):
    return {'borrower': who, 'human': who == HUMAN, 'purpose': purpose,
            'borrowed_at': iso(current), 'expires_at': iso(current + dt.timedelta(hours=hours)),
            'powered_on_at': powered_on_at, 'warned': False}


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


def admit(store, units, leases, name, need, current):
    """Refuse when the watcher is in its low-memory stop, or when available memory minus
    the needs of machines still booting is short of this machine's need plus the reserve."""
    if store.state().get('low_memory'):
        raise Refused('可用記憶體不足，看守程式已把所有虛擬機關機，暫停開機。'
                      f'等可用記憶體回到 {RESERVE_GB:g}G 以上再試。')
    pending = sum(units[other].memory_gb for other, lease in leases.items()
                  if other != name and other in units and booting(lease, current)
                  and units[other].running())
    free = available_gb() - pending
    if free < need + RESERVE_GB:
        extra = f'（已扣掉開機中機器的 {pending:g}G）' if pending else ''
        raise Refused(f'記憶體不夠開 {name}：可用 {free:.1f}G{extra}，需要 '
                      f'{need:g}G＋保留 {RESERVE_GB:g}G。等別的機器歸還或關機後再試。')


def stop_machine(store, unit, name, lease, hcom, reason, release, by):
    """Stop the machine. On success drop the lease when `release`; on failure keep the
    lease, mark it stop-failed, log it and notify the borrower. True when stopped."""
    pending = (store.leases().get(name) or {}).get('stop_failed')
    release = release or bool(pending and pending['release'])  # a failed return still ends
    error = unit.stop()
    leases = store.leases()
    if error is None:
        if release:
            leases.pop(name, None)
        elif name in leases:
            leases[name].pop('stop_failed', None)
            leases[name]['powered_on_at'] = None
        store.save_leases(leases)
        store.log('stop', name, lease['borrower'] if lease else None, reason, by)
        return True
    store.log('stop-failed', name, lease['borrower'] if lease else None,
              f'{reason}: {error}', by)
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


# ---------------------------------------------------------------- actions

class Vm:
    def __init__(self, root, docker=None, hcom=None, android=None):
        ROOT['path'] = str(root)
        self.store = Store(root)
        self.docker = docker or Docker()
        self.hcom = hcom or Hcom()
        self.android = android or Android()

    def unit(self, name, lease, machines):
        """The machine behind a lease key, or None for a Docker name not on the list."""
        if is_android(name):
            return AndroidUnit(avd_of(name), lease, self.android)
        machine = machines.get(name)
        return DockerUnit(machine, self.docker) if machine else None

    def units(self, machines, leases, procs=()):
        """Every listed machine, every Android lease, and each running emulator in `procs`."""
        found = {name: DockerUnit(m, self.docker) for name, m in machines.items()}
        for key, lease in leases.items():
            if is_android(key):
                found[key] = AndroidUnit(avd_of(key), lease, self.android)
        for proc in procs or ():
            key = ANDROID_PREFIX + proc['avd']
            found.setdefault(key, AndroidUnit(proc['avd'], None, self.android))
        return found

    def config_warnings(self, machines, name):
        """Warning lines about machine `name`: memory_gb vs the container's limit, and cores shared
        with another listed machine. Never refuses: unreadable containers are skipped."""
        machine = machines[name]
        found = self.docker.limits(machine['container'])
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
            if other == name:
                continue
            other_found = self.docker.limits(theirs['container'])
            shared = mine & cpu_set(other_found[1]) if other_found else set()
            if shared:
                lines.append(f'警告：{name}（核心 {cpuset}）與 {other}（核心 {other_found[1]}）'
                             f'共用核心 {cores_text(shared)}，兩台同時開機會互搶。用 docker update '
                             f'--cpuset-cpus 把其中一台改到不重疊的核心。')
        return lines

    def keep_warnings(self, machines):
        """Warning lines for listed machines docker-clean would delete after a long stop."""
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

    def log_path(self, avd):
        return self.store.root / ANDROID / f'{avd}.log'

    def free_port(self, leases, procs, name, prefer=None):
        """An emulator console port no other lease, running emulator or adb device uses."""
        taken = {lease.get('port') for key, lease in leases.items()
                 if key != name and is_android(key)}
        taken |= {p['port'] for p in procs if p['port']} | self.android.adb_ports()
        for port in ([prefer] if prefer else []) + list(ANDROID_PORTS):
            if port not in taken:
                return port
        raise Refused(f'沒有空的模擬器連線埠（{ANDROID_PORTS[0]}–{ANDROID_PORTS[-1]} 都在用）。'
                      '等別的模擬器歸還後再試。')

    def processes_or_refuse(self):
        procs = self.android.processes()
        if procs is None:
            raise Refused('讀不到主機的程式清單（ps 失敗），無法確認模擬器狀態。稍後再試。')
        return procs

    def status_rows(self, only=None, extra_avds=()):
        machines, leases, current = self.store.machines(), self.store.leases(), now()
        procs = self.android.processes()
        units = self.units(machines, leases, procs)
        for avd in extra_avds:
            units.setdefault(ANDROID_PREFIX + avd, AndroidUnit(avd, None, self.android))
        running_avds = None if procs is None else {p['avd'] for p in procs}
        baseline = self.store.state().get('android_baseline')
        if baseline is None:  # the watcher has not taken its rollout baseline yet
            baseline = [p['pid'] for p in procs or ()]
        rows = []
        for name in sorted(units):
            if only and not only(name):
                continue
            lease, unit = leases.get(name), units[name]
            if unit.kind == ANDROID:
                running = None if running_avds is None else unit.avd in running_avds
            else:
                running = unit.running()
            if lease and lease.get('stop_failed'):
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
                   'preexisting': unleased and preexisting(procs, unit.avd, baseline)}
            if lease:
                expires = parse(lease['expires_at'])
                row.update(borrower=lease['borrower'], purpose=lease['purpose'],
                           expires=taipei(expires), remaining=remaining(expires, current),
                           serial=lease.get('serial'))
            rows.append(row)
        return rows

    def list(self, only=None, avd=None):
        machines = self.store.machines()
        if only == ANDROID and not avd:
            found = self.android.avds()
            rows = self.status_rows(is_android, found)
            if not rows:
                searched = '、'.join(str(d) for d in avd_dirs()) or '（沒有模擬器資料夾）'
                return f'主機上沒有找到模擬器（搜尋 {searched}）。先用 avdmanager create avd 建立。'
            return '\n'.join(self.row_line(r) for r in rows)
        key = target(only, avd) if only else None
        if key and is_android(key):
            rows = self.status_rows(lambda n: n == key, [avd_of(key)])
            lease = self.store.leases().get(key)
            if not lease and rows[0]['status'] == STATUS_OFF:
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
                lines.append(f"連線：adb -s {lease['serial']} …；模擬器資料夾 "
                             f"{lease['avd_home']}；SDK {lease['sdk']}；開機紀錄 "
                             f"{self.log_path(avd_of(key))}")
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
        if self.store.state().get('low_memory'):
            lines.append('注意：可用記憶體不足，看守程式暫停所有開機。')
        return '\n'.join(lines)

    @staticmethod
    def row_line(r):
        adb = f"｜adb {r['serial']}" if r['serial'] else ''
        if r['borrower']:
            return (f"{r['machine']}：{r['status']}｜借用者 {r['borrower']}｜"
                    f"用途 {r['purpose']}｜到期 {r['expires']}（{r['remaining']}）{adb}")
        take = f"是你開的就用 vm borrow android \"<用途>\" --avd {avd_of(r['machine'])} 接手"
        if r['preexisting']:
            return (f"{r['machine']}：{r['status']}｜沒有人借用（vm 管理模擬器之前就在執行，"
                    f"看守不會因此關機；{take}）")
        if r['unleased']:
            return (f"{r['machine']}：{r['status']}｜沒有人借用（看守程式 "
                    f"{GRACE_MINUTES} 分鐘後會關機；{take}）")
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
            running = self.docker.running(machine['container'])
            if running:
                raise Refused(f'{name} 沒有人借用卻在執行，看守程式會把它關機。等 vm list 顯示'
                              f'關機後再 vm borrow {name}。')
            if running is None:  # container gone: lease without booting, borrower recreates it
                leases[name] = new_lease(who, purpose, current, hours, None)
                self.store.save_leases(leases)
                self.store.log('borrow', name, who, f'{purpose}（容器不存在，未開機）', who)
                return (f'已借用 {name}，到期 {taipei(parse(leases[name]["expires_at"]))}，但容器 '
                        f'{machine["container"]} 不存在所以沒有開機。照 ~/vm/{machine.get("folder", name)}/'
                        f'create.sh 的 docker create 指令重建容器（只建立不開機），再 vm start {name}。'
                        f'用完請 vm return {name}。')
            admit(self.store, self.units(machines, leases), leases, name,
                  float(machine['memory_gb']), current)
            error = self.docker.start(machine['container'])
            if error:
                self.store.log('borrow-failed', name, who, f'開機失敗：{error}', who)
                raise Refused(f'{name} 開機失敗，借用沒有成立：{error}')
            leases[name] = new_lease(who, purpose, current, hours, iso(current))
            self.store.save_leases(leases)
            self.store.log('borrow', name, who, purpose, who)
            warnings = self.config_warnings(machines, name)
        return '\n'.join([f'已借用 {name}，到期 {taipei(parse(leases[name]["expires_at"]))}。'
                          f'用完請 vm return {name}。', *warnings])

    def borrow_android(self, key, purpose, hours, who, extra):
        avd = avd_of(key)
        with self.store.locked():
            machines, leases, current = self.store.machines(), self.store.leases(), now()
            free_or_refuse(leases, key, who)
            info = self.android.find(avd)
            procs = self.processes_or_refuse()
            mine = [p for p in procs if p['avd'] == avd]
            if mine:  # running without a lease (started before vm managed emulators): adopt it
                port = next((p['port'] for p in mine if p['port']), None)
                leases[key] = {**new_lease(who, purpose, current, hours, None),
                               **android_fields(info, port, extra)}
                self.store.save_leases(leases)
                self.forget_unleased(key)
                self.store.log('adopt', key, who, purpose, who)
                serial = f'adb 連線名稱 emulator-{port}' if port else 'adb 連線名稱不明'
                return (f'{key} 原本就在執行（沒有借用），已登記為你借用，到期 '
                        f'{taipei(parse(leases[key]["expires_at"]))}，{serial}。'
                        f'用完請 vm return android --avd {avd}。')
            units = self.units(machines, leases, procs)
            admit(self.store, units, leases, key, info['memory_gb'], current)
            port = self.free_port(leases, procs, key)
            error = self.android.start(info, port, extra, self.log_path(avd))
            if error:
                self.store.log('borrow-failed', key, who, f'開機失敗：{error}', who)
                raise Refused(f'{key} 開機失敗，借用沒有成立：{error}')
            leases[key] = {**new_lease(who, purpose, current, hours, iso(current)),
                           **android_fields(info, port, extra)}
            self.store.save_leases(leases)
            self.store.log('borrow', key, who, purpose, who)
        return (f'已借用 {key}，adb 連線名稱 emulator-{port}，到期 '
                f'{taipei(parse(leases[key]["expires_at"]))}。開機要一兩分鐘，'
                f'用 adb -s emulator-{port} wait-for-device 等它。'
                f'用完請 vm return android --avd {avd}。')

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
            running = unit.running()
            if running is None and unit.kind == ANDROID:
                raise Refused('讀不到主機的程式清單（ps 失敗），無法確認模擬器狀態，借用保留。'
                              f'稍後再 vm return {command_name(key)}。')
            if running:
                if not stop_machine(self.store, unit, key, lease, self.hcom, '歸還', True, who):
                    raise Refused(f'{key} 關機失敗，借用保留，看守程式會每輪重試；'
                                  f'用 vm list {command_name(key)} 看結果。')
            else:
                leases.pop(key)
                self.store.save_leases(leases)
                self.store.log('return', key, who, '歸還（未在執行）', who)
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
                procs = self.processes_or_refuse()
                ports = {p['port'] for p in procs if p['avd'] == unit.avd}
                if ports:
                    port = ports.pop() if len(ports) == 1 else None
                    if port and port != lease.get('port'):  # restarted elsewhere: follow it
                        lease.update(port=port, serial=f'emulator-{port}')
                        self.store.save_leases(leases)
                    return f'{key} 已經在執行。'
                admit(self.store, self.units(machines, leases, procs), leases, key,
                      unit.memory_gb, current)
                port = self.free_port(leases, procs, key, prefer=lease.get('port'))
                if extra is None:
                    extra = lease.get('emulator_args') or []
                error = self.android.start(lease, port, extra, self.log_path(unit.avd))
                if error:
                    self.store.log('start-failed', key, who, error, who)
                    raise Refused(f'{key} 開機失敗，借用保留，可以再試 vm start '
                                  f'{command_name(key)}：{error}')
                lease.update(port=port, serial=f'emulator-{port}', emulator_args=extra)
            else:
                machine = machines[key]
                running = self.docker.running(machine['container'])
                if running:
                    return '\n'.join([f'{key} 已經在執行。',
                                      *self.config_warnings(machines, key)])
                if running is None:
                    raise Refused(f'{key} 的容器 {machine["container"]} 不存在，先照 '
                                  f'~/vm/{machine.get("folder", name)}/create.sh（沒有就照官方說明）以 '
                                  'docker create 建立（不要用 docker run）。')
                admit(self.store, self.units(machines, leases), leases, key,
                      unit.memory_gb, current)
                error = self.docker.start(machine['container'])
                if error:
                    self.store.log('start-failed', key, who, error, who)
                    raise Refused(f'{key} 開機失敗，借用保留，可以再試 vm start {key}：{error}')
            lease['powered_on_at'] = iso(current)
            self.store.save_leases(leases)
            self.store.log('start', key, who, '借用者開機', who)
            warnings = [] if is_android(key) else self.config_warnings(machines, key)
        serial = f'（adb 連線名稱 {lease["serial"]}）' if is_android(key) else ''
        return '\n'.join([f'{key} 開機中{serial}。', *warnings])

    def add(self, name, container, memory_gb, ports, ssh_host, purpose, hours, human,
            create_file=None):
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
            entry = {'container': container, 'memory_gb': memory_gb,
                     'ports': ports, 'ssh_host': ssh_host, 'folder': name}
            entry['create'] = self.create_section(name, entry, create_file)
            (self.store.root / name).mkdir(parents=True, exist_ok=True)
            self.store.add_machine(name, entry)
            leases[name] = new_lease(who, purpose, current, hours, None)
            expires = parse(leases[name]['expires_at'])
            self.store.save_leases(leases)
            self.store.log('add', name, who, purpose, who)
        script = self.store.root / name / CREATE_SCRIPT
        lines = [f'已登記 {name}，你是借用者（到期 {taipei(expires)}），尚未開機。',
                 f'{script} 已由 {MACHINES_FILE} 產生。下一步：bash {script} 建立容器'
                 f'（docker create，不開機），再用 vm start {name} 開機。']
        lines.extend(self.keep_add(name, container))
        return '\n'.join(lines)

    def create_section(self, name, entry, create_file):
        """The create section of a new machine, read from the docker create command it is
        built with."""
        hint = (f'把建立容器的 docker create 指令（照官方說明，容器名稱 {entry["container"]}、'
                f'掛載只用 {self.store.root / name} 底下、連線埠只綁 127.0.0.1 並用登記的埠、'
                f'--memory 與 --memory-swap 等於 --memory-gb、--cpuset-cpus 選不重疊的核心，'
                f'密碼用 --env-file 指向 ssh/ 底下的檔案）存成檔案，用 --create-file 給 vm add。')
        if not create_file:
            raise Refused(f'少了 --create-file。{hint}')
        try:
            text = Path(create_file).expanduser().read_text()
        except OSError as exc:
            raise Refused(f'讀不到 {create_file}（{exc.strerror}）。{hint}') from None
        try:
            return parse_create(text, self.store.root, name, entry)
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

    def reclaim(self, name, to_human, hours, purpose, avd=None):
        hours = hours_or_refuse(hours)
        key = target(name, avd)
        with self.store.locked():
            machines, leases, current = self.store.machines(), self.store.leases(), now()
            if not is_android(key):
                machine_or_refuse(machines, key)
            lease = leases.get(key)
            if not lease:
                raise Refused(f'{key} 沒有人借用，直接用 vm borrow --human {command_name(key)} '
                              '<用途>。')
            what = '轉給使用者' if to_human else '關機'
            if not lease.get('human'):
                self.hcom.send(lease['borrower'], f'vm：使用者強制收回了你借的 {key}，'
                               f'機器將{what}。請停止使用這台機器。')
            self.store.log('reclaim', key, lease['borrower'], what, HUMAN)
            if to_human:
                kept = {k: v for k, v in lease.items() if k in ANDROID_FIELDS}
                leases[key] = {**new_lease(HUMAN, purpose or '強制收回', current, hours,
                                           lease.get('powered_on_at')), **kept}
                expires = parse(leases[key]['expires_at'])
                self.store.save_leases(leases)
                return f'{key} 已轉給使用者，到期 {taipei(expires)}。'
            unit = self.unit(key, lease, machines)
            if unit.running():
                if not stop_machine(self.store, unit, key, lease, self.hcom, '強制收回', True,
                                    HUMAN):
                    raise Refused(f'{key} 關機失敗，借用保留，看守程式會每輪重試；'
                                  f'用 vm list {command_name(key)} 看結果。')
            else:
                leases.pop(key)
                self.store.save_leases(leases)
                self.store.log('release', key, lease['borrower'], '強制收回（未在執行）', HUMAN)
        return f'{key} 已收回並關機。'

    # ------------------------------------------------------------ watcher

    def watch_once(self):
        """One watcher round, entirely inside the lock and on freshly read files."""
        with self.store.locked():
            stopped_now = self._low_memory()
            present = None
            asked = False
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
                running = unit.running()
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
                    if not asked:
                        present, asked = self.hcom.present(), True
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
            if procs is None:
                return  # the process list failed: keep what was known
            state = self.store.state()
            alive = {p['pid'] for p in procs}
            changed = {'android_unleased': unleased,
                       'android_baseline': [pid for pid in baseline if pid in alive]}
            if any(state.get(k) != v for k, v in changed.items()):
                state.update(changed)
                self.store.save_state(state)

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

    def _low_memory(self):
        state = self.store.state()
        free = available_gb()
        if free >= RESERVE_GB:
            if state.get('low_memory'):
                state['low_memory'] = False
                state.pop('since', None)
                self.store.save_state(state)
                self.store.log('low-memory-end', None, None, f'可用 {free:.1f}G', 'watch')
            return set()
        if not state.get('low_memory'):
            state.update(low_memory=True, since=iso(now()))
            self.store.save_state(state)
            self.store.log('low-memory', None, None, f'可用 {free:.1f}G', 'watch')
        machines, leases = self.store.machines(), self.store.leases()
        units = self.units(machines, leases, self.android.processes())
        tried = set()
        for name in sorted(units):
            unit = units[name]
            if not unit.running():
                continue
            tried.add(name)
            lease = leases.get(name)
            reason = f'可用記憶體 {free:.1f}G 低於 {RESERVE_GB:g}G'
            stopped = stop_machine(self.store, unit, name, lease, self.hcom, reason, False,
                                   'watch')
            if stopped and lease and not lease.get('human'):
                kept = name in self.store.leases()
                self.hcom.send(lease['borrower'], f'vm：主機可用記憶體不足，{name} 已關機。' + (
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
    p = sub.add_parser('add', help='登記新機器（登記者成為借用者，不開機）')
    p.add_argument('machine')
    p.add_argument('--container', required=True)
    p.add_argument('--memory-gb', type=float, required=True)
    p.add_argument('--port', type=port_pair, action='append', default=[])
    p.add_argument('--ssh-host', required=True)
    p.add_argument('--purpose', required=True)
    p.add_argument('--create-file', help='存著建立容器的 docker create 指令的檔案')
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
    p = sub.add_parser('watch', help='看守程式（由 systemd 服務執行）')
    p.add_argument('--once', action='store_true')
    p.add_argument('--interval', type=float, default=WATCH_INTERVAL_SECONDS)
    return top


def main(argv=None):
    args = parser().parse_args(argv)
    vm = Vm(data_root(args.root))
    try:
        moved = migrate(vm.store)
        if moved:
            print(f'vm：{moved}', file=sys.stderr)
        if args.action in ('list', 'status'):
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
        elif args.action == 'add':
            print(vm.add(args.machine, args.container, args.memory_gb, dict(args.port),
                         args.ssh_host, args.purpose, args.hours, args.human,
                         args.create_file))
        elif args.action == 'reclaim':
            print(vm.reclaim(args.machine, args.to_human, args.hours, args.purpose, args.avd))
        elif args.action == 'watch':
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
                    break
                time.sleep(args.interval)
    except Refused as exc:
        print(f'vm：{exc}', file=sys.stderr)
        return 1
    if vm.store.broken and args.action not in ('list', 'status', 'watch'):
        print(f'vm：警告：{vm.store.broken} 修正前沿用上次讀到的機器清單。', file=sys.stderr)
    return 0


if __name__ == '__main__':
    sys.exit(main())
