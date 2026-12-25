"""Deletions of user data that two advisors may approve because they can be undone (#1048).

The asker declares the exact paths, how to bring them back and for how long. This module checks all
of it on this host, before the vote and after it, and writes itself what the approval covers. Whatever
cannot be checked goes to the user. `L delete ID` checks once more and deletes exactly that."""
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
from urllib.parse import unquote_to_bytes
from zoneinfo import ZoneInfo

import lat_preauth as preauth

MIN_DAYS = 30
MAX_ENTRIES = 200_000
MAX_BYTES = 10 << 30
MAX_PATHS = 20
SHOWN_NAMES = 200  # file names the advisors read
# Only this exact global must-ask entry opens the advisors' vote (D171, D173), and only when no other
# entry can be about deleting data.
DELETE_RULE = '不能還原的刪除與機密檔的 shred'
OTHER_RULE = re.compile(r'刪|移除|清|抹|銷毀|丟|資料|檔案|shred|delet|remov|eras|purg|wip|data|file', re.I)
# Emptied by the system, or not on a disk: nothing kept there lasts.
TEMPORARY = ('/tmp', '/var/tmp', '/dev', '/run', '/proc', '/sys')
SECRET_NAME = re.compile(
    r'secret|credential|password|private[_-]?key|api[_-]?key|(?:^|[._ -])(?:passwd|tokens?|keystore|wallet|vault|'
    r'htpasswd|netrc|pgpass|npmrc|pypirc|ssh|gnupg|aws|kube|keys)(?:[._ -]|$)|'
    r'(?:^|[._-])id_(?:rsa|dsa|ecdsa|ed25519)|\.(?:pem|key|p12|pfx|jks|kdbx?|gpg|pgp|ppk|ovpn|keychain)(?:\.|$)|'
    r'密碼|金鑰|機密|憑證', re.I)
# An archive can hold a secret file nobody sees: (offset, first bytes).
ARCHIVES = ((0, b'PK\x03\x04'), (0, b'PK\x05\x06'), (0, b'\x1f\x8b'), (0, b'BZh'), (0, b'\xfd7zXZ'), (0, b'7z\xbc\xaf'),
            (0, b'Rar!'), (0, b'\x28\xb5\x2f\xfd'), (257, b'ustar'))
ARCHIVE_NAME = re.compile(r'\.(?:tar|cpio|iso|img|dmg|zip|7z|rar|t?gz|t?bz2|t?xz|zst|lz4|br)$', re.I)
# What the card's prose may not name: a store no path stands for, a secret, or a step that cannot be
# undone. Prose this misses changes nothing: the approval is the tool's own statement.
BEYOND = re.compile(
    r'資料庫|資料表|磁碟區|雲端|遠端|容器|伺服器|\b(?:database|table|sql\w*|db|redis|postgres\w*|mysql|mongo\w*|volumes?|'
    r'docker|containers?|bucket|s3|cloud|remote|server|ssh|rclone)\b|'
    r'shred|trash-(?:empty|rm)|永久|(?:無法|不能|不可)(?:再)?(?:還原|復原|恢復|逆)|\birreversib|\bpermanent|'
    r'機密|金鑰|密碼|憑證|\bsecrets?\b|\bcredentials?\b|\bpasswords?\b', re.I | re.A)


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


def lasts(place):
    return not any(within(place, Path(folder)) for folder in TEMPORARY) and '.cache' not in place.parts


def contents(root, secret=None):
    """{relative path: what it holds}, reading every file. `secret`: refuse what is or may hold a secret."""
    found, read = {}, 0
    for path, info in entries(root):
        mode = info.st_mode
        if secret and (SECRET_NAME.search(path.name) or secret(str(path), '/', exact=True)):
            fail(f'包含機密檔：{path}')
        if stat.S_ISREG(mode):
            read += info.st_size
            if read > MAX_BYTES:
                fail(f'檔案太大，無法逐一讀過：{root}')
            digest, tail = hashlib.sha256(), b''
            with path.open('rb') as stream:
                block = stream.read(1 << 20)
                if secret and (ARCHIVE_NAME.search(path.name)
                               or any(block[at:at + len(magic)] == magic for at, magic in ARCHIVES)):
                    fail(f'壓縮檔裡可能有機密檔：{path}')
                while block:
                    if secret and b'PRIVATE KEY-----' in tail + block:
                        fail(f'包含機密檔：{path}')
                    digest.update(block)
                    tail, block = block[-16:], stream.read(1 << 20)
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
    if not lasts(trash.resolve()):
        fail(f'垃圾桶放在會被清掉的位置：{trash}')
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
    """Each backup is a plain copy elsewhere that lasts, read back and equal to its original.
    Returns {path: its backup}, the only pairing used from here on."""
    if len(backups) != len(paths):
        fail('每個要刪除的路徑都要有一份對應的備份')
    pairs = dict(zip(paths, backups, strict=True))
    for path, backup in pairs.items():
        if any(overlap(backup, other) for other in paths) or sum(overlap(backup, b) for b in backups) != 1:
            fail(f'備份和要刪除的資料放在一起：{backup}')
        if (not lasts(backup) or re.search(r'/\.?Trash(?:-\d+)?(?:/|$)', str(backup))):
            fail(f'備份放在會被清掉的位置：{backup}')
        originals = {(info.st_dev, info.st_ino) for _, info in entries(path)}
        if any((info.st_dev, info.st_ino) in originals for _, info in entries(backup)):
            fail(f'備份和原檔是同一個檔案：{backup}')
        if contents(path, secret) != contents(backup):
            fail(f'備份讀回後和原檔不同：{backup}')
    return pairs


