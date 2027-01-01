"""Which model each kind of work uses: the skill's table (models.json) with this host's
$XDG_CONFIG_HOME/lat/models.toml (default ~/.config) laid over it, item by item.

    [models]                      # alias = model of the same client
    opus = "claude-opus-5-6"
    [routes]                      # escalation order, each step "alias effort [effort ...]"
    backend = ["sol medium", "opus medium high"]
    [routes.claude]               # the same task when only Claude may do it; also [routes.codex]
    backend = ["opus medium"]
    [routes.unavailable]          # analyst only: when its first model is not available
    analyst = ["astra medium"]
    [uses]                        # one model for one fixed purpose
    translate = "gpt-6-luna"

Without the file the table applies. A file that is broken or has an invalid value is not used at all:
the last good copy ($XDG_STATE_HOME/lat/models-last-good.toml) is, or the table without a valid copy,
and `notices` says so. Only this module reads or writes the file; the board runs the commands below.

Commands. Each prints one JSON object on stdout; exit 0 when `ok`, 1 when not, 2 for wrong usage.
ITEM is the dotted place in the file: models.opus, routes.backend, routes.claude.backend, uses.translate.

  show                   ok, state (default: no file; file; copy: the last good copy; fallback: the
                         table because the file is bad and no copy is valid), path, defaults_path,
                         version, notices [text], problems [{item, line, message}], efforts [name],
                         models {alias: {client, model, default, overridden}},
                         routes {task: {general|claude|codex|unavailable: {steps: [{alias, model,
                         effort}], overridden}}},
                         uses {name: {client, label, model, default, overridden}}
  check                  ok, path, version, problems: the format of the file, without calling a model
  try ITEM VALUE...      ok, item, checked: whether `set` would accept it; saves nothing
  set ITEM VALUE...      ok, item, changed, checked, version, notices. A route takes one VALUE per step;
                         the table's own model for an alias or a use restores it, without a trial
  restore ITEM           ok, item, changed, version, notices: back to the table's value

`checked` is `list` (the client lists the model), `trial` (one real call answered) or `none` (no new
model). `--expect VERSION` on set and restore refuses when the file is not the one `show` reported.
A refusal is {ok: false, error: {code, message, reason?}, problems?}. Codes: invalid (value or item),
broken (fix the file by hand first), conflict (the file changed), manual (this layout cannot be edited
safely), not_found (no such model), unsupported_effort, unconfirmed (reason: quota, login, key,
connection, timeout, missing or other: the model may exist), write (could not save).
"""
import argparse
from concurrent.futures import ThreadPoolExecutor
import copy
import fcntl
import hashlib
import http.client
import importlib.util
import json
import os
from pathlib import Path
import re
import signal
import subprocess
import sys
import tempfile
import threading
from typing import NamedTuple
import tomllib
import urllib.error
import urllib.request

DEFAULTS_PATH = Path(__file__).with_name('models.json')
DEFAULTS = json.loads(DEFAULTS_PATH.read_text(encoding='utf-8'))
LEVELS = DEFAULTS['efforts']
VENDORS = ('claude', 'codex')
NAMES = {'claude': r'claude-[A-Za-z0-9._:-]+', 'codex': r'gpt-[A-Za-z0-9._:-]+',
         'agy': r'(?:gemini|claude|gpt-oss)-[A-Za-z0-9._:-]+',
         'openrouter': r'[A-Za-z0-9][A-Za-z0-9._-]*/[A-Za-z0-9][A-Za-z0-9._:-]*'}
ALIAS_CLIENT = {alias: 'claude' if model.startswith('claude-') else 'codex'
                for alias, model in DEFAULTS['models'].items()}
# The advisor routes that must stay on one client; the last two also need different models, since
# each stands in for Codex when the other holds the Claude seat (ouob-tw/LoopAgentTeams-work#1072).
ADVISORS = {'advisor-codex': 'codex', 'advisor-claude': 'claude', 'advisor-claude-unattended': 'claude'}
TRIAL_SECONDS = 60
LIST_SECONDS = 20
DECISION_URL = 'https://openrouter.ai/api/v1/decisions'
PROMPT = 'Reply with the single word ok.'


class Refused(Exception):
    def __init__(self, code, message, **more):
        super().__init__(message)
        self.code, self.more = code, more


class Loaded(NamedTuple):
    table: dict      # models.json's shape, with the settings in use laid over it
    settings: dict   # those settings, as the file has them
    state: str
    version: str
    notices: list
    problems: list


