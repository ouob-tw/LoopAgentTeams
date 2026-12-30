#!/usr/bin/env python3
"""PreToolUse entry point. Leave project discovery and gate imports to the slow path."""

import json
import sys

# A conservative shell grammar: literal words, horizontal whitespace, and quotes.
# In particular, leave expansions, escapes, operators, and comments to the matcher.
WORD = r"""(?![=])(?:[\w@%+,.:/=-]|'[^'\x00]*'|"[^"\\$`!\x00]*")+"""
SIMPLE_COMMAND = rf'[ \t]*{WORD}(?:[ \t]+{WORD})*[ \t]*'

GIT_FLAGS = {
    'status': '-s --short --porcelain --branch -b --long -z --show-stash',
    'diff': '--stat --name-only --name-status --shortstat --numstat --check --quiet '
            '--exit-code --cached --staged --no-index --no-ext-diff --no-textconv -z',
    'log': '-1 -n --oneline --graph --all --stat --no-merges --decorate --no-decorate '
           '--name-only --name-status --no-ext-diff --no-textconv',
    'branch': '-a --all -r --remotes --list -v -vv --verbose --show-current '
              '--no-color --no-column',
    'rev-parse': '--show-toplevel --show-prefix --show-cdup --show-object-format '
                 '--is-inside-work-tree --is-bare-repository --git-dir --git-common-dir '
                 '--verify --short --quiet -q --abbrev-ref --symbolic-full-name --sq',
    'show': '--oneline --stat --name-only --name-status --no-patch -s '
            '--no-ext-diff --no-textconv',
    'ls-files': '-z --cached --others --modified --deleted --unmerged --stage '
                '--exclude-standard',
    'ls-tree': '-r -t -d -z --name-only --name-status --full-tree --full-name',
    'rev-list': '--all --count --left-right --reverse --first-parent --no-merges',
}
GIT_VALUES = {
    'log': '-n --max-count --format --pretty --since --until',
    'show': '--format --pretty',
    'rev-list': '-n --max-count --since --until',
}
GIT_ATTACHED = {'status': {'--porcelain'}, 'rev-parse': {'--short', '--abbrev-ref'}}

CORE_FLAGS = {
    'ls': '-l -a -A -h -d -1 -F -R -la -al -lah -alh -lh --all --almost-all '
          '--human-readable --directory --recursive',
    'cat': '-n -b -s -A -v -E -T --number --number-nonblank',
    'head': '-n -c -q -v --lines --bytes --quiet --verbose',
    'tail': '-n -c -q -v -f --lines --bytes --quiet --verbose --follow',
    'pwd': '-L -P --logical --physical',
    'wc': '-l -w -c -m -L --lines --words --bytes --chars --max-line-length',
    'stat': '-L -f -t -c --dereference --file-system --terse --format --printf',
    'basename': '-a -s -z --multiple --suffix --zero',
    'dirname': '-z --zero',
    'realpath': '-e -m -s -q -z --canonicalize-existing --canonicalize-missing '
                '--no-symlinks --quiet --zero --relative-to --relative-base',
    'readlink': '-f -e -m -n -q -s -v -z --canonicalize --canonicalize-existing '
                '--canonicalize-missing --no-newline --quiet --silent --verbose --zero',
    'date': '-u -R -d -r --utc --universal --rfc-email --date --reference',
    'uname': '-a -s -n -r -v -m -p -i -o --all --kernel-name --machine',
    'whoami': '',
    'id': '-a -u -g -G -n -r -Z --user --group --groups --name --real --context',
    'mkdir': '-p -v -m --parents --verbose --mode',
    'cp': '-a -p -r -R -v -n -T --archive --recursive --verbose --no-clobber '
          '--no-target-directory',
    'mv': '-v -n -T --verbose --no-clobber --no-target-directory',
    'touch': '-a -m -c -h -d -r -t --no-create --no-dereference --date --reference',
    'rg': '-n -i -S -F -w -x -v -l -c -H -N -u -uu -uuu -q --line-number '
          '--hidden --files --no-ignore --no-heading --heading --fixed-strings '
          '--ignore-case --smart-case --files-with-matches --count --quiet',
    'grep': '-n -i -E -F -G -P -H -h -w -x -v -r -R -l -L -c -q -s -o -rn -in '
            '--line-number --extended-regexp --fixed-strings --ignore-case --recursive '
            '--files-with-matches --count --quiet --only-matching',
}
CORE_VALUES = {
    'head': '-n -c --lines --bytes',
    'tail': '-n -c --lines --bytes',
    'stat': '-c --format --printf',
    'basename': '-s --suffix',
    'realpath': '--relative-to --relative-base',
    'date': '-d -r --date --reference',
    'mkdir': '-m --mode',
    'touch': '-d -r -t --date --reference',
    'rg': '-e -f -g -t -T -A -B -C -m --regexp --file --glob --type --type-not '
          '--after-context --before-context --context --max-count --color',
    'grep': '-e -f -A -B -C -m --regexp --file --after-context --before-context '
            '--context --max-count --include --exclude --exclude-dir',
}
NO_OPERANDS = {'pwd', 'uname', 'whoami'}
FIND_VALUES = {'-name', '-iname', '-path', '-ipath', '-regex', '-iregex', '-type',
               '-maxdepth', '-mindepth', '-size', '-mtime', '-mmin', '-user', '-group'}