def earlier(decisions, paths, own=None):
    """A question about the same data that already reached the user, or a backup still promised."""
    from lat_ask import SETTLED, fields
    for record in decisions.glob('*.md'):
        text = record.read_text()
        data = fields(text)
        if data.get('subject') != 'delete-user-data' or record.stem == own:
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


def card_problem(card, paths, backups, names):
    """What the asker's own words name beyond the declaration, or None. A path has to stand alone:
    only a declared one, or something that exists below it, is known."""
    text = unicodedata.normalize('NFKC', card)
    if found := BEYOND.search(text):
        return f'卡片寫到「{found[0]}」'
    home = str(Path.home())
    for path in sorted({*paths, *backups}, key=lambda p: -len(str(p))):
        spelled = [str(path)] + ([prefix + str(path)[len(home):] for prefix in ('~', '$HOME', '${HOME}')]
                                 if within(path, Path(home)) else [])

        def known(found):
            below = found[1].strip('/')
            fine = '..' not in below.split('/') and os.path.lexists(path / below)
            return ' ' if fine else found[0]
        for name in spelled:
            text = re.sub(r'(?<![\w/.~$@-])(?<![A-Za-z0-9_]:)' + re.escape(unicodedata.normalize('NFKC', name))
                          + r'((?:/[\w.@+-]*[\w@+-])*/?)(?![\w/\\*?{\[$~@%+-]|\.\w)', known, text)
    if found := (re.search(r'\S*(?:[/\\*{}\[\]$~]|\.\.)\S*', text)
                 or re.search(r'\S*\?[\w.-]\S*', card)  # as typed: a full-width ？ ends a sentence
                 or re.search(r'[A-Za-z][\w.-]+:[\w.~-]\S*', text, re.A)):
        return f'卡片寫到沒有申報的位置 {found[0]}'
    for found in re.findall(r'[\w-]+(?:\.[\w-]+)*\.[A-Za-z]\w*', text):
        if found not in names:
            return f'卡片寫到沒有申報的檔案 {found}'


def code(path):
    """A path as Markdown code, so the card shows every character of it."""
    fence = '`' * (max(map(len, re.findall('`+', str(path))), default=0) + 1)
    pad = ' ' if '`' in str(path) else ''
    return f'{fence}{pad}{path}{pad}{fence}'


def literal(reason):
    """A reason that may quote a path, with Markdown's marks escaped."""
    return re.sub(r'([\\\\`*_\[\]<>~])', r'\\\1', reason)


METHODS = {'trash': '從垃圾桶還原', 'backup': '從備份還原'}