# Where the files are

def base(variable, fallback):
    given = Path(os.environ.get(variable) or '')
    return given if given.is_absolute() else Path.home() / fallback


def config_path():
    return base('XDG_CONFIG_HOME', '.config') / 'lat/models.toml'


def copy_path():
    return base('XDG_STATE_HOME', '.local/state') / 'lat/models-last-good.toml'


def read_bytes(path):
    try:
        return path.read_bytes()
    except FileNotFoundError:
        return None


def version_of(raw):
    return 'absent' if raw is None else hashlib.sha256(raw).hexdigest()


def write_atomic(path, raw):
    path.parent.mkdir(parents=True, exist_ok=True)
    mode = path.stat().st_mode & 0o777 if path.exists() else 0o600
    temporary = None
    try:
        with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as stream:
            temporary = Path(stream.name)
            os.fchmod(stream.fileno(), mode)
            stream.write(raw)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, path)
    finally:
        if temporary:
            temporary.unlink(missing_ok=True)


# What the file may say

def places():
    """Every item the file may set."""
    routes = list(DEFAULTS['routes'])
    return [*(('models', alias) for alias in DEFAULTS['models']),
            *(('routes', task) for task in routes),
            *(('routes', vendor, task) for vendor in VENDORS for task in routes),
            *(('routes', 'unavailable', task) for task in DEFAULTS['unavailable']),
            *(('uses', name) for name in DEFAULTS['uses'])]


def model_problem(client, value):
    if isinstance(value, str) and re.fullmatch(NAMES[client], value):
        return None
    given = json.dumps(value, ensure_ascii=False, default=str)
    owner = next((other for other in VENDORS if isinstance(value, str) and re.fullmatch(NAMES[other], value)), None)
    return (f'{given} 是 {owner} 的模型，這一項只能用 {client} 的模型' if owner else
            f'{given} 格式錯誤，不是 {client} 的模型名稱')


def route_problem(path, value):
    """Why this is not a usable order; a route for one client may only use that client's aliases."""
    if not isinstance(value, list) or not value or not all(isinstance(step, str) for step in value):
        return '要寫成至少一個「代號 強度」的清單'
    owner = path[1] if path[1] in VENDORS else ADVISORS.get(path[-1]) if len(path) == 2 else None
    for step in value:
        alias, *levels = step.split() or ['']
        if alias not in ALIAS_CLIENT:
            return f'沒有代號「{alias}」，可用：{"、".join(ALIAS_CLIENT)}'
        if not levels or not set(levels) <= set(LEVELS):
            return f'「{step}」的強度要是 {"、".join(LEVELS)}'
        if owner and ALIAS_CLIENT[alias] != owner:
            return f'只能用 {owner} 的代號，「{alias}」屬於 {ALIAS_CLIENT[alias]}'


def items(settings):
    """(path, value) of everything the settings contain, known or not."""
    for section, values in settings.items():
        if section not in ('models', 'routes', 'uses') or not isinstance(values, dict):
            yield (section,), values
            continue
        for key, value in values.items():
            if section == 'routes' and key in (*VENDORS, 'unavailable') and isinstance(value, dict):
                yield from ((('routes', key, task), order) for task, order in value.items())
            else:
                yield (section, key), value


def validate(settings):
    """[(path, message)] for everything wrong with parsed settings."""
    known, found = set(places()), []
    for path, value in items(settings):
        if path not in known:
            message = '沒有這個區段或項目'
        elif path[0] == 'routes':
            message = route_problem(path, value)
        else:
            client = ALIAS_CLIENT[path[1]] if path[0] == 'models' else DEFAULTS['uses'][path[1]]['client']
            message = model_problem(client, value)
        if message:
            found.append((path, message))
    if not found:
        table = merge(settings)
        alias, other = (pairs(table, task)[0][0] for task in ('advisor-claude', 'advisor-claude-unattended'))
        if table['models'][alias] == table['models'][other]:
            written = dict(items(settings))
            blamed = next(path for path in (('routes', 'advisor-claude-unattended'), ('routes', 'advisor-claude'),
                                            ('models', other), ('models', alias)) if path in written)
            found.append((blamed, f'advisor-claude 與 advisor-claude-unattended 的第一個模型都成了 '
                                  f'{table["models"][alias]}；兩者會互相補位，必須不同'))
    return found