FIND_TESTS = {'-print', '-print0', '-empty', '-readable', '-writable', '-executable',
              '-true', '-false', '-and', '-or', '-not', '-a', '-o', '!', '(', ')'}

GH_FLAGS = {
    ('issue', 'view'): '--comments -c',
    ('issue', 'list'): '--app --search -S --mention',
    ('pr', 'view'): '--comments -c',
    ('pr', 'list'): '--app --search -S --base -B --head -H --draft',
    ('pr', 'diff'): '--name-only --patch --color',
    ('pr', 'checks'): '--required --fail-fast --watch --interval',
}
GH_VALUES = '--repo -R --json --jq -q --template -t'
GH_LIST_VALUES = '--assignee -a --author -A --label -l --limit -L --state -s --app --search -S'
HCOM_FLAGS = {
    'list': '-v --verbose --json',
    'events': '--all --full --follow --collision',
    'send': '--no-wake --json --quiet -b',
    'who': '--json',
    'term': '--json --clean',
    'status': '--json',
}
HCOM_VALUES = {
    'events': '--last --agent --type --status --context --action --cmd --file --from '
              '--participant --mention --intent --thread --after --before --sql',
    'send': '--intent --reply-to --thread --file --base64 --from',
}


def operands(args, flags='', values='', attached=()):
    """Return the operands for recognized options, or None for an unknown form."""
    flags = set(flags.split()) | {'--help', '--version'}
    values = set(values.split())
    result = []
    args = iter(args)
    for arg in args:
        if arg == '--':
            return result + list(args)
        if arg in values:
            value = next(args, None)
            if value is None or value.startswith('-'):
                return None
        elif arg.startswith('--') and '=' in arg:
            option, _, _ = arg.partition('=')
            if option not in values and option not in attached:
                return None
        elif arg.startswith('-') and arg != '-':
            if arg not in flags:
                return None
        else:
            result.append(arg)
    return result


def safe_git(args):
    sub, *rest = args or ['']
    if sub == 'remote':
        return rest in (['-v'], ['--verbose'])
    if sub not in GIT_FLAGS:
        return False
    paths = operands(rest, GIT_FLAGS[sub], GIT_VALUES.get(sub, ''), GIT_ATTACHED.get(sub, ()))
    if paths is None:
        return False
    if sub == 'branch':
        # An operand alone creates a branch. Only flags before -- can select list mode.
        options = rest[:rest.index('--')] if '--' in rest else rest
        return not paths or '--list' in options
    return True


def safe_find(args):
    tests_started = False
    args = iter(args)
    for arg in args:
        if arg in FIND_VALUES:
            value = next(args, '')
            if not value or value.startswith('-') or value in FIND_TESTS:
                return False
        elif arg not in FIND_TESTS:
            if tests_started or not arg or arg.startswith('-') or arg.startswith(('(', ')', '!')):
                return False
            continue
        tests_started = True
    return True


def safe_gh(args):
    sub = tuple(args[:2])
    if sub not in GH_FLAGS:
        return False
    values = GH_VALUES
    if sub[1] == 'list':
        values += ' ' + GH_LIST_VALUES + (' --mention -m' if sub[0] == 'issue' else ' --base -B --head -H')
    elif sub == ('pr', 'checks'):
        values += ' --interval -i'
    elif sub == ('pr', 'diff'):
        values += ' --color'
    fields = operands(args[2:], GH_FLAGS[sub], values)
    return fields is not None and len(fields) <= (0 if sub[1] == 'list' else 1)


def safe_hcom(args):
    sub, *rest = args or ['']
    if sub not in HCOM_FLAGS:
        return False
    if sub == 'send' and '--' in rest:
        rest = rest[:rest.index('--')]
    fields = operands(rest, HCOM_FLAGS[sub], '--name ' + HCOM_VALUES.get(sub, ''))
    if fields is None:
        return False
    if sub == 'send':
        return all(field.startswith('@') and len(field) > 1 for field in fields)
    if sub == 'term' and fields and fields[0] in {'inject', 'debug'}:
        return False
    return len(fields) <= (1 if sub in {'list', 'term', 'who'} else 0)


def safe_command(text):
    if text == 'git status':
        return True
    import re
    import shlex

    if not re.fullmatch(SIMPLE_COMMAND, text):
        return False
    head, *args = shlex.split(text)
    match head:
        case 'git':
            return safe_git(args)
        case 'find':
            return safe_find(args)
        case 'gh':
            return safe_gh(args)
        case 'hcom':
            return safe_hcom(args)
        case 'echo':
            return True
        case 'printf':
            # Shell printf can also assign to a variable with -v.
            return not args or args[0] == '--' or not args[0].startswith('-')
    if head not in CORE_FLAGS:
        return False
    fields = operands(args, CORE_FLAGS[head], CORE_VALUES.get(head, ''))
    if head == 'date':
        return fields is not None and (not fields or len(fields) == 1 and fields[0].startswith('+'))
    return fields is not None and (head not in NO_OPERANDS or not fields)


def main(check=None):
    try:
        payload = json.load(sys.stdin)
        command = payload.get('tool_input', {}).get('command')
    except (ValueError, AttributeError, RecursionError):
        return 0
    if isinstance(command, str):
        if not command.strip() or safe_command(command):
            return 0
    elif not isinstance(command, list) or not command:
        return 0

    if check is None:
        from gate.hook import check_hook
        check = check_hook
    return check(command, payload.get('cwd'))


if __name__ == '__main__':
    sys.exit(main())