class Deletion:
    """One declared deletion. `problem` says why it may not go on; None lets it."""

    def __init__(self, workspace, decisions, rules, paths, method, backups, days, own=None):
        self.workspace, self.decisions, self.rules, self.own = workspace, decisions, rules, own
        self.given, self.method, self.given_backups, self.days = paths or [], method, backups or [], days
        self.paths, self.backups, self.names, self.pairs, self.state = [], [], [], {}, None
        self.problem = self.reason(self.check)

    def reason(self, step):
        try:
            step()
        except Unverified as error:
            return str(error)
        except (OSError, ValueError, TypeError, RecursionError, subprocess.SubprocessError) as error:
            return f'無法核對這次刪除（{type(error).__name__}）'

    def check(self):
        if DELETE_RULE not in self.rules:
            fail(f'全域 must_ask 沒有「{DELETE_RULE}」這一項')
        if kept := [rule for rule in self.rules if rule not in ('delete-user-data', DELETE_RULE)
                    and OTHER_RULE.search(rule)]:
            fail(f'全域 must_ask 還寫著「{kept[0]}」')
        if not self.given or self.method not in METHODS:
            fail('沒有申報要刪除的路徑和還原方法')
        if len(self.given) > MAX_PATHS:
            fail(f'一次申報超過 {MAX_PATHS} 個路徑')
        if self.days is None or self.days < MIN_DAYS:
            fail(f'保留期限不到 {MIN_DAYS} 天')
        self.until()
        if (self.method == 'backup') != bool(self.given_backups):
            fail('還原方法和備份位置對不起來')
        paths = [real(text, '要刪除的路徑') for text in self.given]
        backups = [real(text, '備份') for text in self.given_backups]
        self.paths, self.backups = paths, backups
        if any(overlap(a, b) for n, a in enumerate(paths) for b in paths[n + 1:]):
            fail('要刪除的路徑互相重疊')
        self.guard_places()
        earlier(self.decisions, paths, self.own)
        secret = host_guard()
        for path in paths:
            if part := next((part for part in path.parts if SECRET_NAME.search(part)), None):
                fail(f'路徑像是機密資料：{part}')
        found = {str(path): signature(path) for path in (*paths, *backups)}
        self.state = hashlib.sha256(json.dumps(found).encode('utf-8', 'surrogateescape')).hexdigest()
        self.names = [entry[0] for path in paths for entry in found[str(path)]]
        if self.method == 'trash':
            for path in paths:
                contents(path, secret)
            check_trash(paths, self.days)
        else:
            self.pairs = check_backup(paths, backups, secret)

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

    def read_card(self, card, options, confirm, keep):
        """Two options only, the declared deletion and keeping the data, and no other target in the prose."""
        if self.problem:
            return
        if set(options) != {confirm, keep} or confirm == keep:
            self.problem = '卡片除了申報的刪除和保留資料，還有別的選項'
            return
        known = {part for name in (*self.names, *map(str, self.backups)) for part in Path(name).parts}
        self.problem = self.reason(lambda: (found := card_problem(card, self.paths, self.backups, known)) and fail(found))

    def recheck(self):
        """The same check when the vote ends: the data, the backup and the records may have changed."""
        before = self.state

        def again():
            self.check()
            if self.state != before:
                fail('資料或備份有變動')
        self.problem = self.problem or self.reason(again)
        return self.problem

    def until(self):
        try:
            end = datetime.now(timezone.utc) + timedelta(days=self.days)
            return end.astimezone(ZoneInfo('Asia/Taipei')).date().isoformat()
        except OverflowError:
            fail('保留期限讀不懂')

    def statement(self, show=str):
        """The whole of what an approval covers. `show`: how a path is written."""
        back = f"（{'、'.join(map(show, self.backups))}）" if self.backups else ''
        return (f"只刪除 {'、'.join(map(show, self.paths))}；{METHODS[self.method]}{back}；"
                f'刪除後至少保留 {self.days} 天（到 {self.until()}）')

    def write_card(self, card, confirm, keep):
        """The asker's card with the tool's statement and the tool's own words for both options."""
        from lat_ask import MARK, SINGLE, assemble, regions
        title, selectable, *rest = regions(card)
        start = re.search(SINGLE, selectable, re.M).start()
        before, self.background = selectable[:start].rstrip('\n'), selectable[start:]
        labels = {confirm: '刪除上面列出的資料，之後可以還原', keep: '不刪除，資料全部保留'}
        body = (f'{before}\n\n{MARK}核准範圍：{self.statement(code)}。其他文字提到的動作都不算核准。\n\n'
                + '\n'.join(f'- {letter}. {labels[letter]}' for letter in sorted(labels)))
        return assemble(title, body, *rest)

    def context(self):
        """What the advisors are told."""
        return dict(approval=self.statement(), background=self.background, files=self.names[:SHOWN_NAMES],
                    files_not_shown=max(0, len(self.names) - SHOWN_NAMES))

    def declared(self):
        """The record line that ties later questions to the same data."""
        shown = [str(p) for p in self.paths] or [os.path.normpath(p) for p in self.given if os.path.isabs(p)]
        return f'- delete-paths: {json.dumps(shown, ensure_ascii=False)}\n' if shown else ''

    def record(self):
        """The record lines of an approved deletion."""
        return (f'- approves: {self.statement()}\n- restore: {self.method}\n- keep-days: {self.days}\n'
                f'- keep-until: {self.until()}\n- delete-state: {self.state}\n'
                + (f'- restore-backups: {json.dumps([str(p) for p in self.backups], ensure_ascii=False)}\n'
                   if self.backups else ''))