def merge(settings):
    table = copy.deepcopy(DEFAULTS)
    for path, value in items(settings):
        if path[0] == 'uses':
            table['uses'][path[1]]['model'] = value
        elif len(path) == 3:
            table[path[1]][path[2]] = value
        else:
            table[path[0]][path[1]] = value
    return table


def pairs(table, task, vendor=None, unavailable=False):
    """The (alias, effort) steps of a task. A route for one client that only points at another route
    keeps that client's steps, or takes the built-in ones when none is left."""
    def split(order):  # each step once
        return list(dict.fromkeys((alias, level) for alias, *levels in map(str.split, order) for level in levels))

    if unavailable:
        return split(table['unavailable'][task])
    if not vendor:
        return split(table['routes'][task])
    row = table[vendor].get(task, table[vendor].get('default', task))
    if not isinstance(row, str):
        return split(row)
    return ([step for step in split(table['routes'][row]) if ALIAS_CLIENT[step[0]] == vendor]
            or split(DEFAULTS['routes'][row]))


# Reading

def shown(path):
    return f'[{".".join(path[:-1])}] {path[-1]}' if len(path) > 1 else f'[{path[0]}]'


def parse(raw):
    """(settings, problems) of the file's bytes."""
    try:
        text = raw.decode('utf-8')
        settings = tomllib.loads(text)
    except UnicodeDecodeError as error:
        line = raw[:error.start].count(b'\n') + 1
        return {}, [dict(item=None, line=line, message=f'第 {line} 行不是 UTF-8 文字')]
    except (tomllib.TOMLDecodeError, RecursionError) as error:
        at = re.search(r'\(at line (\d+)', str(error))
        line = int(at[1]) if at else len(text.splitlines()) or 1
        return {}, [dict(item=None, line=line, message=f'第 {line} 行語法錯誤（{error}）')]
    found = validate(settings)
    lines = {}
    if found:
        for statement in reversed(statements(text)):
            for depth in range(1, len(statement.path) + 1):
                lines[statement.path[:depth]] = text.count('\n', 0, statement.start) + 1
    return settings, [dict(item='.'.join(path), line=lines.get(path), message=f'{shown(path)}：{message}')
                      for path, message in found]


def load():
    """The settings in use now. Never raises for what the file, its copy or the disk contain."""
    path, notices = config_path(), []
    try:
        raw = read_bytes(path)
    except OSError as error:
        raw, problems = b'', [dict(item=None, line=None, message=f'讀不到檔案（{error.strerror}）')]
    else:
        if raw is None:
            return Loaded(merge({}), {}, 'default', version_of(None), [], [])
        settings, problems = parse(raw)
    saved = copy_path()
    try:
        kept = read_bytes(saved)
    except OSError:
        kept = None
    if not problems:
        if kept != raw:
            try:
                write_atomic(saved, raw)
            except OSError as error:
                notices.append(f'模型設定：存不了備用副本 {saved}（{error.strerror}），這次照常使用設定檔。')
        return Loaded(merge(settings), settings, 'file', version_of(raw), notices, [])
    settings, bad = parse(kept) if kept is not None else ({}, True)
    state, instead = ('fallback', '沒有可用的上一份設定，改用預設值') if bad else ('copy', '沿用上一份正確的設定')
    settings = {} if bad else settings
    notices.append(f'模型設定：{path} 有問題，{instead}。{"；".join(p["message"] for p in problems)}')
    return Loaded(merge(settings), settings, state, version_of(raw), notices, problems)


def show():
    loaded = load()
    table, written = loaded.table, dict(items(loaded.settings))

    def route(task, kind):
        path = ('routes', task) if kind == 'general' else ('routes', kind, task)
        steps = pairs(table, task, kind if kind in VENDORS else None, kind == 'unavailable')
        return dict(steps=[dict(alias=alias, model=table['models'][alias], effort=level) for alias, level in steps],
                    overridden=path in written)

    return dict(
        ok=True, state=loaded.state, path=str(config_path()), defaults_path=str(DEFAULTS_PATH),
        version=loaded.version, notices=loaded.notices, problems=loaded.problems, efforts=LEVELS,
        models={alias: dict(client=ALIAS_CLIENT[alias], model=model, default=DEFAULTS['models'][alias],
                            overridden=('models', alias) in written)
                for alias, model in table['models'].items()},
        routes={task: {kind: route(task, kind) for kind in
                       ('general', *VENDORS, *(['unavailable'] if task in table['unavailable'] else []))}
                for task in table['routes']},
        uses={name: dict(use, default=DEFAULTS['uses'][name]['model'], overridden=('uses', name) in written)
              for name, use in table['uses'].items()})


