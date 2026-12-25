"""Deletions of user data that two advisors may approve because they can be undone (#1048).

The asker declares the exact paths, how to bring them back and for how long. This module checks all
of it on this host, before the vote and again after it. Whatever cannot be checked goes to the user.
Nothing here deletes the declared data."""
from datetime import datetime, timedelta, timezone
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import re
import shlex
import shutil
import stat
import subprocess
import tempfile
import unicodedata
from zoneinfo import ZoneInfo

import lat_preauth as preauth

MIN_DAYS = 30
MAX_ENTRIES = 200_000
# The user's own must-ask entry once D171 and D173 apply. Any other entry about deletion still
# sends every deletion to the user.
DELETE_RULE = '不能還原的刪除與機密檔的 shred'
# Emptied by the system, or not on a disk: a backup there does not last.
TEMPORARY = ('/tmp', '/var/tmp', '/dev', '/run', '/proc', '/sys')
SECRET_NAME = re.compile(
    r'(?:^|[._ -])(?:secrets?|credentials?|passwords?|passwd|tokens?|api[_-]?keys?|private[_-]?keys?|'
    r'keystore|wallet|vault|htpasswd|netrc|pgpass|npmrc|pypirc|ssh|gnupg|aws|kube|password-store|keys)(?:[._ -]|$)|'
    r'(?:^|[._-])id_(?:rsa|dsa|ecdsa|ed25519)|\.(?:pem|key|p12|pfx|jks|kdbx?|gpg|pgp|ppk|ovpn|keychain)(?:\.|$)|'
    r'密碼|金鑰|機密|憑證', re.I)
# Words on the card for what cannot be undone or is secret, and for a target that is no path.
BEYOND = re.compile(
    r'shred|trash-(?:empty|rm)|清空垃圾桶|永久|(?:無法|不能|不可|沒辦法)(?:再)?(?:還原|復原|恢復|逆)|救不回|抹除|銷毀|'
    r'機密|金鑰|密碼|憑證|\.env\b|\brm\s+-|\bmkfs|\bdd\s+if=|\bdrop\s+(?:table|database|schema)|\btruncate\b|'
    r'\bdelete\s+from\b|\bdocker\s+volume|\birreversib|\bpermanent|\bunrecoverable|\bcannot be (?:undone|restored)|'
    r'\bsecrets?\b|\bcredentials?\b|\bpasswords?\b|\bprivate keys?\b|\bwip(?:e|es|ed|ing)\b|\bdestroy', re.I)
DELETES = re.compile(r'刪|清除|清空|清掉|清理|移除|移到|丟|\b(?:delet|remov|eras|purg|trash|clear|rm\b)', re.I)
KEEPS = re.compile(r'(?:先|暫時|暫|都)?(?:不|別|勿)(?:要|能|用)?(?:先)?(?:刪除?|清除|清空|清掉|清理|移除|丟掉?|移到)|'
                   r"\b(?:do not|don't|not) (?:delete|remove|erase|clear)", re.I)


class Unverified(ValueError):
    """Why the user has to decide, in the words the user reads."""


def fail(reason):
    raise Unverified(reason)


def within(path, folder):
    return path == folder or folder in path.parents


def overlap(one, other):
    return within(one, other) or within(other, one)


def real(text, what):
    """The declared path as it is on disk: absolute, spelled plainly and no link itself."""
    path = Path(text)
    if not path.is_absolute() or os.path.normpath(text) != text.rstrip('/') or re.search(r'[\x00-\x1f\x7f]', text):
        fail(f'{what}要寫成完整路徑：{text!r}')
    try:
        path.lstat()
        resolved = path.resolve(strict=True)
    except (OSError, RuntimeError):
        fail(f'{what}不存在或讀不到：{text}')
    if resolved != path:
        fail(f'{what}經過捷徑，實際位置是 {resolved}')
    return path


def host_guard():
    script = Path(__file__).resolve().parents[2] / 'host-guard/scripts/host-guard.py'
    try:
        spec = importlib.util.spec_from_file_location('host_guard', script)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        return module.secret_file
    except Exception as error:  # Without the host's list of secret files nothing is known to be harmless.
        fail(f'讀不到主機的機密檔名單（{type(error).__name__}）')


