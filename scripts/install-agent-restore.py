"""Install or remove the Herdr restore watcher as a user-level systemd service.

install: removes the old `lat-agent-restore hook` entries from the Claude and
Codex hook settings, links `lat-agent-restore` into --bin-dir (old Herdr
snapshots still call it by name), writes the unit and enables it.
uninstall: disables and removes the unit; the link stays for old snapshots.
Without --apply it only prints the plan.
"""
import argparse
import json
import os
from pathlib import Path
import shlex
import shutil
import subprocess
import tempfile

# Not resolved: run through a release's `current` link, the unit and link must stay on it.
SCRIPT = Path(os.path.abspath(__file__)).with_name('lat-agent-restore')
UNIT = 'lat-agent-restore.service'
MARKER = '# Managed by LoopAgentTeams scripts/install-agent-restore.py'
# Exactly the strings the old installer (same checkout) wrote; nothing else is touched.
OLD_HOOKS = {f'uv run --no-project python {shlex.quote(str(SCRIPT))} hook {client}' for client in ('claude', 'codex')}


def strip_hooks(document):
    """Copy of a Claude settings.json / Codex hooks.json without the old restore hooks; (copy, removed count)."""
    document = json.loads(json.dumps(document))
    hooks = document.get('hooks')
    if hooks is None:
        return document, 0
    if not isinstance(hooks, dict):
        raise ValueError('hooks must be an object')
    removed = 0
    for event in list(hooks):
        groups = hooks[event]
        if not isinstance(groups, list):
            continue
        kept = []
        for group in groups:
            if not isinstance(group, dict) or not isinstance(group.get('hooks'), list):
                kept.append(group)
                continue
            nested = [entry for entry in group['hooks']
                      if not (isinstance(entry, dict) and entry.get('type') == 'command'
                              and entry.get('command') in OLD_HOOKS)]
            removed += len(group['hooks']) - len(nested)
            if nested:
                kept.append(dict(group, hooks=nested))
        if kept:
            hooks[event] = kept
        else:
            del hooks[event]
    return document, removed


def quote(value, command=False):
    """One systemd word: double-quoted, with backslash, quote and % escaped; $ too in ExecStart."""
    if any(ord(c) < 32 for c in value):
        raise ValueError('unit values must not contain control characters')
    value = value.replace('\\', '\\\\').replace('"', '\\"').replace('%', '%%')
    return '"' + (value.replace('$', '$$') if command else value) + '"'


def unit_text(uv, bin_dir, socket=None):
    path = ':'.join(dict.fromkeys([str(bin_dir), str(Path(uv).parent), '/usr/local/bin', '/usr/bin', '/bin']))
    command = ' '.join(quote(part, command=True) for part in [uv, 'run', '--no-project', 'python', str(SCRIPT), 'watch'])
    lines = [MARKER, '[Unit]', 'Description=LAT: keep Herdr resume commands for Claude/Codex panes current',
             '', '[Service]', 'Type=simple', f'ExecStart={command}', f'Environment={quote("PATH=" + path)}']
    if socket:
        lines.append(f'Environment={quote("HERDR_SOCKET_PATH=" + socket)}')
    lines += ['Restart=always', 'RestartSec=5', '', '[Install]', 'WantedBy=default.target', '']
    return '\n'.join(lines)


def write_atomic(path, text, original):
    if path.is_symlink():
        raise ValueError(f'refusing symlink {path}')
    if (path.read_bytes() if path.exists() else None) != original:
        raise ValueError(f'{path} changed since preview; retry after review')
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, temporary = tempfile.mkstemp(prefix='.lat-restore-', dir=path.parent)
    try:
        with os.fdopen(fd, 'w') as stream:
            stream.write(text)
            stream.flush()
            os.fsync(stream.fileno())
        if path.exists():
            os.chmod(temporary, path.stat().st_mode & 0o777)
        # Check again right before the replacement (CODING_STANDARDS: check, then act at once).
        if path.is_symlink() or (path.read_bytes() if path.exists() else None) != original:
            raise ValueError(f'{path} changed during install; retry after review')
        os.replace(temporary, path)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)