# Editing one item, leaving every other byte alone

class Statement(NamedTuple):
    section: tuple
    path: tuple      # the section alone for a [header] line
    start: int       # of its line
    value: int
    end: int         # of the value
    stop: int        # of the line, its newline included
    comments: list   # inside a value of several lines


def scan_string(text, at):
    """The index after the string starting at `at`."""
    quote = text[at]
    mark = quote * 3 if text.startswith(quote * 3, at) else quote
    index = at + len(mark)
    while not text.startswith(mark, index):
        index += 2 if text[index] == '\\' and quote == '"' else 1
    index += len(mark)
    while len(mark) == 3 and text[index:index + 1] == quote:  # up to two quotes may end the text itself
        index += 1
    return index


def scan_value(text, at):
    """(end of the value starting at `at`, comments inside it)."""
    depth, comments, end = 0, [], at
    while at < len(text):
        char = text[at]
        if char in '"\'':
            at = end = scan_string(text, at)
            continue
        if char == '#':
            if not depth:
                break
            stop = text.find('\n', at)
            comments.append(text[at:stop].rstrip())
            at = stop
            continue
        if char == '\n' and not depth:
            break
        depth += (char in '[{') - (char in ']}')
        at += 1
        if not char.isspace():
            end = at
    return end, comments


def key_path(line):
    """('a', 'b') for the text of `[a.b]` or `a.b = 0`."""
    path, value = [], tomllib.loads(line)
    while isinstance(value, dict) and value:
        key, value = next(iter(value.items()))
        path.append(key)
    return tuple(path)


def statements(text):
    """The headers and assignments of valid TOML, in order."""
    found, section, at = [], (), 0

    def line_end(index):
        stop = text.find('\n', index)
        return len(text) if stop < 0 else stop + 1

    while at < len(text):
        if text[at].isspace():
            at += 1
            continue
        start, stop = text.rfind('\n', 0, at) + 1, line_end(at)
        if text[at] == '[':
            section = key_path(text[at:stop])
            found.append(Statement(section, section, start, at, at, stop, []))
        elif text[at] != '#':
            equals = at
            while text[equals] != '=':
                equals = scan_string(text, equals) if text[equals] in '"\'' else equals + 1
            value = equals + 1
            while text[value] in ' \t':
                value += 1
            end, comments = scan_value(text, value)
            stop = line_end(end)
            found.append(Statement(section, section + key_path(text[at:equals] + '=0'), start, value, end, stop,
                                   comments))
        at = stop
    return found


def edited(text, path, value):
    """The text with one item set, or removed when value is None. Comments are never dropped: one
    inside a replaced list, or beside a removed item, moves to a line of its own."""
    newline = '\r\n' if '\r\n' in text else '\n'
    literal = json.dumps(value, ensure_ascii=False)
    found = statements(text)
    old = next((one for one in found if one.path == path and one.value > one.start and one.end > one.value), None)
    if old:
        kept = ''.join(comment + newline for comment in old.comments)
        if value is None:
            beside = text[old.end:old.stop].strip()
            return text[:old.start] + kept + (beside + newline if beside else '') + text[old.stop:]
        return text[:old.start] + kept + text[old.start:old.value] + literal + text[old.end:]
    if value is None:
        return text
    line = f'{path[-1]} = {literal}{newline}'
    inside = [one for one in found if one.section == path[:-1]]
    if inside:
        at = inside[-1].stop
        return text[:at] + ('' if text[:at].endswith('\n') else newline) + line + text[at:]
    gap = '' if not text else newline if text.endswith('\n') else newline * 2
    return f'{text}{gap}[{".".join(path[:-1])}]{newline}{line}'


