"""The client hook that sends full-suite commands through the gate, and its installer."""

import copy
import difflib
import json
import os
import re
import shlex
import sys
from pathlib import Path

from .common import (
    SCRIPT, affected_command, gate_command, post_merge_command, pre_merge_command, warn, write_file)
from .config import MAP_DIR, REGISTRY_NAME, is_mapped, load_registry, parse_registry, read_full_suites
from .shell import (
    SHELLS, UnreadableShellInput, _gate_variables, _reads_stdin_script, _shell_body_index,
    _simple_commands, _stdin_heredoc, is_full_suite, split_commands)

# Seen when the command text could not be read: block anything that looks like a runner.
LOOKS_LIKE_TESTS = re.compile(r'\b(pytest|py\.test|unittest|jest|vitest|playwright\s+test|go\s+test|cargo\s+test'
    r'|bun\s+test|(npm|pnpm|yarn|bun)\s+(run\s+)?(test|t))\b')
REASON_FLAGS = ('--reason', '<why the full suite is needed>')


def _is_gate_run(words):
    return any(os.path.basename(word) == SCRIPT.name and words[i + 1:i + 2] == ['run']
               for i, word in enumerate(words))


def shell_text(command):
    if isinstance(command, list):
        words = [str(word) for word in command]
        if len(words) == 3 and os.path.basename(words[0]) in SHELLS \
                and words[1].startswith('-') and 'c' in words[1]:
            return words[2]
        return shlex.join(words)
    return command if isinstance(command, str) else ''


def _wrap_suites(text, cwd, registry, wrap):
    """text with each full-suite simple command replaced in
    place by wrap(command text).

    The rest of the text (cd, export, pipes, a later echo) stays as written, so the gate
    records the suite's own exit code. In `bash -c '<body>'` only the body argument is
    rewritten, so the shell's assignments, options and isolation stay; in `bash <<EOF`
    only the heredoc body is.
    """
    edits = []
    found = _simple_commands(text)
    for (words, spans, heredocs, _, _), resolved in zip(found, _gate_variables(found)):
        if _is_gate_run(resolved):
            continue
        index = _shell_body_index(words)
        if index is not None:
            body = _wrap_suites(words[index], cwd, registry, wrap)
            if body != words[index]:
                edits.append((*spans[index], shlex.quote(body)))
        elif _reads_stdin_script(words):
            for body, _, _, start, end in _stdin_heredoc(heredocs):
                wrapped = _wrap_suites(body, cwd, registry, wrap)
                if wrapped != body:
                    edits.append((start, end, wrapped))
        elif is_full_suite(shlex.join(words), cwd, registry):
            start, end = spans[0][0], spans[-1][1]
            edits.append((start, end, wrap(text[start:end])))
    parts, last = [], 0
    for start, end, replacement in sorted(edits):
        parts += [text[last:start], replacement]
        last = end
    return ''.join(parts) + text[last:]


def gate_rewrite(text, cwd, wrap=gate_command, registry=None):
    """The command to run instead of text, or None when text runs no full suite outside
    `suite-gate.py run`. wrap turns a suite's text into what replaces it."""
    try:
        commands = [words for words in split_commands(text) if not _is_gate_run(words)]
        if not commands:
            return None
        if registry is None:
            registry = load_registry(cwd) or {}
        if not is_full_suite(' ; '.join(shlex.join(words) for words in commands), cwd, registry):
            return None
        rewritten = _wrap_suites(text, cwd, registry, wrap)
        # Only the commands together match a registry pattern: send all of them.
        return rewritten if rewritten != text else wrap(text)
    except UnreadableShellInput:
        return wrap(text)
    except Exception:  # unreadable text or a hook bug: block what looks like a runner
        if SCRIPT.name not in text and LOOKS_LIKE_TESTS.search(text):
            return wrap(text)
        return None