KEPT = '- approves: 不刪除任何資料\n'


def noted(text, lines):
    """The record with more header lines."""
    head, mark, rest = text.partition('\n## ')
    return head.rstrip('\n') + '\n' + lines + mark + rest


def opened(paths):
    """A file at or below `paths` that a program of this user holds open or works in, or None."""
    for link in (*Path('/proc').glob('[0-9]*/fd/*'), *Path('/proc').glob('[0-9]*/cwd')):
        try:
            target = Path(os.readlink(link))
        except OSError:
            continue
        if any(within(target, path) for path in paths):
            return target


def aside(path, key):
    """Where a path waits while it is compared: under its own name, in one folder beside it."""
    return path.parent / f'.lat-delete-{key}' / path.name


def remove(pairs, key):
    """Delete the paths of {path: backup}. Everything is first moved aside, so what is compared is what
    goes; a difference, also one made while comparing, puts all of it back."""
    folders = []
    try:
        for folder in {aside(path, key).parent for path in pairs}:
            folder.mkdir(mode=0o700)
            folders.append(folder)
        for path in pairs:
            inode = path.lstat().st_ino
            os.rename(path, aside(path, key))
            if aside(path, key).lstat().st_ino != inode:
                fail(f'資料在刪除前有變動：{path}')
        # Only once all are moved: moving one hard link changes the ctime of the others.
        before = {path: signature(aside(path, key)) for path in pairs}
        for path, backup in pairs.items():
            if contents(aside(path, key)) != contents(backup):
                fail(f'資料在刪除前有變動：{path}')
        for path, state in before.items():
            if signature(aside(path, key)) != state or opened([aside(path, key)]):
                fail(f'資料在刪除前有變動：{path}')
    except BaseException:
        for path in pairs:
            if aside(path, key).parent in folders and os.path.lexists(aside(path, key)) and not os.path.lexists(path):
                os.rename(aside(path, key), path)
        for folder in folders:
            if not os.listdir(folder):
                folder.rmdir()
        raise
    for folder in folders:
        shutil.rmtree(folder)


def trash(paths):
    """Move the paths to the trash and see that these very files arrived. Returns {path: its entry}, or None
    for a path without exactly one: hard links share an inode, so the entry's own original path counts too."""
    inodes = {path: path.lstat().st_ino for path in paths}
    subprocess.run(['trash-put', '--', *map(str, paths)], check=True, capture_output=True, timeout=600)
    arrived = {}
    with os.scandir(home_trash() / 'files') as found:
        for entry in found:
            if entry.inode() in inodes.values():
                arrived.setdefault(entry.inode(), []).append(Path(entry.path))
    if missing := [str(path) for path, inode in inodes.items() if inode not in arrived]:
        fail(f"進垃圾桶的不是核對過的檔案：{'、'.join(missing)}")

    def original(entry):
        try:
            info = info_of(entry).read_bytes()
        except OSError:
            return None
        line = re.search(rb'(?m)^Path=(.*)$', info)
        return line and Path(os.fsdecode(unquote_to_bytes(line[1])))
    places = {}
    for path, inode in inodes.items():
        own = [entry for entry in arrived[inode] if original(entry) == path]
        places[path] = own[0] if len(own) == 1 else None
    return places


def info_of(entry):
    return entry.parent.parent / 'info' / f'{entry.name}.trashinfo'


def undo(places, trashed):
    """One shell line per path of {path: its trash entry or its backup}. Each stands alone,
    overwrites nothing, not even a dangling link, and names the exact place: trash-restore asks, and also
    lists older entries of the path."""
    lines = []
    for path, place in places.items():
        to = shlex.quote(str(path))
        if not place:
            lines.append(f'# No single trash entry for {to}: find it with trash-restore {to}')
            continue
        source = shlex.quote(str(place))
        bring = f'mv -- {source} {to} && rm -- {shlex.quote(str(info_of(place)))}' if trashed else f'cp -a -- {source} {to}'
        lines.append(f'if [ -e {to} ] || [ -L {to} ]; then echo not restored, something is there: {to} >&2; false; '
                     f'else {bring}; fi')
    return '\n'.join(lines)


def whereabouts(paths, key, inodes=None):
    """Where each declared path is after a run that did not finish. `inodes`: what the paths were, known
    only in that run; a later one cannot tell the data from something new in its place."""
    lines = []
    for path in paths:
        there = os.path.lexists(path)
        if there and inodes and path.lstat().st_ino == inodes[path]:
            lines.append(f'{path}: still there, not deleted')
            continue
        lines.append(f'{path}: ' + (f'moved aside, maybe partly deleted: {aside(path, key)}'
                                    + ('; what is at the path now is something else' if there else '')
                                    if os.path.lexists(aside(path, key)) else
                                    'something is at the path; the trash or backup may hold the approved data' if there
                                    else 'gone; bring it back as the record says'))
    return '\n'.join(lines)