def entries(root):
    """Every path at and below `root` with its lstat; an unreadable folder or another disk stops it."""
    first = root.lstat()
    found = [(root, first)]
    if stat.S_ISDIR(first.st_mode):
        def stop(error):
            raise error
        for folder, folders, files in os.walk(root, onerror=stop):
            for name in (*folders, *files):
                path = Path(folder, name)
                found.append((path, path.lstat()))
                if len(found) > MAX_ENTRIES:
                    fail(f'檔案超過 {MAX_ENTRIES} 個，無法逐一核對：{root}')
    if any(info.st_dev != first.st_dev or os.path.ismount(path) for path, info in found):
        fail(f'裡面掛載了別的磁碟：{root}')
    return found


def signature(root):
    """What changes when anything at or below `root` does."""
    return sorted((str(path), info.st_mode, info.st_size, info.st_mtime_ns, info.st_ctime_ns, info.st_ino)
                  for path, info in entries(root))


def contents(root, secret=None):
    """{relative path: what it holds}, reading every file. `secret`: refuse secret files on the way."""
    found = {}
    for path, info in entries(root):
        mode = info.st_mode
        if secret and (SECRET_NAME.search(path.name) or secret(str(path), '/', exact=True)):
            fail(f'包含機密檔：{path}')
        if stat.S_ISREG(mode):
            digest = hashlib.sha256()
            with path.open('rb') as stream:
                block = stream.read(1 << 20)
                if secret and b'PRIVATE KEY-----' in block:
                    fail(f'包含機密檔：{path}')
                while block:
                    digest.update(block)
                    block = stream.read(1 << 20)
            value = ('file', bool(mode & 0o100), digest.hexdigest())
        elif stat.S_ISDIR(mode):
            value = ('folder',)
        elif stat.S_ISLNK(mode):
            value = ('link', os.readlink(path))
        else:
            fail(f'不是一般檔案或資料夾：{path}')
        found[str(path.relative_to(root))] = value
    return found


def home_trash():
    base = os.environ.get('XDG_DATA_HOME') or Path.home() / '.local/share'
    return Path(os.path.realpath(base)) / 'Trash'


def scheduled_lines():
    """The user's own scheduled commands, from cron and systemd."""
    try:
        result = subprocess.run(['crontab', '-l'], capture_output=True, text=True, timeout=10)
    except FileNotFoundError:
        lines = []
    else:
        if result.returncode and 'no crontab' not in result.stderr.lower():
            fail('讀不到排程，無法確認垃圾桶多久清一次')
        lines = result.stdout.splitlines()
    units = Path(os.environ.get('XDG_CONFIG_HOME') or Path.home() / '.config') / 'systemd/user'
    for unit in units.rglob('*.service'):
        lines += [line for line in unit.read_text(errors='replace').splitlines() if line.startswith('Exec')]
    return [line for line in lines if not line.lstrip().startswith('#')]


def check_trash(paths, days):
    """The home trash takes these paths, keeps them long enough and gives a file back."""
    if not all(shutil.which(tool) for tool in ('trash-put', 'trash-restore')):
        fail('這台主機沒有可用的垃圾桶工具')
    trash = home_trash()
    trash.parent.mkdir(parents=True, exist_ok=True)
    disk = os.stat(trash if trash.exists() else trash.parent).st_dev
    for path in paths:
        if path.lstat().st_dev != disk:
            fail(f'和垃圾桶不在同一顆磁碟：{path}')
        if not os.access(path.parent, os.W_OK):
            fail(f'沒有權限移到垃圾桶：{path}')
    for line in scheduled_lines():
        if 'trash' in line.lower():
            kept = re.search(r'\btrash-empty(?:\s+-\S+)*\s+(\d+)\s*(?:$|[;&|>#])', line)
            if not kept or len(re.findall('trash', line, re.I)) != 1 or int(kept[1]) < days:
                fail(f'垃圾桶的定期清理可能早於 {days} 天：{line.strip()}')
    # A file of our own goes into the trash and comes back, on the same disk.
    with tempfile.TemporaryDirectory(dir=trash.parent, prefix='.lat-restore-check-') as folder:
        probe = Path(os.path.realpath(folder)) / 'probe'
        text = os.urandom(16).hex()
        probe.write_text(text)
        subprocess.run(['trash-put', '--', str(probe)], check=True, capture_output=True, timeout=60)
        gone = not probe.exists()
        subprocess.run(['trash-restore', str(probe)], input='0\n', text=True, check=True,
                       capture_output=True, timeout=60)
        if not gone or not probe.is_file() or probe.read_text() != text:
            fail('垃圾桶的還原試做失敗')