def change(item, value, expect=None, save=True):
    """Set (or restore, value None) one item; the command's result, or Refused."""
    restoring = value is None
    path = tuple(item.split('.'))
    if path not in places():
        raise Refused('invalid', f'沒有「{item}」這個項目，可用的項目見 show')
    target = config_path().resolve()  # a symlinked file stays one
    try:
        raw = read_bytes(target)
    except OSError as error:
        raise Refused('broken', f'讀不到 {target}（{error.strerror}）') from None
    if expect is not None and expect != version_of(raw):
        raise Refused('conflict', f'{target} 已被改過，請重新讀取再改')
    settings, problems = parse(raw or b'')
    if problems:
        raise Refused('broken', f'請先修正 {target}：{"；".join(p["message"] for p in problems)}',
                      problems=problems)
    if value is not None and path[0] != 'routes':
        if len(value) != 1:
            raise Refused('invalid', f'{shown(path)} 只能有一個模型名稱')
        value, = value
        default = (DEFAULTS['models'][path[1]] if path[0] == 'models' else DEFAULTS['uses'][path[1]]['model'])
        if save and value == default:  # the item goes, so a later default counts
            value = None
    before = dict(items(settings)).get(path)
    wanted = copy.deepcopy(settings)
    place = wanted
    for part in path[:-1]:
        place = place.setdefault(part, {})
    if value is None:
        place.pop(path[-1], None)
    else:
        place[path[-1]] = value
    if found := validate(wanted):
        raise Refused('invalid', '；'.join(f'{shown(where)}：{message}' for where, message in found))
    checked = 'none' if value is None else confirm(path, merge(wanted))
    if not save:
        return dict(ok=True, item=item, checked=checked)
    notices, changed = [], before != value
    if changed:
        text = (raw or b'').decode('utf-8')
        after = edited(text, path, value)
        try:
            safe = dict(items(tomllib.loads(after))) == dict(items(wanted))
        except tomllib.TOMLDecodeError:
            safe = False
        if not safe:
            raise Refused('manual', f'{target} 的寫法無法只改 {shown(path)} 而不動到其他內容，請直接編輯檔案')
        try:
            target.parent.mkdir(parents=True, exist_ok=True)
            folder = os.open(target.parent, os.O_RDONLY)
            try:
                fcntl.flock(folder, fcntl.LOCK_EX)  # against another `set`; the comparison covers editors
                if read_bytes(target) != raw:
                    raise Refused('conflict', f'{target} 在這段時間被改過，沒有存檔；請重新讀取再改')
                write_atomic(target, after.encode('utf-8'))
            finally:
                os.close(folder)
        except OSError as error:
            raise Refused('write', f'存不了 {target}（{error.strerror}）') from None
        raw = after.encode('utf-8')
        notices = load().notices
    result = dict(ok=True, item=item, changed=changed, version=version_of(raw), notices=notices)
    return result if restoring else dict(result, checked=checked)


# Does the model exist?

NOT_FOUND = re.compile(r'may not exist|model_not_found|(?:unknown|unrecogni[sz]ed|invalid|no such) model|unknown provider for model'
                       r'|not a valid model|model\b[^\n]{0,120}(?:does not exist|not found|not supported)', re.I)
REASONS = [
    ('quota', '額度', r'usage limit|hit your (?:\w+ )?limit|quota|rate.?limit|too many requests|insufficient (?:credit|balance)|\b(?:402|429)\b'),
    ('key', '金鑰', r'api.?key'),
    ('login', '登入', r'log ?in|logged (?:in|out)|unauthori[sz]ed|authenticat|token[^\n]{0,40}(?:expired|revoked|invalid|refresh)|\b(?:401|403)\b'),
    ('connection', '連線', r'connect|network|resolve|dns|unreachable|overloaded|\b5\d\d\b'),
]


# Codex keeps trying a provider it cannot reach until the time is up, saying so each time.
RECONNECTING = re.compile(r'Reconnecting[^\n]{0,200}(?:Connection failed|error sending request)', re.I)


def judge(client, model, error, output=''):
    """Refused for a failed call. `error` is what the provider answered: only a clear statement there means
    the model does not exist. `output` is what else the client printed, for the reason when there is none."""
    said = ' '.join((error or output).split())[-300:]
    if NOT_FOUND.search(error):
        return Refused('not_found', f'{client} 沒有模型 {model}，或這個帳號不能用：{said}')
    for reason, label, pattern in REASONS:
        if re.search(pattern, error or output, re.I):
            return unconfirmed(client, model, reason, label, said)
    return unconfirmed(client, model, 'other', '原因不明', said)


def unconfirmed(client, model, reason, label, said=''):
    return Refused('unconfirmed', f'目前無法確認 {client} 有沒有模型 {model}（{label}）{"：" + said if said else ""}',
                   reason=reason)


