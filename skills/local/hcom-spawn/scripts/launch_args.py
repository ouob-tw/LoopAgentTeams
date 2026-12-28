"""Read recorded client and HCOM launch options."""
import json
from pathlib import Path
import re

HCOM_VALUE_OPTIONS = {'--tag', '--terminal', '--dir', '--hcom-prompt', '--hcom-system-prompt',
                      '--device', '--name'}


def option_value(words, index, names):
    """Value of `--opt value` or `--opt=value` at index, or None when words[index] is not one.

    A following word that is itself an option is not taken as the value: the value is ''.
    """
    word = words[index]
    for name in names:
        if word == name:
            value = words[index + 1] if index + 1 < len(words) else ''
            return '' if value.startswith('-') else value
        if word.startswith(name + '=') and name.startswith('--'):
            return word[len(name) + 1:]
    return None


def read_launch(client, args, *, saved=False):
    """What the launch arguments set: permission flag, model, effort, plus hcom's --name,
    --tag and --go.

    None when the arguments ask for help instead of launching.
    """
    found = {'client': client, 'permission': False, 'model': '', 'effort': '', 'name': '',
             'tag': '', 'go': False}
    index = 0
    while index < len(args):
        word = args[index]
        if word in ('--help', '-h'):
            return None
        for option in ('name', 'tag'):
            value = option_value(args, index, ['--' + option])
            if value is not None:
                found[option] = value
        found['go'] |= word == '--go'
        if word.split('=', 1)[0] in HCOM_VALUE_OPTIONS:
            index += 1 if '=' in word else 2
            continue
        model = option_value(args, index, ['--model', '-m'] if client == 'codex' else ['--model'])
        if model is None and saved and client == 'codex' and word.startswith('-m'):
            model = word[2:].removeprefix('=')
        if model is not None:
            found['model'] = model
        if client != 'codex':
            found['permission'] |= word == '--dangerously-skip-permissions' or (
                client == 'antigravity'  # agy also takes one dash, and =true
                and bool(re.match(r'--?dangerously-skip-permissions(=|$)', word)))
            effort = option_value(args, index, ['--effort'])
            if effort is not None:
                found['effort'] = effort
        else:
            found['permission'] |= word in ('--yolo', '--dangerously-bypass-approvals-and-sandbox')
            config = option_value(args, index, ['-c', '--config'])
            if config is not None and config.startswith('model_reasoning_effort='):
                found['effort'] = config.split('=', 1)[1].strip('"\'')
        index += 1
    return found


def transcript_model(tool, path):
    """Read only model metadata from the transcript recorded for the stopped session."""
    if not isinstance(path, str) or not path:
        return None
    model = None
    try:
        with Path(path).open(encoding='utf-8', errors='replace') as transcript:
            for line in transcript:
                try:
                    entry = json.loads(line)
                except ValueError:
                    continue
                if not isinstance(entry, dict):
                    continue
                if tool == 'claude' and entry.get('type') == 'assistant':
                    if entry.get('isSidechain'):
                        continue
                    metadata = entry.get('message')
                elif tool == 'codex' and entry.get('type') in ('turn_context', 'token_usage_record'):
                    metadata = entry.get('payload')
                else:
                    continue
                value = metadata.get('model') if isinstance(metadata, dict) else None
                if (isinstance(value, str) and re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9._:/-]*', value)
                        and value not in {'default', 'opus', 'sonnet', 'haiku', 'opusplan'}):
                    model = value
    except (OSError, ValueError):
        return None
    return model


def saved_launch(snapshot):
    tool = snapshot.get('tool')
    flags = snapshot.get('launch_args')
    if isinstance(flags, str):
        flags = json.loads(flags) if flags else []
    if flags is None:
        flags = []
    if not isinstance(flags, list) or not all(isinstance(flag, str) for flag in flags):
        raise ValueError('No usable launch arguments in the stopped snapshot')
    return read_launch(tool, flags, saved=True)


def resume_args(snapshot, saved):
    # HCOM replays a saved tag. An explicit empty tag also overrides its launch defaults.
    tag_args = [] if snapshot.get('tag') else ['--tag=']
    tool = snapshot.get('tool')
    if tool not in ('claude', 'codex') or saved and saved['model']:
        return tag_args
    model = transcript_model(tool, snapshot.get('transcript_path'))
    if not model:
        raise ValueError('Cannot verify the original model in the saved launch arguments or transcript. '
                         'Find the full model ID for the stopped session and resume it manually with --model ID.')
    return [*tag_args, '--model', model]
