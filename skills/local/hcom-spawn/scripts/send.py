#!/usr/bin/env python3
"""`hcom send` that survives a locked database: one send per recipient, a locked database is
tried again, and a failure says who did not get the message and how to resend to them only.

    send.py @name [@name ...] [hcom send options] -- text
    send.py @name --file report.md
    cat report.md | send.py @name --intent inform
"""
import shlex
import subprocess
import sys
import time

WAITS = (1, 3, 6)    # seconds before each retry, as launch.py waits


def deliver(target, rest, piped=None):
    """None when hcom took the message, else the last line of its error."""
    for wait in (*WAITS, None):
        result = subprocess.run(['hcom', 'send', target, *rest], capture_output=True, text=True, input=piped)
        if not result.returncode:
            sys.stdout.write(result.stdout)
            return None
        error = (result.stderr or result.stdout).strip().splitlines()[-1:] or [f'hcom exited {result.returncode}']
        if wait is None or 'database is locked' not in error[0].lower():
            return error[0]
        time.sleep(wait)


def main(args):
    end = args.index('--') if '--' in args else len(args)
    targets = [word for word in args[:end] if word.startswith('@')]
    rest = [word for word in args[:end] if not word.startswith('@')] + args[end:]
    given = args[end:] or {'--file', '--base64'} & set(rest)
    piped = None if given or sys.stdin.isatty() else sys.stdin.read()  # read once, sent on every try
    if not targets or not (given or piped):
        sys.exit('Name who it is for and give the text: send.py @name [@name ...] --intent inform -- text')
    failed = {target: error for target in targets if (error := deliver(target, rest, piped))}
    if failed:
        sent = ', '.join(target for target in targets if target not in failed) or 'nobody'
        sys.exit('NOT delivered to ' + '; '.join(f'{target} ({error})' for target, error in failed.items())
                 + f'. Delivered to {sent}. Send again to the missing only'
                 + (', with the same text piped in: ' if piped else ': ')
                 + shlex.join(['uv', 'run', '--no-project', 'python', __file__, *failed, *rest]))


if __name__ == '__main__':
    main(sys.argv[1:])