def end(process):
    """End a client and everything below it: Codex starts tool servers in process groups of their own."""
    if process.poll() is not None:  # its number is free again; only its group may still be there
        try:
            os.killpg(process.pid, signal.SIGKILL)
        except OSError:
            pass
        return
    doomed = [process.pid]
    try:
        listed = subprocess.run(['ps', '-eo', 'pid=,ppid='], capture_output=True, text=True, timeout=5).stdout
        children = {}
        for pid, parent in (map(int, line.split()) for line in listed.splitlines()):
            children.setdefault(parent, []).append(pid)
        for pid in doomed:
            doomed += children.get(pid, [])
    except (OSError, ValueError, subprocess.SubprocessError):
        pass
    for pid in doomed:
        try:
            os.kill(pid, signal.SIGKILL)
        except OSError:
            pass
    process.wait()


def client_env():
    """Keep client settings and the HCOM directory without lending the caller's identity."""
    return {name: value for name, value in os.environ.items()
            if not name.startswith('HCOM_') or name == 'HCOM_DIR'}


def call(command, text='', seconds=None):
    """(exit code, stdout, stderr) of a client started in an empty folder; TimeoutExpired, OSError."""
    seconds = seconds or TRIAL_SECONDS
    # Files, not pipes: a tool server left running would keep a pipe open.
    with tempfile.TemporaryDirectory() as folder, tempfile.TemporaryFile() as out, tempfile.TemporaryFile() as err:
        with tempfile.TemporaryFile() as given:
            given.write(text.encode())
            given.seek(0)
            process = subprocess.Popen(command, stdin=given, stdout=out, stderr=err, cwd=folder,
                                       start_new_session=True, env=client_env())
        try:
            process.wait(seconds)
        except subprocess.TimeoutExpired as error:
            end(process)
            out.seek(0)
            error.output = out.read().decode(errors='replace')
            raise
        finally:
            end(process)
        out.seek(0)
        err.seek(0)
        return process.returncode, out.read().decode(errors='replace'), err.read().decode(errors='replace')


def codex_list():
    """{model: efforts} of the models Codex offers, without hidden ones; None when it cannot say."""
    try:
        code, out, _ = call(['codex', 'debug', 'models'], seconds=LIST_SECONDS)
        return None if code else {
            one['slug']: [level['effort'] for level in one['supported_reasoning_levels']]
            for one in json.loads(out)['models'] if one['visibility'] == 'list'}
    except (OSError, subprocess.SubprocessError, ValueError, KeyError, TypeError):
        return None


def agy_list():
    """The names in `agy models`, one per line before a tab; empty when it cannot say."""
    try:
        code, out, _ = call(['agy', 'models'], seconds=LIST_SECONDS)
        return set() if code else {line.split('\t')[0].strip() for line in out.splitlines() if '\t' in line}
    except (OSError, subprocess.SubprocessError):
        return set()


def replied(client, out):
    """(answer, the provider's error) in a client's output; None for one it does not have. Only that error
    may say the model does not exist: Codex and Claude Code also print a "not found" of their own for a
    model they do not know yet, whatever the provider then answers."""
    if client == 'agy':
        return out.strip() or None, None
    answer = error = None
    for line in out.splitlines():
        try:
            event = json.loads(line)
            if isinstance(event, list):  # Claude Code with `verbose` on: every message, the result last
                event = event[-1]
            if client == 'claude' and event['is_error'] is False:
                answer = event['result']
            elif client == 'claude':
                error = f'{event.get("api_error_status") or ""} {event["result"]}'.strip()
            elif event['type'] == 'turn.failed':
                error = event['error']['message']
            elif event['type'] == 'item.completed' and event['item']['type'] == 'agent_message':
                answer = event['item']['text']
        except (ValueError, KeyError, TypeError):
            continue
    return answer, error


def answered(client, model, command, text=''):
    code, out, err = call(command, text)
    answer, error = replied(client, out)
    # agy marks no error as the provider's: the line has to name the model.
    named = '\n'.join(line for line in f'{out}\n{err}'.splitlines() if model in line) if client == 'agy' else ''
    if error or code or not answer:
        raise judge(client, model, error or named, f'{out}\n{err}' if client == 'agy' else err)
    if re.search(r"^you['’]ve hit your|usage limit reached", answer, re.I):  # in place of an answer, with exit 0
        raise judge(client, model, '', answer)
    if NOT_FOUND.search(named):
        raise unconfirmed(client, model, 'other', '可能換了別的模型回答', named[-300:])


