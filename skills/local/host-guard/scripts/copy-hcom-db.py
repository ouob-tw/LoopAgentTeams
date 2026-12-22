#!/usr/bin/env python3
"""Publish a test copy of hcom.db with its live process and terminal routing removed."""

import argparse
from contextlib import closing
import os
from pathlib import Path
import sqlite3
import tempfile
import time


def copy_database(source, destination):
    if destination.parent.resolve().is_relative_to(source.parent):
        raise ValueError('Choose a destination outside the source hcom directory.')
    if os.path.lexists(destination):
        raise FileExistsError('Choose a new destination file.')

    deadline = time.monotonic() + 60

    def check_deadline(_status, _remaining, _total):
        if time.monotonic() > deadline:
            raise TimeoutError('The read-only snapshot did not complete within 60 seconds.')

    # The empty SQLite filename creates a private temporary database that SQLite deletes.
    # The only named output is produced after scrubbing, then linked into place atomically.
    with closing(sqlite3.connect('')) as snapshot:
        with closing(sqlite3.connect(source.as_uri() + '?mode=ro', uri=True)) as live:
            # Pin a read snapshot so writes from other agents cannot restart the backup.
            live.execute('BEGIN')
            live.execute('SELECT 1 FROM sqlite_schema LIMIT 1').fetchone()
            live.backup(snapshot, pages=256, progress=check_deadline)
        with snapshot:
            snapshot.execute("""
                UPDATE instances SET pid = NULL, launch_context = '',
                    terminal_preset_requested = '', terminal_preset_effective = '',
                    origin_device_id = '', tcp_mode = 0
            """)
            snapshot.execute('DELETE FROM process_bindings')
            snapshot.execute('DELETE FROM notify_endpoints')
            snapshot.execute("DELETE FROM kv WHERE key = 'relay_daemon_port'")
        with tempfile.TemporaryDirectory(prefix='.hcom-copy-', dir=destination.parent) as tmp:
            cleaned = Path(tmp) / 'hcom.db'
            cleaned.touch(mode=0o600)
            snapshot.execute('VACUUM INTO ?', (str(cleaned),))
            os.link(cleaned, destination)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('destination', type=Path, help='new file in an existing test directory')
    args = parser.parse_args()
    root = Path(os.environ.get('HCOM_DIR') or Path.home() / '.hcom').expanduser()
    source = (root / 'hcom.db').resolve()
    try:
        copy_database(source, args.destination)
    except (OSError, ValueError, sqlite3.Error) as error:
        parser.exit(1, f'copy-hcom-db: {error}\n')
    print('Created scrubbed hcom database copy.')


if __name__ == '__main__':
    main()