def check_backup(paths, backups, secret):
    """Each backup is a plain copy elsewhere that lasts, read back and equal to its original."""
    if len(backups) != len(paths):
        fail('每個要刪除的路徑都要有一份對應的備份')
    for path, backup in zip(paths, backups):
        if any(overlap(backup, other) for other in paths) or sum(overlap(backup, b) for b in backups) != 1:
            fail(f'備份和要刪除的資料放在一起：{backup}')
        if (any(within(backup, Path(folder)) for folder in TEMPORARY) or '.cache' in backup.parts
                or re.search(r'/\.?Trash(?:-\d+)?(?:/|$)', str(backup))):
            fail(f'備份放在會被清掉的位置：{backup}')
        originals = {(info.st_dev, info.st_ino) for _, info in entries(path)}
        if any((info.st_dev, info.st_ino) in originals for _, info in entries(backup)):
            fail(f'備份和原檔是同一個檔案：{backup}')
        if contents(path, secret) != contents(backup):
            fail(f'備份讀回後和原檔不同：{backup}')


def earlier(decisions, paths):
    """A question about the same data that already reached the user, or a backup still promised."""
    from lat_ask import SETTLED, fields
    for record in decisions.glob('*.md'):
        text = record.read_text()
        data = fields(text)
        if data.get('subject') != 'delete-user-data':
            continue
        kept = [Path(p) for p in json.loads(data.get('restore-backups', '[]'))]
        if any(overlap(path, backup) for path in paths for backup in kept):
            fail(f'這是 {record.stem} 答應保留的備份')
        if data.get('status') in SETTLED:
            continue
        declared = [Path(p) for p in json.loads(data.get('delete-paths', '[]'))]
        same = any(overlap(path, other) for path in paths for other in declared)
        if not declared:  # Asked without paths: an open one may be this very matter.
            same = data.get('status') == 'pending' or any(path.name in text for path in paths)
        if same:
            fail(f'{record.stem} 已經問過你同一批資料')


def card_problem(card, confirm, paths, backups):
    """Why the card asks for more than was declared, or None."""
    from lat_ask import SINGLE, regions
    text = unicodedata.normalize('NFKC', card)
    if found := BEYOND.search(text):
        return f'卡片寫到「{found[0]}」'
    # Declared paths, and what is below them, are what the card may name.
    rest = card
    home = str(Path.home())
    for path in sorted({*paths, *backups}, key=lambda p: -len(str(p))):
        names = [str(path)] + ([f'{prefix}{str(path)[len(home):]}' for prefix in ('~', '$HOME', '${HOME}')]
                               if within(path, Path(home)) else [])
        for name in names:
            rest = re.sub(re.escape(name) + r'(?![\w.~+@%-])(?:/[^\s`」）)，。、,;；]*)?',
                          lambda found: found[0] if '..' in found[0].split('/') else ' ', rest)
    if found := re.search(r'(?<![A-Za-z0-9_.:/])(?:~|\$HOME|\$\{HOME\})?/[^\s/`」）)，。、,;；][^\s`」）)，。、,;；]*', rest):
        return f'卡片寫到沒有申報的路徑 {found[0]}'
    selectable = unicodedata.normalize('NFKC', regions(card)[1])
    starts = list(re.finditer(SINGLE, selectable, re.M))
    for number, option in enumerate(starts):
        end = starts[number + 1].start() if number + 1 < len(starts) else len(selectable)
        if option[1] != confirm and DELETES.search(KEEPS.sub(' ', selectable[option.start():end])):
            return f'選項 {option[1]} 也提到刪除，但沒有申報'


