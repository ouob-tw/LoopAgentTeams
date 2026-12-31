"""Move one project's .lat/preauth.toml to [sites] and [branch_targets] without losing anyone's write.

    lat-preauth-apply.py --workspace <project> --candidate <new preauth.toml> --expected-sha256 <hash>

The file is outside Git and shared by every controller of the project, so this holds the lock `preauth grant` and
the board take, from the check of the hash until the new settings are read back. The backup is put back only over
this program's own bytes: a file someone changed meanwhile stays as they left it. Only what [branch_targets]
replaces may differ from the present file, and an integration_branch that .suite-gate.json names alike may be left
out; anything else is changed on the board or with `preauth grant`.
Prints one JSON object; exit status 0 only for `applied`.
"""
import argparse
from datetime import datetime, timezone
from hashlib import sha256
import json
import os
from pathlib import Path
import sys
import tomllib

sys.path[:0] = [str(Path(__file__).resolve().parent), str(Path(__file__).resolve().parents[1] / 'herdr-panel')]
import lat_preauth as preauth
from settings import board_settings


def digest(raw):
    return sha256(raw).hexdigest()


def settings_of(raw, where):
    """The parsed settings, or a refusal naming what is wrong with them."""
    try:
        data = tomllib.loads(raw.decode('utf-8'))
    except (UnicodeDecodeError, tomllib.TOMLDecodeError) as error:
        raise preauth.Refused(f'{where} is not readable TOML ({error})') from None
    if problems := preauth.validate(data, str(where)):
        raise preauth.Refused('; '.join(problems))
    return data


def kept(data):
    """What the move may not change."""
    rest = {key: value for key, value in data.items() if key not in ('sites', 'branch_targets', 'actions')}
    actions = {name: value for name, value in data.get('actions', {}).items() if name not in preauth.SUPERSEDED}
    return {**rest, **({'actions': actions} if actions else {})}


def inherits(top, was, wanted):
    """Whether `wanted` only leaves out an integration branch that the test gate's settings name alike."""
    named, problem = preauth.gate_branches(top)
    return ('integration_branch' not in wanted and not problem and bool(named)
            and {branch for branch, _ in named} == {was.get('integration_branch')})


def back_up(target, raw):
    """A new file beside the settings with exactly these bytes."""
    path = target.with_name(f'{target.name}.bak.{datetime.now(timezone.utc):%Y%m%dT%H%M%S%fZ}')
    with open(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), 'wb') as stream:
        stream.write(raw)
        stream.flush()
        os.fsync(stream.fileno())
    if path.read_bytes() != raw:
        raise OSError(f'the backup {path} does not hold the original')
    return path


def replace(target, raw, *, over):
    """Put `raw` in place, unless the file no longer holds `over`."""
    preauth.write_text_atomic(target, raw.decode('utf-8'), expected=over)


def readback_problems(workspace, target, written, wanted):
    """Why the board, reading the project now, does not show these settings as its own project layer."""
    try:
        found = board_settings(workspace)
    except Exception as error:  # Whatever stops the read, the new file must not stay in place unread.
        return [f'the settings cannot be read back ({type(error).__name__}: {error})']
    layer = found['layers'].get('project')
    if layer is None or not layer['exists'] or Path(layer['path']) != target:
        return [f'the project layer read back is not {target}']
    if found['problems']:
        return found['problems']
    if layer['sha256'] != digest(written):
        return ['the project layer read back is not what was written']
    shown = {name: {key: value for key, value in row.items() if key in ('site', 'require_full_suite')
                    or key in preauth.SWITCHES.values()} for name, row in layer.get('branch_targets', {}).items()}
    asked = {name: {key: row.get(key) for key in ('site', 'require_full_suite', *preauth.SWITCHES.values())}
             for name, row in wanted['branch_targets'].items()}
    sites = {name: dict(url=site['url'], production=site.get('production', False))
             for name, site in wanted.get('sites', {}).items()}
    return [] if (shown, layer.get('sites')) == (asked, sites) else [
        'the board shows other sites or branch switches than were written']


def apply(workspace, candidate, expected_sha256):
    target = preauth.shared_lat_dir(preauth.project_folder(workspace)) / 'preauth.toml'
    new = Path(candidate).read_bytes()
    wanted = settings_of(new, candidate)
    if 'branch_targets' not in wanted:
        raise preauth.Refused(f'{candidate} has no [branch_targets]')
    if left := sorted(set(wanted.get('actions', {})) & set(preauth.SUPERSEDED)):
        raise preauth.Refused(f'{candidate} still has {", ".join(left)}, which [branch_targets] replaces')
    with preauth.settings_lock(target):
        original = target.read_bytes()
        if digest(original) != expected_sha256:
            raise preauth.Refused(f'{target} is no longer the file you read (now {digest(original)}); read it again')
        was = kept(settings_of(original, target))
        if inherits(target.parent.parent, was, wanted):
            del was['integration_branch']
        if was != kept(wanted):
            raise preauth.Refused(f'{candidate} changes settings other than sites and branches')
        backup = back_up(target, original)
        result = dict(file=str(target), backup=str(backup), original_sha256=digest(original), written_sha256=digest(new))
        try:
            replace(target, new, over=original)
            problems = readback_problems(workspace, target, new, wanted)
        except (ValueError, OSError) as error:
            if not target.exists() or target.read_bytes() != new:
                raise preauth.Refused(f'{error} (backup kept: {backup})') from None
            problems = [f'the write did not finish ({error})']  # Replaced, but not known to be on the disk.
        if not problems:
            return dict(status='applied', **result)
        try:
            replace(target, original, over=new)
        except (ValueError, OSError) as error:
            return dict(status='conflict', problems=problems, reason=f'not restored: {error}', **result)
        return dict(status='restored', problems=problems, **result)


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--workspace', required=True, type=Path, help='the project folder')
    parser.add_argument('--candidate', required=True, type=Path, help='the complete new file')
    parser.add_argument('--expected-sha256', required=True, help='of the present file, as you read it')
    args = parser.parse_args()
    try:
        result = apply(args.workspace, args.candidate, args.expected_sha256)
    except (ValueError, OSError) as error:
        result = dict(status='refused', reason=str(error))
    print(json.dumps(result, ensure_ascii=False))
    return 0 if result['status'] == 'applied' else 1


if __name__ == '__main__':
    sys.exit(main())
