"""Acceptance locks of sites that several branches deploy to (ouob-tw/LoopAgentTeams-work#1152).

Two kinds of file in the project's .lat:

- site-deploy-<site>.lock, held (flock) from the last lock check until the deploy is recorded, so
  one site never has two deploys, or a deploy and an unlock, at once. It ends with its process.
- site-locks.json, {site: entry}, says who may deploy next. It outlives a killed deploy: the entry is
  written as `deploying` before the command runs and becomes `locked` after it. Each read-change-write
  holds site-locks.lock.

Always take the site's lock before site-locks.lock.

A revision is never used again, not even after an unlock or a reset removed the entry it was on:
each is the time in milliseconds, or one more than the entry's last one when that is larger. So a page or
command that saw an older lock can never release a newer one."""
from contextlib import ExitStack, contextmanager
from datetime import datetime, timedelta
import errno
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import time
from typing import NamedTuple

import lat_preauth as preauth

DEPLOYING, LOCKED = 'deploying', 'locked'
FILE, STATE_LOCK = 'site-locks.json', 'site-locks.lock'
MISSING = 'missing'  # the fingerprint of a file that is not there
COMMIT = re.compile(r'[0-9a-f]{40}|[0-9a-f]{64}')
SHOWN = ('status', 'branch', 'commit', 'revision', 'locked_at', 'locked_by', 'last_error', 'previous')


class LockRefused(preauth.Refused):
    """Nothing was changed. `code` names the reason for programs."""

    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


class Snapshot(NamedTuple):
    file_sha256: str = None  # of the raw bytes; None when they could not be read
    entries: dict = {}
    file_error: str = None  # why the file as a whole cannot be used
    stages: tuple = None

    def error(self, site):
        """Why this site's entry cannot be used, or None (also when it has none)."""
        return entry_error(site, self.entries[site], self.stages) if site in self.entries else None


def entry_error(site, entry, stages, snapshot=False):
    """Why the entry is corrupt, or None. With `stages` its holder must be a branch that could have
    locked a site: one the release flow puts after the first. Any other name has no rank to compare,
    so it may not decide who deploys."""
    if not isinstance(entry, dict):
        return 'the entry is not an object'
    if entry.get('site') != site:
        return '`site` is not the site it is stored under'
    if entry.get('status') not in (DEPLOYING, LOCKED):
        return f'`status` is not {DEPLOYING} or {LOCKED}'
    if not isinstance(entry.get('commit'), str) or not COMMIT.fullmatch(entry['commit']):
        return '`commit` is not a full commit ID'
    if type(entry.get('revision')) is not int or entry['revision'] < 1:
        return '`revision` is not a positive whole number'
    for key in ('branch', 'locked_by'):
        if not isinstance(entry.get(key), str) or not entry[key].strip():
            return f'`{key}` is missing'
    if preauth.short_branch(entry['branch']) != entry['branch'] or not preauth.valid_branch(entry['branch']):
        return '`branch` is not a branch name'
    if stages and not may_hold(entry['branch'], stages):
        return f'`branch` {json.dumps(entry["branch"])} is not a branch that locks a site ({", ".join(stages[1:])})'
    try:
        if datetime.fromisoformat(entry['locked_at']).utcoffset() != timedelta(0):
            raise ValueError
    except (KeyError, TypeError, ValueError):
        return '`locked_at` is not a UTC time'
    if not isinstance(entry.get('last_error', ''), str):
        return '`last_error` is not text'
    if entry.get('previous') is not None:
        if snapshot:
            return '`previous` has a `previous` of its own'
        if why := entry_error(site, entry['previous'], stages, snapshot=True):
            return f'`previous`: {why}'
    return None