class Deletion:
    """One declared deletion. `problem` says why the user decides; None lets the advisors vote."""

    def __init__(self, workspace, decisions, card, args, rules):
        self.workspace, self.decisions = workspace, decisions
        self.card, self.confirm, self.rules = card, args.confirm_option, rules
        self.given, self.method = args.delete_path or [], args.restore
        self.given_backups, self.days = args.backup or [], args.keep_days
        self.paths, self.backups, self.before = [], [], None
        self.problem = self.reason(self.check)

    def reason(self, step):
        try:
            step()
        except Unverified as error:
            return str(error)
        except (OSError, ValueError, TypeError, RecursionError, subprocess.SubprocessError) as error:
            return f'無法核對這次刪除（{type(error).__name__}）'

    def check(self):
        if kept := [rule for rule in self.rules if rule not in ('delete-user-data', DELETE_RULE)
                    and re.search(r'刪|shred|delet', rule, re.I)]:
            fail(f'全域 must_ask 仍寫著「{kept[0]}」')
        if not self.given or self.method not in ('trash', 'backup'):
            fail('沒有申報要刪除的路徑和還原方法')
        if self.days is None or self.days < MIN_DAYS:
            fail(f'保留期限不到 {MIN_DAYS} 天')
        self.days_end()
        if (self.method == 'backup') != bool(self.given_backups):
            fail('還原方法和備份位置對不起來')
        paths = [real(text, '要刪除的路徑') for text in self.given]
        backups = [real(text, '備份') for text in self.given_backups]
        self.paths, self.backups = paths, backups
        if any(overlap(a, b) for n, a in enumerate(paths) for b in paths[n + 1:]):
            fail('要刪除的路徑互相重疊')
        self.guard_places()
        if problem := card_problem(self.card, self.confirm, paths, backups):
            fail(problem)
        earlier(self.decisions, paths)
        secret = host_guard()
        for path in paths:
            if part := next((part for part in path.parts if SECRET_NAME.search(part)), None):
                fail(f'路徑像是機密資料：{part}')
        self.before = self.state()
        if self.method == 'trash':
            for path in paths:
                contents(path, secret)
            check_trash(paths, self.days)
        else:
            check_backup(paths, backups, secret)

    def guard_places(self):
        """Never a system folder, the home or project folder, LAT's own records or the trash."""
        root = preauth.locate_project(self.workspace)[0] or self.workspace
        whole = [Path.home(), self.workspace, root, home_trash()]
        lat = [self.decisions.parent, home_trash()]
        for path in self.paths:
            if (len(path.parts) < 3 or os.path.ismount(path)
                    or any(within(place.resolve(), path) for place in whole)
                    or any(overlap(place.resolve(), path) for place in lat)):
                fail(f'這個位置不能由參謀決定刪除：{path}')

    def state(self):
        return [signature(path) for path in (*self.paths, *self.backups)]

    def recheck(self):
        """The same check when the vote ends: the data, the backup and the records may have changed."""
        before = self.before

        def again():
            self.check()
            if self.before != before:
                fail('投票期間資料或備份有變動')
        self.problem = self.problem or self.reason(again)
        return self.problem

    def days_end(self):
        try:
            end = datetime.now(timezone.utc) + timedelta(days=self.days)
            return end.astimezone(ZoneInfo('Asia/Taipei')).date().isoformat()
        except OverflowError:
            fail('保留期限讀不懂')

    def context(self):
        """What the advisors are told."""
        return dict(option=self.confirm, paths=[str(p) for p in self.paths], restore=self.method,
                    backups=[str(p) for p in self.backups], keep_days=self.days)

    def names(self):
        """The record line that ties later questions to the same data."""
        shown = [str(p) for p in self.paths] or [os.path.normpath(p) for p in self.given if os.path.isabs(p)]
        return f'- delete-paths: {json.dumps(shown, ensure_ascii=False)}\n' if shown else ''

    def record(self):
        """The record lines of an approved deletion."""
        return (f'- restore: {self.method}\n- keep-days: {self.days}\n- keep-until: {self.days_end()}\n'
                + (f'- restore-backups: {json.dumps([str(p) for p in self.backups], ensure_ascii=False)}\n'
                   if self.backups else ''))

    def next_step(self):
        listed = shlex.join(map(str, self.paths))
        if self.method == 'trash':
            return (f'Delete only with: trash-put -- {listed}\nUndo with: trash-restore <path>. '
                    f'Leave it in the trash until {self.days_end()}.')
        return (f'Delete exactly: {listed}\nUndo by copying back from: {shlex.join(map(str, self.backups))}. '
                f'Keep these copies until {self.days_end()}.')


def describe(data):
    """How a settled deletion comes back and for how long, for the board; None for other records."""
    method = {'trash': '從垃圾桶還原', 'backup': '從備份還原'}.get(data.get('restore'))
    if method and 'keep-days' in data:
        until = f"（到 {data['keep-until']}）" if 'keep-until' in data else ''
        return f"{method}，至少保留 {data['keep-days']} 天{until}"