def _variable_gate_hint(text):
    try:
        commands = split_commands(text)
    except UnreadableShellInput:
        return ''
    if any(word.startswith('$') and words[i + 1:i + 2] == ['run']
           for words in commands for i, word in enumerate(words)):
        return ('\nA gate call through a variable counts only when the same command first sets '
                'the variable to the suite-gate.py path (G=/path/suite-gate.py; ... "$G" run); '
                'otherwise call suite-gate.py by its full path.')
    return ''


def timing_note(final, registry):
    return ('When to test: while editing, run the test files you choose (naming them is not '
            'blocked). Once, on the final version before merging to the integration branch, '
            f'run {final} through the gate:\n'
            f'  {pre_merge_command(registry)}\n'
            'It is recorded, and a pass on the same content is reused after the merge.')


def registered_suites(cwd, registry=None):
    try:
        if registry is None:
            registry = load_registry(cwd) or {}
        return bool(read_full_suites(registry))
    except ValueError:
        return False


def _hook_registry(cwd):
    """Locate a worktree (including a .git file) without running Git."""
    for root in (cwd, *cwd.parents):
        if (root / '.git').exists():
            path = root / REGISTRY_NAME
            try:
                data = parse_registry(path.read_text(encoding='utf-8'))
            except FileNotFoundError:
                data = None
            except (OSError, ValueError, RecursionError) as exc:
                warn(f'ignoring unreadable registry {path}: {exc}')
                data = None
            if isinstance(data, dict) and data.get('config_error'):
                warn(data['config_error'])
            return root, data if isinstance(data, dict) else {}
    return None, {}


def _has_map_files(root):
    if root is not None:
        try:
            with os.scandir(root / MAP_DIR) as entries:
                return any(entry.name.endswith('.json') and entry.is_file() for entry in entries)
        except OSError:
            pass
    return False


def cmd_hook():
    """Compatibility entry for suite-gate.py hook and existing forwarders."""
    import runpy

    entry = runpy.run_path(str(HOOK_SCRIPT))
    return entry['main'](check_hook)


def check_hook(command, cwd):
    text = shell_text(command)
    if not text.strip():
        return 0
    cwd = Path(cwd) if isinstance(cwd, str) and cwd and '\x00' not in cwd else Path.cwd()
    cwd = (cwd if cwd.is_dir() else Path.cwd()).resolve()
    root, registry = _hook_registry(cwd)
    rewrite = gate_rewrite(text, cwd, registry=registry)
    if not rewrite:
        return 0
    if is_mapped(registry) or _has_map_files(root):
        affected = gate_rewrite(text, cwd, lambda _suite: affected_command(), registry)
        full = gate_rewrite(text, cwd, lambda suite: gate_command(suite, REASON_FLAGS), registry)
        print('Blocked: this project has an affected-test map, so a branch runs only the '
              'tests its change affects, not the full suite. Run this instead:\n'
              f'  {affected}\n'
              'It runs the tests the map selects for the changed files, or the registered '
              'full suites through the gate when a change is not covered by the map.\n'
              'When a full suite is really needed, run it through the gate with a purpose:\n'
              f'  {full}\n'
              'Replace --reason \'<...>\' with --purpose release before a release. After a batch '
              'is merged, run the affected tests of the whole batch instead:\n'
              f'  {post_merge_command()}\n'
              'The purpose is recorded with the result.\n'
              + timing_note('the tests it affects', registry)
              + _variable_gate_hint(text), file=sys.stderr)
        return 2
    print('Blocked: this runs a full test suite outside the suite gate. Run this instead; '
          'the gate reuses a passing result for the same content and queues when the host '
          'is busy:\n'
          f'  {rewrite}\n'
          'Only the suite command itself is wrapped, so the gate records its own exit code; '
          'the rest of your command is unchanged. The wrapped part runs under /bin/sh and '
          'sees only exported variables. '
          'Add --rerun "<reason>" after `run` only when the gate reports an earlier pass and '
          'you have a concrete reason to run again. To run only some tests, name the files '
          'or a filter.'
          + (('\n' + timing_note('the registered full suites', registry))
             if registered_suites(cwd, registry) else '')
          + _variable_gate_hint(text), file=sys.stderr)
    return 2


