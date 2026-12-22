"""Rules shared with the board, whose proposal acceptor loads this file on its own."""
from pathlib import Path
import subprocess


def run_cli(command, *, timeout, failure=None, env=None):
    """Return stdout or raise ValueError using the watcher's error format."""
    try:
        result = subprocess.run(command, text=True, capture_output=True, timeout=timeout, env=env)
    except subprocess.TimeoutExpired as error:
        raise ValueError(f'{" ".join(command[:2])} timed out after {timeout} seconds') from error
    except OSError as error:
        raise ValueError(f'{failure or command[0] + " failed"}: {error}') from error
    if result.returncode:
        detail = result.stderr.strip() or result.stdout.strip() or f'exit {result.returncode}'
        raise ValueError(f'{failure or command[0] + " failed"}: {detail}')
    return result.stdout


def hcom_name(record):
    """The HCOM name a controller had when it activated. `agent`, which names its files, differs from
    it when another session already had files under that name."""
    return record.get('hcom_name') or record.get('agent')


def shared_lat_dir(workspace):
    """One .lat per repository, in the main checkout; linked worktrees share it."""
    workspace = Path(workspace)
    if (workspace / '.git').is_file():
        common = run_cli(['git', '-C', str(workspace), 'rev-parse',
                          '--git-common-dir'], timeout=10).strip()
        return (workspace / common).resolve().parent / '.lat'
    return workspace / '.lat'


def same_controller(stored, full_name):
    """A session record may hold HCOM's base name where HCOM lists `<tag>-<name>`."""
    return stored == full_name or full_name.endswith(f'-{stored}')
