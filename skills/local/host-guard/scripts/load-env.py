#!/usr/bin/env python3
"""Load variables from a .env (or key) file without printing any value.

    load-env.py [--file PATH] NAME... -- COMMAND [ARG...]   run COMMAND with NAMEs set
    load-env.py [--file PATH] --all -- COMMAND [ARG...]     every variable of the file
    load-env.py --file PATH --raw NAME -- COMMAND [ARG...]  the whole file as NAME (key files)
    load-env.py [--file PATH] --names                       list the variable names only
    . load-env.sh [--file PATH] NAME...                     export into the calling bash

Only "loaded N variables" and the names that are missing are printed (to stderr); with a
missing name nothing runs and the exit code is 1. COMMAND's exit code is passed through.
--emit is load-env.sh's internal channel and refuses to write to a terminal.

The parser reads NAME=value lines: blank lines and # comments are skipped, `export ` before
the name is allowed, single quotes keep the text as is, double quotes take \\n \\t \\" \\\\ and
may span lines, and an unquoted value ends at ` #`. ${VAR} is not expanded. Lines that
are not NAME=value are skipped silently, so the output stays within the count and names.
"""
import argparse
import os
import re
import sys

NAME = re.compile(r'[A-Za-z_][A-Za-z0-9_]*')
ESCAPES = {'n': '\n', 't': '\t', 'r': '\r', '"': '"', '\\': '\\', '$': '$'}
END = '--end--'


def say(text):
    print(f'load-env: {text}', file=sys.stderr)


def closing_quote(text, quote):
    """Index of the quote that closes text, or -1. A backslash escapes in double quotes."""
    i = 0
    while i < len(text):
        if quote == '"' and text[i] == '\\':
            i += 2
            continue
        if text[i] == quote:
            return i
        i += 1
    return -1


def unescape(text):
    return re.sub(r'\\(.)', lambda m: ESCAPES.get(m.group(1), '\\' + m.group(1)), text)


def parse(text):
    """({name: value}, [line numbers that are not NAME=value])."""
    values, skipped, lines, i = {}, [], text.splitlines(), 0
    while i < len(lines):
        number, line = i + 1, lines[i].lstrip()  # a quoted value keeps its trailing spaces
        i += 1
        if not line.strip() or line.startswith('#'):
            continue
        if line.startswith('export ') or line.startswith('export\t'):
            line = line[7:].lstrip()
        name, sep, raw = line.partition('=')
        name = name.strip()
        if not sep or not NAME.fullmatch(name):
            skipped.append(number)
            continue
        raw = raw.lstrip()
        if raw[:1] in ('"', "'"):
            quote, body = raw[0], raw[1:]
            end = closing_quote(body, quote)
            while end < 0 and i < len(lines):
                body += '\n' + lines[i]
                i += 1
                end = closing_quote(body, quote)
            if end < 0:
                skipped.append(number)
                continue
            value = body[:end]
            values[name] = unescape(value) if quote == '"' else value
        else:
            values[name] = re.split(r'\s+#', raw, maxsplit=1)[0].strip()
    return values, skipped


def main(argv=None):
    argv = list(sys.argv[1:] if argv is None else argv)
    command = []
    if '--' in argv:
        cut = argv.index('--')
        argv, command = argv[:cut], argv[cut + 1:]
    parser = argparse.ArgumentParser(
        prog='load-env.py', description=__doc__.split('\n')[0],
        usage='%(prog)s [--file PATH] (NAME... | --all | --raw NAME | --names) [-- COMMAND ...]')
    parser.add_argument('--file', default='.env', help='default: .env in the current folder')
    parser.add_argument('--names', action='store_true', help='list variable names, no values')
    parser.add_argument('--all', action='store_true', help='load every variable of the file')
    parser.add_argument('--raw', metavar='NAME',
                        help='load the whole file (one trailing newline dropped) as NAME')
    parser.add_argument('--emit', action='store_true', help=argparse.SUPPRESS)
    parser.add_argument('wanted', nargs='*', metavar='NAME')
    args = parser.parse_args(argv)

    try:
        with open(args.file, encoding='utf-8', errors='replace') as handle:
            text = handle.read()
    except OSError as exc:
        say(f'cannot read {args.file}: {exc.strerror}')
        return 1
    if args.raw:
        if not NAME.fullmatch(args.raw) or args.wanted or args.all or args.names:
            parser.error('--raw takes one variable NAME and no other names')
        values, skipped = {args.raw: text[:-1] if text.endswith('\n') else text}, []
        wanted = [args.raw]
    else:
        values, skipped = parse(text)
        if args.names:
            if command or args.wanted or args.all or args.emit:
                parser.error('--names takes no NAME, --all or command')
            for name in values:
                print(name)
            return 0
        if args.all == bool(args.wanted):
            parser.error('give the variable NAMEs to load, or --all')
        bad = [w for w in args.wanted if not NAME.fullmatch(w)]
        if bad:
            parser.error(f'not a variable name: {", ".join(bad)}')
        wanted = list(values) if args.all else args.wanted

    missing = [name for name in wanted if name not in values]
    if missing:
        say(f'missing in {args.file}: {", ".join(missing)}; nothing loaded')
        return 1
    loaded = {name: values[name] for name in wanted}
    noun = 'variable' if len(loaded) == 1 else 'variables'
    if args.emit:
        if command:
            parser.error('--emit takes no command')
        if sys.stdout.isatty():
            say('--emit writes values; it only feeds load-env.sh')
            return 1
        out = sys.stdout.buffer
        for name, value in loaded.items():
            out.write(name.encode() + b'\0' + value.encode() + b'\0')
        out.write(END.encode() + b'\0')
        out.flush()
        say(f'loaded {len(loaded)} {noun} from {args.file}')
        return 0
    if not command:
        parser.error('give the command to run after --, or use load-env.sh to export into bash')
    say(f'loaded {len(loaded)} {noun} from {args.file}')
    sys.stdout.flush()
    sys.stderr.flush()
    try:
        os.execvpe(command[0], command, {**os.environ, **loaded})
    except OSError as exc:
        say(f'cannot run {command[0]}: {exc.strerror}')
        return 127


if __name__ == '__main__':
    sys.exit(main())