def next_revision(*entries):
    used = [entry['revision'] for entry in entries
            if isinstance(entry, dict) and type(entry.get('revision')) is int]
    return max([time.time_ns() // 1_000_000, *(value + 1 for value in used)])


def rank(branch, stages):
    """The branch's place in integration < preview < production; one outside them comes first."""
    return stages.index(branch) if branch in stages else -1


def may_hold(branch, stages):
    """Whether this branch can lock a site: the release flow has it, after its first branch. What a deploy
    writes and what a reader takes for corrupt both follow from this."""
    return rank(branch, stages) > 0


@contextmanager
def opened_lock(path):
    """A lock file open for flock and a note. Refused unless the open file itself is a regular one with no
    other name: a link would make the note overwrite some other file."""
    path.parent.mkdir(parents=True, exist_ok=True)
    try:
        number = os.open(path, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC, 0o600)
    except OSError as error:
        if error.errno == errno.ELOOP:
            raise LockRefused('lock-file', f'{path} is a symbolic link, not a lock file; remove it') from None
        raise
    with os.fdopen(number, 'r+b', buffering=0) as stream:
        found = os.fstat(number)
        if not stat.S_ISREG(found.st_mode) or found.st_nlink != 1:
            raise LockRefused('lock-file', f'{path} is not a regular file with one name; remove it')
        yield stream


class SiteLocks:
    """`stages` are the release flow's branches in order (lat_preauth.site_stages); None when they cannot
    be known, and then an entry's holder is checked as a branch name only."""

    def __init__(self, lat, stages=None):
        self.lat = Path(lat)
        self.stages = stages
        self.path = self.lat / FILE

    def read(self):
        try:
            raw = self.path.read_bytes()
        except FileNotFoundError:
            return Snapshot(MISSING)
        except OSError as error:
            return Snapshot(file_error=f'cannot be read: {error.strerror or type(error).__name__}')
        found = hashlib.sha256(raw).hexdigest()
        try:
            entries = json.loads(raw)
        except (ValueError, RecursionError) as error:
            return Snapshot(found, file_error=f'is not valid JSON ({type(error).__name__})')
        if not isinstance(entries, dict):
            return Snapshot(found, file_error='is not a JSON object')
        return Snapshot(found, entries, stages=self.stages)

    def _write(self, entries):
        """Under site-locks.lock. Entries of other sites, corrupt ones too, are kept as they are."""
        preauth.write_text_atomic(self.path, json.dumps(entries, indent=2) + '\n')

    @contextmanager
    def _changing(self):
        with opened_lock(self.lat / STATE_LOCK) as stream:
            fcntl.flock(stream, fcntl.LOCK_EX)
            yield self.read()

    @contextmanager
    def execution(self, site, holder, wait=0):
        """Hold the site: no other deploy, unlock or repair of it runs meanwhile. Refused, after `wait`
        seconds, while another process has it."""
        if not preauth.SITE_NAME.fullmatch(site):
            raise LockRefused('invalid', f'`{site}` is not a site name')
        path = self.lat / f'site-deploy-{site}.lock'
        deadline = time.monotonic() + wait
        with opened_lock(path) as stream:
            while True:
                try:
                    fcntl.flock(stream, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    break
                except BlockingIOError:
                    if time.monotonic() >= deadline:
                        stream.seek(0)
                        who = ' '.join(stream.read(500).decode('utf-8', 'replace').split()) or 'another process'
                        raise LockRefused('busy', f'site `{site}` is in use by {who}; try again when it '
                                                  'has finished') from None
                    time.sleep(0.05)
            stream.truncate(0)  # Only a note for whoever is refused; the flock is the lock.
            stream.write(f'{holder} (pid {os.getpid()}, since {now()})\n'.encode())
            yield

    # Deploying

    def problem(self, site, branch, snapshot=None):
        """(why this branch may not deploy to the shared site now, what to do), or None."""
        found = snapshot or self.read()
        if found.file_error:
            return (f'the site lock file {self.path} {found.file_error}, so no shared site may be deployed to',
                    f'look at it, then run `{reset_command(found.file_sha256)}`' if found.file_sha256
                    else 'make that file readable')
        if why := found.error(site):
            return (f'the lock entry of site `{site}` in {self.path} is corrupt: {why}',
                    f'look at it, then run `{repair_command(site, found.file_sha256)}`')
        entry, stages = found.entries.get(site), self.stages
        if entry is None or entry['branch'] == branch or rank(branch, stages) > rank(entry['branch'], stages):
            return None
        doing = 'is being deployed to' if entry['status'] == DEPLOYING else 'is under acceptance on'
        return (f'`{entry["branch"]}` {entry["commit"][:12]} {doing} the shared site `{site}` ({entry["status"]} '
                f'since {entry["locked_at"]} by {entry["locked_by"]}, revision {entry["revision"]}), so `{branch}` '
                'may not replace it; merge and push are not affected',
                f'wait until that commit is pushed to `{stages[-1]}`, or, once the user ends the acceptance, '
                f'run `{unlock_command(site, entry["revision"])}`')

    def begin(self, site, branch, commit, by):
        """Protect the site before its command runs, keeping the lock it had. Call within execution()."""
        with self._changing() as found:
            if refused := self.problem(site, branch, found):
                raise LockRefused('locked', ' → '.join(refused))
            before = found.entries.get(site)
            entry = dict(site=site, status=DEPLOYING, branch=branch, commit=commit, revision=next_revision(before),
                         locked_at=now(), locked_by=by)
            if before:
                entry['previous'] = {key: value for key, value in before.items() if key != 'previous'}
            self._write({**found.entries, site: entry})
            return entry

    def _settle(self, begun, entry):
        with self._changing() as found:
            if found.file_error:
                raise ValueError(f'{self.path} {found.file_error}')
            entry['revision'] = next_revision(begun, found.entries.get(begun['site']))
            self._write({**found.entries, begun['site']: entry})
            return entry

    def succeed(self, begun):
        entry = {key: value for key, value in begun.items() if key != 'previous'}
        return self._settle(begun, dict(entry, status=LOCKED, locked_at=now()))

    def fail(self, begun, error):
        """The command failed: back to the lock the site had, or, when it had none, still protected."""
        entry = dict(begun.get('previous') or begun)
        if entry['status'] == DEPLOYING:
            entry['last_error'] = error
        return self._settle(begun, entry)

    # Unlocking

    def release_shipped(self, shipped, holder, wait=2):
        """Remove every `locked` entry whose commit `shipped(commit)` says production now has. One still
        `deploying` stays until a retry succeeds or someone unlocks it: nobody knows what runs there.
        Returns (released entries, reasons why others that might be due were left)."""
        released, left = [], []
        first = self.read()
        if first.file_error:
            return released, [f'{self.path} {first.file_error}']
        for site in first.entries:
            if why := first.error(site):
                left.append(f'the entry of `{site}` is corrupt: {why}')
                continue
            if not shipped(first.entries[site]['commit']):
                continue
            try:
                with self.execution(site, holder, wait), self._changing() as found:
                    # Read again: another commit may have been deployed there meanwhile.
                    entry = found.entries.get(site)
                    if entry is None and not found.file_error:
                        continue
                    if why := found.file_error or found.error(site):
                        raise ValueError(f'the lock of `{site}` became unreadable: {why}')
                    if entry['status'] != LOCKED:
                        left.append(f'the deploy of `{entry["branch"]}` {entry["commit"][:12]} to `{site}` never '
                                    'finished, so it stays protected; deploy again or run '
                                    f'`{unlock_command(site, entry["revision"])}`')
                    elif shipped(entry['commit']):
                        self._write({key: value for key, value in found.entries.items() if key != site})
                        released.append(entry)
            except (OSError, ValueError) as error:
                left.append(str(error))
        return released, left

    def unlock(self, site, revision, holder):
        """Remove the lock the caller saw; returns it."""
        with self.execution(site, holder, 0.5), self._changing() as found:
            if found.file_error:
                raise LockRefused('file-corrupt', f'{self.path} {found.file_error}')
            if why := found.error(site):
                raise LockRefused('entry-corrupt', f'the lock entry of `{site}` is corrupt: {why}')
            if site not in found.entries:
                raise LockRefused('not-locked', f'site `{site}` has no lock')
            entry = found.entries[site]
            if entry['revision'] != revision:
                raise LockRefused('stale', f'site `{site}` is now at revision {entry["revision"]} '
                                           f'(`{entry["branch"]}` {entry["commit"][:12]}), not {revision}')
            self._write({key: value for key, value in found.entries.items() if key != site})
            return entry

    def repair(self, site, sha256, holder):
        """Remove one corrupt entry from the very file the caller saw; other sites keep theirs."""
        with self.execution(site, holder, 0.5), self._changing() as found:
            same_file(found, sha256)
            if found.file_error:
                raise LockRefused('file-corrupt', f'{self.path} {found.file_error}')
            if not found.error(site):
                raise LockRefused('not-corrupt', f'the lock entry of `{site}` is not corrupt'
                                  if site in found.entries else f'site `{site}` has no lock entry')
            self._write({key: value for key, value in found.entries.items() if key != site})

    def reset(self, sha256, shared, holder):
        """Move the very corrupt file the caller saw aside and start an empty one; returns the backup.
        `shared` are the sites it protects: none may be in use."""
        with ExitStack() as held:
            for site in sorted(shared):
                held.enter_context(self.execution(site, holder, 0.5))
            found = held.enter_context(self._changing())
            same_file(found, sha256)
            if not found.file_error:
                raise LockRefused('not-corrupt', f'{self.path} is not corrupt as a whole')
            stamp = preauth.current_time().strftime('%Y%m%dT%H%M%S.%fZ')
            backup = self.path.with_name(f'{FILE}.corrupt.{stamp}')
            if os.path.lexists(backup):
                raise LockRefused('busy', f'{backup} exists already; run the same command again')
            os.replace(self.path, backup)
            self._write({})
            return backup

    # Reporting

    def state(self, shared=()):
        """What the CLI and the board show: the whole file, and each shared or locked site."""
        found = self.read()
        sites = {}
        for site in sorted({*shared, *found.entries}):
            entry, why = found.entries.get(site), found.error(site)
            shown = entry if isinstance(entry, dict) and not why else {}
            sites[site] = dict(shared=site in shared, **{key: shown.get(key) for key in SHOWN},
                               corrupt=bool(why), error=why)
        return dict(file_sha256=found.file_sha256, file_corrupt=bool(found.file_error), file_error=found.file_error,
                    sites=sites)


def same_file(found, sha256):
    if found.file_sha256 is None or found.file_sha256 != sha256:
        raise LockRefused('stale', f'the site lock file is now {found.file_sha256 or "unreadable"}, not {sha256}')


def now():
    return preauth.current_time().isoformat(timespec='seconds')


def unlock_words():
    return f'{preauth.lat_command()} preauth site-unlock'


def unlock_command(site, revision):
    return f'{unlock_words()} --site {site} --expected-revision {revision}'


def repair_command(site, sha256):
    return f'{unlock_words()} --site {site} --repair-entry --expected-sha256 {sha256}'


def reset_command(sha256):
    return f'{unlock_words()} --reset-corrupt --expected-sha256 {sha256}'


def fitting_command(state, site):
    """The command that fits what is there now, or None when there is nothing to release."""
    if state['file_corrupt']:
        return reset_command(state['file_sha256']) if state['file_sha256'] else None
    entry = state['sites'].get(site)
    if not entry:
        return None
    if entry['corrupt']:
        return repair_command(site, state['file_sha256'])
    return unlock_command(site, entry['revision']) if entry['status'] else None


def shared_sites(targets):
    """{site: its branches} of the sites that two or more branches deploy to."""
    found = {}
    for branch, row in (targets or {}).items():
        if isinstance(row, dict) and isinstance(row.get('site'), str):
            found.setdefault(row['site'], []).append(branch)
    return {site: branches for site, branches in found.items() if len(branches) > 1}


class ProjectLocks:
    """A project's locks as its settings make them, for the CLI and the board."""

    def __init__(self, layers, top, root):
        self.shared = shared_sites(preauth.branch_targets(layers))
        self.problems, self.unknown, stages = layers[0].problems, '', None
        try:
            stages = preauth.site_stages(top, layers)
        except (OSError, RuntimeError, ValueError) as error:
            self.unknown = str(error)
        self.locks = SiteLocks(preauth.shared_lat_dir(root), stages)

    def state(self):
        return self.locks.state(self.shared)

    def unlock(self, site, revision, holder):
        return self.locks.unlock(site, revision, holder)

    def repair(self, site, sha256, holder):
        if self.unknown:  # Whether the entry's holder is a real one is then not known.
            raise LockRefused('settings', f'fix the project settings first: {self.unknown}')
        self.locks.repair(site, sha256, holder)

    def reset(self, sha256, holder):
        if self.problems:  # Which sites are shared is then not known for sure.
            raise LockRefused('settings', 'fix the project settings first: ' + '; '.join(self.problems))
        return self.locks.reset(sha256, self.shared, holder)


def cmd_unlock(args):
    """One JSON object on stdout, whatever happened: `ok`, `did` or `error` and `message`, and the
    `state` there is now. Exit 0 done, 1 refused with nothing changed, 2 the file system failed."""
    layers, _, top, root = preauth.load_layers(args.workspace or Path.cwd())
    if root is None:
        raise preauth.Refused(f'{args.workspace or Path.cwd()} is not a project folder')
    locks = ProjectLocks(layers, top, root)
    way = (bool(args.site), args.expected_revision is not None, args.repair_entry, args.reset_corrupt,
           args.expected_sha256 is not None)
    done = dict(ok=True, site=args.site)
    code = 0
    try:
        if way == (True, True, False, False, False):
            done.update(did='unlocked', released=locks.unlock(args.site, args.expected_revision, 'an unlock'))
        elif way == (True, False, True, False, True):
            locks.repair(args.site, args.expected_sha256, 'a lock repair')
            done.update(did='repaired')
        elif way == (False, False, False, True, True):
            done.update(did='reset', backup=str(locks.reset(args.expected_sha256, 'a lock reset')))
        else:
            raise LockRefused('usage', 'give one of: --site NAME --expected-revision N; --site NAME --repair-entry '
                                       '--expected-sha256 SHA; --reset-corrupt --expected-sha256 SHA')
    except LockRefused as error:
        code, done = 1, dict(ok=False, site=args.site, error=error.code, message=str(error))
    except (OSError, ValueError) as error:
        code, done = 2, dict(ok=False, site=args.site, error='failed', message=str(error))
    done['state'] = locks.state()
    if code:
        done['command'] = fitting_command(done['state'], args.site)
    print(json.dumps(done, ensure_ascii=True, indent=2))
    return code
