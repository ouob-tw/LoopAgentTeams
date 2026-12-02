"""Preview/apply the adjacent restore hooks, preserving all unrelated hook settings."""
import argparse
import json
import os
from pathlib import Path
import shlex
import tempfile


def events(client):
    # Only Claude provides SessionEnd. Codex's native Herdr process lifecycle
    # clears normally exited panes; do not install an unsupported hook event.
    return ('SessionStart', 'UserPromptSubmit', 'Stop') + (('SessionEnd',) if client == 'claude' else ())
SCRIPT = Path(__file__).with_name('lat-agent-restore').resolve()


def configure(document, client, remove=False):
    document = json.loads(json.dumps(document))
    hooks = document.setdefault('hooks', {})
    if not isinstance(hooks, dict):
        raise ValueError('hooks must be an object')
    command = f'uv run --no-project python {shlex.quote(str(SCRIPT))} hook {client}'
    for event in events(client):
        groups = hooks.setdefault(event, [])
        if not isinstance(groups, list):
            raise ValueError(f'{event} hooks must be an array')
        kept = []
        found = False
        for group in groups:
            if not isinstance(group, dict) or not isinstance(group.get('hooks'), list):
                raise ValueError(f'unrecognized {event} hook group')
            nested = []
            for entry in group['hooks']:
                existing = entry.get('command', '')
                if 'lat-agent-restore' in existing:
                    if existing != command or entry.get('type') != 'command':
                        raise ValueError('restore hook was edited or points at another checkout; review it manually')
                    found = True
                    if remove:
                        continue
                nested.append(entry)
            if nested:
                kept.append(dict(group, hooks=nested))
        if not found and not remove:
            kept.append({'hooks': [{'type': 'command', 'command': command, 'timeout': 10}]})
        hooks[event] = kept
    return document


def apply_file(path, original, changed):
    path.parent.mkdir(parents=True, exist_ok=True)
    if path.is_symlink():
        raise ValueError('refusing symlink client configuration')
    current = path.read_bytes() if path.exists() else None
    if current != original:
        raise ValueError('client configuration changed since preview; retry after review')
    fd, temporary = tempfile.mkstemp(prefix='.restore-hooks-', dir=path.parent)
    try:
        with os.fdopen(fd, 'w') as stream:
            json.dump(changed, stream, indent=2, ensure_ascii=False)
            stream.write('\n')
            stream.flush()
            os.fsync(stream.fileno())
        # Check once more immediately before the atomic replacement.
        if (path.read_bytes() if path.exists() else None) != original:
            raise ValueError('client configuration changed during install')
        os.replace(temporary, path)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('action', choices=['install', 'uninstall'])
    parser.add_argument('--client', required=True, choices=['claude', 'codex'])
    parser.add_argument('--config', required=True, type=Path)
    parser.add_argument('--bin-dir', required=True, type=Path)
    parser.add_argument('--apply', action='store_true', help='write changes; default only prints the plan')
    args = parser.parse_args()
    path = args.config.expanduser().absolute()
    binary = args.bin_dir.expanduser().absolute() / 'lat-agent-restore'
    try:
        original = path.read_bytes() if path.exists() else None
        document = json.loads(original) if original is not None else {}
        changed = configure(document, args.client, remove=args.action == 'uninstall')
        if binary.exists() or binary.is_symlink():
            if not binary.is_symlink() or binary.resolve() != SCRIPT:
                raise ValueError('restore executable already exists and belongs to another installation')
        print(f'{args.action}: {path}; adjacent {args.client} hooks: {", ".join(events(args.client))}')
        print(f'executable: {binary} -> {SCRIPT}')
        print('apply' if args.apply else 'preview only; no files changed')
        if args.apply:
            if args.action == 'install':
                binary.parent.mkdir(parents=True, exist_ok=True)
                if not binary.is_symlink():
                    binary.symlink_to(SCRIPT)
            if changed != document:
                apply_file(path, original, changed)
            # Keep the shared executable on uninstall: the other client may still use it.
        return 0
    except (OSError, ValueError, TypeError) as error:
        parser.exit(1, f'install-agent-restore: {error}\n')


if __name__ == '__main__':
    raise SystemExit(main())