def app_server(model):
    """One turn as the board asks for tidying and translation (board/src/lib/server/codex-turn.ts)."""
    with tempfile.TemporaryDirectory() as folder, tempfile.TemporaryFile() as err:
        process = subprocess.Popen(['codex', 'app-server'], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                   stderr=err, text=True, cwd=folder, start_new_session=True, env=client_env())
        late, said = threading.Event(), []
        timer = threading.Timer(TRIAL_SECONDS, lambda: (late.set(), end(process)))
        timer.start()

        def send(**message):
            process.stdin.write(json.dumps(message) + '\n')
            process.stdin.flush()

        def until(wanted):
            for line in process.stdout:
                message = json.loads(line)
                if message.get('method') == 'error':
                    said.append(line)
                if wanted(message):
                    return message
                if 'method' in message and 'id' in message:
                    send(id=message['id'], error=dict(code=-32601, message='not supported'))
            raise EOFError

        def ask(number, method, optional=False, **params):
            send(id=number, method=method, params=params)
            reply = until(lambda message: message.get('id') == number and 'method' not in message)
            if 'result' not in reply and not optional:
                raise judge('codex', model, json.dumps(reply.get('error'), ensure_ascii=False))
            return reply.get('result') or {}

        try:
            ask(1, 'initialize', clientInfo=dict(name='lat-models', title='LAT', version='1'), capabilities=None)
            send(method='initialized')
            servers = (ask(2, 'config/read', True, cwd=folder).get('config') or {}).get('mcp_servers') or {}
            thread = ask(3, 'thread/start', ephemeral=True, model=model, cwd=folder, sandbox='read-only',
                         approvalPolicy='never', config={f'mcp_servers.{name}.enabled': False for name in servers},
                         developerInstructions=PROMPT)['thread']['id']
            ask(4, 'turn/start', threadId=thread, model=model, effort='low',
                input=[dict(type='text', text=PROMPT, text_elements=[])])
            turn = until(lambda message: message.get('method') == 'turn/completed')['params']['turn']
            if turn['status'] != 'completed':
                raise judge('codex', model, json.dumps(turn.get('error'), ensure_ascii=False))
        except (EOFError, OSError, ValueError, KeyError, TypeError):
            if late.is_set():
                raise subprocess.TimeoutExpired('codex', TRIAL_SECONDS, ''.join(said)) from None
            err.seek(0)
            raise judge('codex', model, '', err.read().decode(errors='replace')) from None
        finally:
            timer.cancel()
            end(process)
            process.stdout.close()
            try:
                process.stdin.close()
            except OSError:
                pass


def decision(model):
    """One question to the Decision Model, with the key and request of block-start-ack.py."""
    spec = importlib.util.spec_from_file_location('ack', Path(__file__).with_name('block-start-ack.py'))
    ack = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(ack)
    try:
        key = ack.decision_key()
    except (OSError, ValueError):
        raise unconfirmed('openrouter', model, 'key', '金鑰', '沒有可用的 openrouter.env') from None
    body = dict(model=model, state='ok', questions={'q': ack.DECISION_QUESTION},
                provider={'data_collection': 'deny'})
    request = urllib.request.Request(DECISION_URL, data=json.dumps(body).encode(), method='POST',
                                     headers={'Authorization': f'Bearer {key}', 'Content-Type': 'application/json'})
    try:
        with urllib.request.build_opener(ack.NoDecisionRedirect).open(request, timeout=TRIAL_SECONDS) as response:
            json.loads(response.read(64 * 1024))['answers']['q']['noul']
    except urllib.error.HTTPError as error:
        with error:
            said = error.read(4096).decode(errors='replace').replace(key, '…')
        if error.code in (401, 403):
            raise unconfirmed('openrouter', model, 'key', '金鑰', f'HTTP {error.code}') from None
        raise judge('openrouter', model, f'HTTP {error.code} {said}') from None
    except TimeoutError:
        raise subprocess.TimeoutExpired('openrouter', TRIAL_SECONDS) from None
    except (OSError, http.client.HTTPException) as error:
        if isinstance(getattr(error, 'reason', None), TimeoutError):
            raise subprocess.TimeoutExpired('openrouter', TRIAL_SECONDS) from None
        raise unconfirmed('openrouter', model, 'connection', '連線', str(error)) from None
    except (ValueError, KeyError, TypeError):
        raise unconfirmed('openrouter', model, 'other', '回應看不懂') from None