def systemctl(*args, run=subprocess.run):
    result = run(['systemctl', '--user', *args], capture_output=True, text=True)
    if result.returncode:
        raise ValueError(f'systemctl --user {" ".join(args)} failed: {result.stderr.strip()}')


def plan_hooks(configs):
    changes = []
    for path in configs:
        if not path.exists():
            continue
        original = path.read_bytes()
        changed, removed = strip_hooks(json.loads(original))
        if removed:
            changes.append((path, original, changed, removed))
    return changes


def install(args, run=subprocess.run):
    configs = [args.claude_config.expanduser().absolute(), args.codex_config.expanduser().absolute()]
    bin_dir = args.bin_dir.expanduser().absolute()
    unit = args.unit_dir.expanduser().absolute() / UNIT
    link = bin_dir / 'lat-agent-restore'
    uv = args.uv or shutil.which('uv')
    if not uv:
        raise ValueError('uv not found on PATH; pass --uv')
    if link.exists() or link.is_symlink():
        if not link.is_symlink() or link.resolve() != SCRIPT.resolve():
            raise ValueError(f'{link} already exists and belongs to another installation')
    original_unit = unit.read_bytes() if unit.exists() else None
    if original_unit is not None and MARKER.encode() not in original_unit:
        raise ValueError(f'{unit} exists and was not written by this installer')
    hooks = plan_hooks(configs)
    text = unit_text(uv, bin_dir, args.socket)
    for path, _, _, removed in hooks:
        print(f'remove {removed} old lat-agent-restore hook(s) from {path}')
    print(f'link {link} -> {SCRIPT}')
    print(f'write {unit}; systemctl --user enable --now {UNIT}')
    if not args.apply:
        print('preview only; no files changed (add --apply)')
        return 0
    bin_dir.mkdir(parents=True, exist_ok=True)
    if not link.is_symlink():
        link.symlink_to(SCRIPT)
    write_atomic(unit, text, original_unit)
    if not args.no_systemctl:
        systemctl('daemon-reload', run=run)
        systemctl('enable', UNIT, run=run)
        systemctl('restart', UNIT, run=run)
    # Old hooks go last, so a failed step above leaves the old restore in place.
    for path, original, changed, _ in hooks:
        write_atomic(path, json.dumps(changed, indent=2, ensure_ascii=False) + '\n', original)
    print('applied')
    return 0


def uninstall(args, run=subprocess.run):
    unit = args.unit_dir.expanduser().absolute() / UNIT
    if unit.exists() and MARKER not in unit.read_text():
        raise ValueError(f'{unit} was not written by this installer')
    print(f'systemctl --user disable --now {UNIT}; remove {unit}')
    print('keep the lat-agent-restore link: old Herdr snapshots may still call it')
    if not args.apply:
        print('preview only; no files changed (add --apply)')
        return 0
    if not args.no_systemctl:
        systemctl('disable', '--now', UNIT, run=run)
    if unit.exists():
        unit.unlink()
    if not args.no_systemctl:
        systemctl('daemon-reload', run=run)
    print('applied')
    return 0


def parser():
    result = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    result.add_argument('action', choices=['install', 'uninstall'])
    result.add_argument('--claude-config', type=Path, default=Path('~/.claude/settings.json'))
    result.add_argument('--codex-config', type=Path, default=Path('~/.codex/hooks.json'))
    result.add_argument('--bin-dir', type=Path, default=Path('~/.local/bin'))
    result.add_argument('--unit-dir', type=Path, default=Path('~/.config/systemd/user'))
    result.add_argument('--socket', help='Herdr socket when it is not ~/.config/herdr/herdr.sock')
    result.add_argument('--uv', help='uv executable (default: the one on PATH)')
    result.add_argument('--no-systemctl', action='store_true', help='write files only; do not call systemctl')
    result.add_argument('--apply', action='store_true', help='make the changes; default only prints the plan')
    return result


def main(argv=None, run=subprocess.run):
    args = parser().parse_args(argv)
    try:
        return (install if args.action == 'install' else uninstall)(args, run=run)
    except (OSError, ValueError, TypeError) as error:
        print(f'install-agent-restore: {error}')
        return 1


if __name__ == '__main__':
    raise SystemExit(main())