HOOK_SCRIPT = SCRIPT.with_name('suite-gate-hook.py')
HOOK_COMMAND = shlex.join(['python3', str(HOOK_SCRIPT)])
GROUP_NAME = 'suite-gate'


def is_hook_handler(handler):
    if not isinstance(handler, dict) or not isinstance(handler.get('command'), str):
        return False
    try:
        words = shlex.split(handler['command'])
    except ValueError:
        return False
    if len(words) == 2 and os.path.basename(words[0]) == 'python3':
        return os.path.basename(words[1]) == HOOK_SCRIPT.name
    return words[-1:] == ['hook'] and any(
        os.path.basename(word) == SCRIPT.name for word in words[:-1])


def settings_path(client, claude_settings, codex_home):
    if client == 'codex':
        home = codex_home or os.environ.get('CODEX_HOME') or '~/.codex'
        return Path(home).expanduser().resolve() / 'hooks.json'
    if claude_settings:
        return Path(claude_settings).expanduser().resolve()
    home = os.environ.get('CLAUDE_CONFIG_DIR') or '~/.claude'
    return Path(home).expanduser().resolve() / 'settings.json'


def updated_config(config, client, action):
    """A copy of config with this hook installed or removed under PreToolUse."""
    if not isinstance(config, dict) or not isinstance(config.get('hooks', {}), dict):
        raise ValueError('expected a JSON object whose "hooks" is an object')
    updated = copy.deepcopy(config)
    if action == 'uninstall' and 'PreToolUse' not in updated.get('hooks', {}):
        return updated
    events = updated.setdefault('hooks', {})
    groups = events.setdefault('PreToolUse', [])
    if not isinstance(groups, list) or any(not isinstance(g, dict) for g in groups):
        raise ValueError('expected PreToolUse to be a list of matcher groups')
    for group in groups:
        if 'hooks' in group and not isinstance(group['hooks'], list):
            raise ValueError('expected every PreToolUse group to hold a "hooks" list')
    mine = [(group, handler) for group in groups for handler in group.get('hooks', [])
            if is_hook_handler(handler)]
    if action == 'install':
        handler = {'type': 'command', 'command': HOOK_COMMAND}
        if len(mine) > 1:
            raise ValueError('the suite-gate hook is listed more than once; inspect the file')
        if mine:
            group, existing = mine[0]
            existing.update(handler)  # a moved skill gets the new path; other fields stay
            if all(is_hook_handler(h) for h in group['hooks']):
                group['matcher'] = 'Bash'
        else:
            group = {'matcher': 'Bash', 'hooks': [handler]}
            if client == 'codex':
                group = {'name': GROUP_NAME, **group}
            groups.append(group)
        return updated
    for group, handler in mine:
        group['hooks'].remove(handler)
    emptied = [group for group, _ in mine
               if not group['hooks'] and set(group) <= {'name', 'matcher', 'hooks'}]
    groups[:] = [g for g in groups if not any(g is e for e in emptied)]
    if not groups:
        del events['PreToolUse']
    return updated


def cmd_configure(action, client, claude_settings, codex_home, preview):
    path = settings_path(client, claude_settings, codex_home)
    try:
        original = path.read_bytes()
    except FileNotFoundError:
        original = None
    config = json.loads(original) if original is not None else {}
    updated = updated_config(config, client, action)
    if updated == config:
        print(f'No changes: {path}')
        return 0
    before = original.decode() if original is not None else ''
    after = json.dumps(updated, indent=2, ensure_ascii=False) + '\n'
    diff = ''.join(difflib.unified_diff(before.splitlines(True), after.splitlines(True),
                                        fromfile=str(path), tofile=str(path)))
    if preview:
        print(diff, end='')
        return 0
    write_file(path, original, after)
    print(diff, end='')
    if client == 'codex':
        print(f'Updated {path}; restart Codex and trust the hook in /hooks')
    else:
        print(f'Updated {path}; restart Claude Code and confirm the hook in /hooks')
    return 0