def trial(client, model, effort, use=None):
    """Call the model once, the way the work that uses it does, asking the client for JSON so that its own
    messages and the provider's error stay apart; Refused when it does not answer."""
    try:
        if client == 'openrouter':
            decision(model)
        elif use in ('voice-tidy', 'translate'):
            app_server(model)
        elif client == 'agy':
            answered(client, model, ['agy', '--model', model, '-p', PROMPT])
        elif client == 'codex':
            answered(client, model, ['codex', 'exec', '--json', '--ephemeral', '--skip-git-repo-check', '--sandbox', 'read-only',
                                     '-c', f'model_reasoning_effort="{effort}"', '--model', model, '-'], PROMPT)
        else:  # one sentence, without the user's instructions, skills, hooks and MCP servers
            answered(client, model, ['claude', '-p', '--model', model, *([] if use == 'claude-fallback' else ['--effort', effort]),
                                     '--safe-mode', '--tools', '', '--strict-mcp-config', '--disable-slash-commands',
                                     '--no-session-persistence', '--output-format', 'json', '--system-prompt', PROMPT], 'ok')
    except subprocess.TimeoutExpired as error:
        if client == 'codex' and RECONNECTING.search(error.output or ''):
            raise unconfirmed(client, model, 'connection', '連線', f'連不上供應商，等了 {TRIAL_SECONDS} 秒') from None
        raise unconfirmed(client, model, 'timeout', f'逾時，等了 {TRIAL_SECONDS} 秒') from None
    except OSError as error:
        raise unconfirmed(client, model, 'missing', f'啟動不了 {client}', str(error)) from None


def efforts_of(table, alias, orders=None):
    """The efforts the routes ask of an alias, lowest first."""
    if orders is None:
        orders = [order for kind in ('routes', *VENDORS, 'unavailable') for order in table[kind].values()
                  if not isinstance(order, str)]
    asked = {level for order in orders for step in order for name, *levels in [step.split()] if name == alias
             for level in levels}
    return sorted(asked, key=LEVELS.index)


def confirm(path, table):
    """How the models this item brings in were found to exist: `list`, `trial` or `none`."""
    use = None
    if path[0] == 'uses':
        use = path[1]
        wanted = [(table['uses'][use]['client'], table['uses'][use]['model'],
                   [] if use in ('review-codex', 'voice-call') else ['low'])]
    elif path[0] == 'models':
        wanted = [(ALIAS_CLIENT[path[1]], table['models'][path[1]], efforts_of(table, path[1]))]
    else:  # a route brings in no model, but may ask a Codex model for another effort
        order = (table['routes'] if len(path) == 2 else table[path[1]])[path[-1]]
        wanted = [(client, table['models'][alias], efforts) for alias, client in ALIAS_CLIENT.items()
                  if client == 'codex' and (efforts := efforts_of(table, alias, [order]))]
    how = 'none'
    listed = codex_list() or {} if any(client == 'codex' for client, _, _ in wanted) else {}
    for client, model, efforts in wanted:
        if client == 'codex' and (supported := listed.get(model)):
            if lacking := [effort for effort in efforts if effort not in supported]:
                raise Refused('unsupported_effort', f'{model} 不支援強度 {"、".join(lacking)}')
        elif client != 'agy' or model not in agy_list():
            tries = efforts if client == 'codex' and efforts else [(efforts or ['medium'])[0]]
            with ThreadPoolExecutor() as pool:
                list(pool.map(lambda effort: trial(client, model, effort, use), tries))
            how = 'trial'
            continue
        how = 'list' if how == 'none' else how
    return how


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = parser.add_subparsers(dest='action', required=True)
    for action in ('show', 'check', 'try', 'set', 'restore'):
        p = sub.add_parser(action)
        if action in ('try', 'set', 'restore'):
            p.add_argument('item')
        if action in ('try', 'set'):
            p.add_argument('value', nargs='+')
        if action in ('set', 'restore'):
            p.add_argument('--expect', metavar='VERSION')
    a = parser.parse_args()
    try:
        if a.action == 'show':
            result = show()
        elif a.action == 'check':
            loaded = load()
            result = dict(ok=not loaded.problems, path=str(config_path()), version=loaded.version,
                          problems=loaded.problems)
        elif a.action == 'try':
            result = change(a.item, a.value, save=False)
        else:
            result = change(a.item, a.value if a.action == 'set' else None, a.expect)
    except Refused as error:
        result = dict(ok=False, error=dict(code=error.code, message=str(error),
                                           **{k: v for k, v in error.more.items() if k == 'reason'}),
                      **{k: v for k, v in error.more.items() if k == 'problems'})
    print(json.dumps(result, ensure_ascii=False))
    return 0 if result['ok'] else 1


if __name__ == '__main__':
    sys.exit(main())