def carry_out(args):
    """Check the settlement and the data once more, then delete exactly the declared paths, once."""
    from lat_ask import decision, fields, locked, owns, replace, session, shared, subjects
    workspace, sid, _ = session(args)
    path = decision(workspace, args.id)
    if not path.exists():
        raise ValueError(f'{args.id} is not a decision record')
    # The lock keeps a reopening, an answer and a second run out until the outcome is written.
    with locked(path):
        text = path.read_text()
        data = fields(text)
        if not owns(sid, data):
            raise ValueError(f'{args.id} is not a question of this session')
        if data.get('status') != 'advisor-resolved' or not {'restore', 'delete-state', 'delete-paths'} <= set(data):
            raise ValueError(f'{args.id} is no settled deletion. Nothing was deleted')
        paths = [Path(p) for p in json.loads(data['delete-paths'])]
        if 'deleted-at' in data:
            raise ValueError(f"{args.id} was carried out at {data['deleted-at']}. Nothing more was deleted")
        if 'delete-started' in data:
            raise ValueError(f'An earlier run of {args.id} did not finish. Nothing more was deleted; see where the '
                             f'data is, then ask again for what is left:\n{whereabouts(paths, args.id)}')
        found = Deletion(workspace, shared(workspace) / 'decisions', subjects(), list(map(str, paths)), data['restore'],
                         json.loads(data.get('restore-backups', '[]')), int(data['keep-days']), own=args.id)
        problem = found.problem or (None if found.state == data['delete-state'] else '定案後資料或備份有變動')
        if not problem and found.method == 'backup' and (busy := opened(paths)):
            problem = f'還有程式開著這個檔案：{busy}'
        if problem:
            raise ValueError(f'Nothing was deleted: {problem}. Ask again with a new card')
        inodes = {p: p.lstat().st_ino for p in paths}
        text = noted(text, f'- delete-started: {datetime.now(timezone.utc).isoformat()}\n')
        replace(path, text)
        try:
            if found.method == 'trash':
                back = undo(trash(paths), True)
            else:
                remove(found.pairs, args.id)
                back = undo(found.pairs, False)
        except (OSError, ValueError, subprocess.SubprocessError) as error:
            state = whereabouts(paths, args.id, inodes)
            replace(path, text.rstrip('\n') + f'\n\n## 刪除結果\n\n沒有完成：{error}\n{state}\n')
            raise ValueError(f'The deletion did not finish: {error}\n{state}') from None
        indented = '\n'.join('    ' + line for line in back.splitlines())
        text = re.sub(r'(?m)^- keep-until: .*$', f'- keep-until: {found.until()}', text, count=1)
        text = noted(text, f'- deleted-at: {datetime.now(timezone.utc).isoformat()}\n')
        replace(path, text.rstrip('\n') + f"\n\n## 刪除結果\n\n已刪除：{'、'.join(map(str, paths))}\n還原指令，每個路徑一行：\n\n{indented}\n")
    print(f'Deleted what {args.id} approved. Keep it restorable until {found.until()}.')
    print(f'Undo, one line per path:\n{back}')


def command(key, client):
    return shlex.join(['uv', 'run', '--no-project', 'python', str(Path(__file__).with_name('lat.py')),
                       'delete', key, '--client', client])


def register(subparsers):
    parser = subparsers.add_parser('delete', help='Carry out one settled deletion: check it again, then delete exactly '
                                   'the paths its record declares')
    parser.add_argument('id', metavar='ID', help='decision record of the settlement')
    parser.add_argument('--client', choices=('codex', 'claude', 'agy'), default='codex')
    parser.set_defaults(func=carry_out)


def deleted(data):
    """What a settled deletion deletes, for the board: the first paths and how many there are."""
    paths = json.loads(data.get('delete-paths', '[]')) if 'restore' in data else []
    more = f' 等 {len(paths)} 個' if len(paths) > 3 else ''
    return '、'.join(paths[:3]) + more if paths else None


def describe(data):
    """How a settled deletion comes back and for how long, for the board; None for other records."""
    method = METHODS.get(data.get('restore'))
    if method and 'keep-days' in data:
        until = f"（到 {data['keep-until']}）" if 'keep-until' in data else ''
        return f"{method}，至少保留 {data['keep-days']} 天{until}"
