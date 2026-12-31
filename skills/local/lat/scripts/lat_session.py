"""LAT 2 controller. Session actions: activate, deactivate, hook, install."""
from contextlib import contextmanager, redirect_stdout, suppress
from datetime import datetime, timezone
import fcntl
import http.client
import importlib.util
import io
import json
import os
from pathlib import Path
from queue import Empty, Queue
import re
import shlex
import stat
import subprocess
import sys
import tempfile
from threading import Thread
import time
import urllib.error
import urllib.request
from zoneinfo import ZoneInfo

# agy (Antigravity CLI) reaches the router through host-guard's agy-hook.py adapter (#945).
CLIENTS = {'codex': 'CODEX_THREAD_ID', 'claude': 'CLAUDE_CODE_SESSION_ID', 'agy': 'ANTIGRAVITY_CONVERSATION_ID'}
EVENTS = {'SessionStart': '^(compact|resume)$', 'Stop': None, 'UserPromptSubmit': None,
          'PreToolUse': 'Bash|Write|Edit|MultiEdit|NotebookEdit|apply_patch|Agent|Task', 'PostToolUse': 'Write|Edit|MultiEdit|apply_patch'}
changed_ledgers = {}  # snapshot paths this process wrote, in order; lat_scope sends them to hcom
SETUP_TEMPLATES = Path(__file__).resolve().parents[1] / 'templates'


def serialize(value):
    return (json.dumps(value, ensure_ascii=False, indent=2) + '\n').encode()


def write(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as tmp:
        tmp.write(serialize(value))
        tmp.flush()
        os.fsync(tmp.fileno())
    os.replace(tmp.name, path)
    directory = os.open(path.parent, os.O_RDONLY)
    try:
        os.fsync(directory)
    finally:
        os.close(directory)


def session_path(client, sid):
    if not isinstance(sid, str) or not re.fullmatch(r'[A-Za-z0-9_-]{1,128}', sid):
        raise ValueError(f'Provide a valid session ID via {CLIENTS[client]} or hook payload')
    root = os.environ.get('XDG_STATE_HOME') or Path.home() / '.local/state'
    return Path(root) / 'lat2/sessions' / f'{client}-{sid}.json'


def agy_process():
    """The agy process this command runs under as `PID:start time`, or None.

    agy sends no event when a conversation is resumed (#968), but hooks and tools run below the
    client, so an active controller found under another process has been resumed.
    """
    pid = os.getppid()
    try:
        while pid > 1:
            head, _, rest = Path(f'/proc/{pid}/stat').read_text().rpartition(')')
            fields = rest.split()
            if head.partition('(')[2] == 'agy':
                return f'{pid}:{fields[19]}'
            pid = int(fields[1])
    except (OSError, IndexError, ValueError):
        pass
    return None


def agy_checkpoint(transcript):
    """Read the latest complete checkpoint, without depending on its summary text."""
    checkpoint = None
    with transcript.open('rb') as stream:
        for line in stream:
            if not line.endswith(b'\n') or b'CHECKPOINT' not in line:
                continue
            try:
                entry = json.loads(line)
            except ValueError:
                continue
            if not isinstance(entry, dict) or entry.get('type') != 'CHECKPOINT':
                continue
            step, created = entry.get('step_index'), entry.get('created_at')
            if type(step) is int and isinstance(created, str) and created:
                checkpoint = [step, created]
    return checkpoint


def agy_activation_checkpoint(sid):
    logs = Path.home() / '.gemini/antigravity-cli/brain' / sid / '.system_generated/logs'
    for name in ('transcript.jsonl', 'transcript_full.jsonl'):
        try:
            return agy_checkpoint(logs / name)
        except FileNotFoundError:
            continue
    return None


def agy_prompt_reload(path, payload):
    """Combine agy's resume and checkpoint reloads, consuming both only on success."""
    from lat_ask import locked
    with locked(path):
        record = json.loads(path.read_text())
        if record.get('status') != 'active':
            return False
        updates = {}
        process = agy_process()
        if process and process != record.get('process'):
            updates['process'] = process
        resumed = 'process' in updates and bool(record.get('process'))
        compacted = False
        if isinstance(transcript := payload.get('transcript_path'), str) and transcript:
            transcript = Path(transcript)
            # agy may give the full transcript path, while the compacted log contains the checkpoint.
            if transcript.name == 'transcript_full.jsonl':
                compact_log = transcript.with_name('transcript.jsonl')
                if compact_log.is_file():
                    transcript = compact_log
            try:
                marker = agy_checkpoint(transcript)
            except (OSError, ValueError):
                pass  # Keep the last known checkpoint when the transcript cannot be read.
            else:
                if 'checkpoint' not in record or (marker is not None and marker != record['checkpoint']):
                    updates['checkpoint'] = marker
                    compacted = 'checkpoint' in record
        if resumed or compacted:
            if not reload_controller(record, payload, same_launch=not resumed, require_ledger=True):
                return False
        if updates:
            write(path, dict(record, **updates))
        return resumed or compacted


def clear_start(path):
    """Activation or deactivation answers the hook's start instruction (#933)."""
    (path.parents[1] / 'autostart' / path.name).unlink(missing_ok=True)


def _github_repo(remote):
    match = re.fullmatch(r'(?:https://github\.com/|(?:ssh://)?git@github\.com[:/])'
                         r'([\w.-]+/[\w.-]+?)(?:\.git)?/?', remote, re.ASCII | re.I)
    return match[1] if match else None


def _gh_visibility(repo, workspace):
    try:
        result = subprocess.run(['gh', 'api', '--hostname', 'github.com', f'repos/{repo}',
                                 '--jq', '.visibility'], cwd=workspace, text=True, capture_output=True,
                                timeout=10)
    except (OSError, subprocess.SubprocessError):
        return None
    if result.returncode == 0:
        return result.stdout.strip().upper()
    if 'HTTP 404' in result.stderr:
        return 'MISSING'
    return None


def _agent_skills_block(tracker):
    return ("## Agent skills\n\n### Issue tracker\n\n"
            f"Issues live in {tracker}. See `docs/agents/issue-tracker.md`.\n\n"
            "### Triage labels\n\n"
            "Default vocabulary: categories `bug`, `enhancement`; states `needs-triage`, `needs-info`, "
            "`ready-for-agent`, `ready-for-human`, `wontfix`. See `docs/agents/triage-labels.md`.\n\n"
            "### Domain docs\n\n"
            "Single-context: root `GLOSSARY.md` + `docs/adr/`. See `docs/agents/domain.md`.\n")


def _ensure_agent_skills(workspace, tracker):
    instructions = [workspace / name for name in ('CLAUDE.md', 'AGENTS.md')]
    existing = [path for path in instructions if path.is_file() and path.resolve().is_relative_to(workspace)]
    for path in existing:
        if re.search(rb'^## Agent skills[ \t]*\r?$', path.read_bytes(), re.MULTILINE):
            return
    path = existing[0] if existing else instructions[0]
    if path.is_symlink() and not path.resolve().is_relative_to(workspace):
        raise ValueError(f'{path.name} points outside the workspace')
    with path.open('a+b') as stream:
        import fcntl
        fcntl.flock(stream, fcntl.LOCK_EX)
        stream.seek(0)
        previous = stream.read()
        if re.search(rb'^## Agent skills[ \t]*\r?$', previous, re.MULTILINE):
            return
        if previous and not previous.endswith(b'\n\n'):
            stream.write(b'\n' if previous.endswith(b'\n') else b'\n\n')
        stream.write(_agent_skills_block(tracker).encode())
    return path.name


def _setup_decision(workspace, sid, repo):
    if not sid:
        return None
    import lat_ask
    decisions = lat_ask.shared(workspace) / 'decisions'
    marker = f'- project-setup-repo: {repo}'
    card = ('## 要為公開專案建立私人存票庫嗎？\n\n'
            f'公開專案 `{repo}` 沒有可用的私人存票庫 `{repo}-work`。\n\n'
            '- A. 建立私人存票庫\n- B. 先不建立')
    with lat_ask.locked(decisions / 'project-setup'):
        for key, data in lat_ask.records(workspace, sid):
            if data.get('project-setup-repo') == repo and data.get('status') == 'pending':
                title, body, _ = lat_ask.parse(card)
                lat_ask.publish(workspace, sid, key, title, body)
                return key, data['version']
        return lat_ask.save(workspace, sid, card, '私人存票庫設定', extra=marker + '\n'), 'r1'


def _new_document(path, content):
    """Publish a complete file without replacing an existing path."""
    with tempfile.NamedTemporaryFile(dir=path.parent) as tmp:
        tmp.write(content.encode())
        tmp.flush()
        os.chmod(tmp.name, 0o644)
        try:
            os.link(tmp.name, path)
        except FileExistsError:
            return False
    return True


def project_setup(workspace, sid=None):
    """Scaffold setup-matt-pocock-skills files once, without replacing user files."""
    if not any((candidate / '.git').exists() for candidate in (workspace, *workspace.parents)):
        return
    env = {key: value for key, value in os.environ.items() if not key.startswith('GIT_')}

    def git(*args):
        return subprocess.run(['git', '-C', str(workspace), *args], env=env, text=True,
                              capture_output=True, timeout=10, check=True).stdout.strip()

    try:
        workspace = Path(git('rev-parse', '--show-toplevel')).resolve()
    except subprocess.CalledProcessError:
        return
    docs = workspace / 'docs/agents'
    issue_tracker = docs / 'issue-tracker.md'
    if issue_tracker.exists() or issue_tracker.is_symlink():
        return
    if not docs.resolve().is_relative_to(workspace):
        raise ValueError('docs/agents points outside the workspace')
    repo = None
    remotes = git('remote').splitlines()
    if remotes:
        if 'origin' not in remotes or not (repo := _github_repo(git('remote', 'get-url', 'origin'))):
            print('Project setup needs a GitHub origin or a workspace without remotes.', file=sys.stderr)
            return
        visibility = _gh_visibility(repo, workspace)
        if visibility == 'PUBLIC':
            work = f'{repo}-work'
            visibility = _gh_visibility(work, workspace)
            if visibility in ('MISSING', 'PUBLIC', 'INTERNAL'):
                print(f'Project setup needs a private {work} repository.', file=sys.stderr)
                if decision := _setup_decision(workspace, sid, repo):
                    print(f'DECIDE: {decision[0]} {decision[1]}', file=sys.stderr)
                else:
                    print('Ask the user via a pending LAT decision whether to create the private repository.',
                          file=sys.stderr)
                return
            repo = work
        if visibility != 'PRIVATE':
            print(f'Project setup could not verify that {repo} is private.', file=sys.stderr)
            return
    docs.mkdir(parents=True, exist_ok=True)
    written = []
    for name in ('triage-labels.md', 'domain.md'):
        if _new_document(docs / name, (SETUP_TEMPLATES / name).read_text()):
            written.append(f'docs/agents/{name}')
    summary = f'the private GitHub repo `{repo}`' if repo else 'Markdown files under `.scratch/`'
    if instructions := _ensure_agent_skills(workspace, summary):
        written.append(instructions)
    name = 'issue-tracker-github.md' if repo else 'issue-tracker-local.md'
    content = (SETUP_TEMPLATES / name).read_text()
    if repo:
        content = content.replace('TRACKER_REPO', repo)
    if _new_document(issue_tracker, content):
        written.append('docs/agents/issue-tracker.md')
    if written:
        print('Project setup wrote: ' + ', '.join(written), file=sys.stderr)


def activation_setup(workspace, sid):
    try:
        project_setup(workspace, sid)
    except (OSError, ValueError, subprocess.SubprocessError) as error:
        print(f'Active, but project setup failed: {error}', file=sys.stderr)


def _bindings():
    sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'herdr-panel'))
    import bindings
    return bindings


def board_bind(client, sid, agent, workspace, hint=True, same_launch=False):
    """Register the controller in the board's binding list; never fail the caller."""
    ids = [os.environ.get(name) for name in ('HERDR_WORKSPACE_ID', 'HERDR_TAB_ID', 'HERDR_PANE_ID')]
    if not all(ids):
        if hint:
            print('Not inside Herdr, so the board will not list this controller. Run lat_panel.py bind '
                  '--help inside Herdr to register it.', file=sys.stderr)
        return
    try:
        _bindings().bind_controller(agent, client, sid, workspace, *ids, same_launch=same_launch)
    except Exception as error:  # A damaged binding file must not undo an activation.
        print(f'Active, but board binding failed: {error!r}', file=sys.stderr)


def board_unbind(sid):
    """Drop a retired controller from the board list; never fail the caller."""
    try:
        _bindings().unbind_controller(sid)
    except Exception as error:
        print(f'Retired, but board unbinding failed: {error!r}', file=sys.stderr)


def warn_shared_name(client, sid, workspace, agent):
    """The watcher's lock and state go by name, so of two controllers with one name only the first is watched."""
    for path in session_path(client, sid).parent.glob('*.json'):
        try:
            other = json.loads(path.read_text())
            same = (other['version'], other['status'], other['workspace'], other['agent']) == (
                2, 'active', str(workspace), agent)
            if same and (other['client'], other['session_id']) != (client, sid):
                print(f"警告：{other['client']} session {other['session_id']} 在這個工作區也以 {agent} 啟用中，"
                      '監控只能看顧其中一個；它不再使用時請在看板關閉它，再重新啟用這個主控。', file=sys.stderr)
        except (OSError, ValueError, KeyError, TypeError):
            continue


def user_close(path, record):
    """End an active controller under its session lock."""
    if record.get('status') != 'active':
        return False
    import lat_ask
    lat_ask.close_grant(Path(record['workspace']), record['session_id'],
                        record.get('round', 1), 'user-close')
    write(path, dict(record, status='inactive', force_reason='user-close'))
    clear_start(path)
    return True


def transcript_model(sid):
    """The model of the latest reply in this Claude session's transcript, sub-agents aside."""
    root = Path(os.environ.get('CLAUDE_CONFIG_DIR') or Path.home() / '.claude')
    for path in root.glob(f'projects/*/{sid}.jsonl'):
        with path.open('rb') as stream:
            stream.seek(max(0, path.stat().st_size - 2_000_000))
            lines = stream.read().splitlines()
        for raw in reversed(lines):
            try:
                record = json.loads(raw)
                model = record['type'] == 'assistant' and not record.get('isSidechain') and record['message']['model']
            except (ValueError, KeyError, TypeError, AttributeError):
                continue  # A cut or unrelated line.
            if model and model != '<synthetic>':
                return model


def process_model():
    """--model of the nearest claude process this command runs under."""
    pid = os.getppid()
    while pid > 1:
        head, _, rest = Path(f'/proc/{pid}/stat').read_text().rpartition(')')
        if head.partition('(')[2] == 'claude':
            words = Path(f'/proc/{pid}/cmdline').read_bytes().decode(errors='replace').split('\0')
            for index, word in enumerate(words):
                if word.startswith('--model='):
                    return word.partition('=')[2]
                if word == '--model':
                    return words[index + 1]
            return
        pid = int(rest.split()[1])


def settings_model(workspace):
    if model := os.environ.get('ANTHROPIC_MODEL'):
        return model
    user = Path(os.environ.get('CLAUDE_CONFIG_DIR') or Path.home() / '.claude')
    for path in (workspace / '.claude/settings.local.json', workspace / '.claude/settings.json',
                 user / 'settings.json'):
        if path.is_file() and (model := json.loads(path.read_text()).get('model')):
            return model


def controller_note(client, sid, workspace):
    """The note for the model this controller runs on, or None: it never stops an activation."""
    if client != 'claude':
        return None
    spawn = Path(__file__).resolve().parents[2] / 'hcom-spawn/scripts'
    try:
        model = transcript_model(sid) or process_model() or settings_model(workspace)
        if not model:
            return None
        model = model.split('[')[0]
        aliases = json.loads((spawn / 'models.json').read_text())['models']
        return json.loads((spawn / 'model-notes.json').read_text()).get(aliases.get(model, model))
    except (OSError, ValueError, KeyError, IndexError, TypeError, AttributeError):
        return None


def session(args):
    if args.action == 'setup-project':
        return project_setup(args.workspace.resolve(strict=True))
    if args.action == 'install':
        return install(args)
    if args.action == 'hook':
        return hook(args.client)
    sid = os.environ.get(CLIENTS[args.client])
    path = session_path(args.client, sid)
    from lat_ask import locked
    with locked(path):
        return session_change(args, sid, path)


def start_grant(record, duty):
    from lat_unattended_start import apply_duty
    try:
        if note := apply_duty(record, duty):
            print(note, file=sys.stderr)
    except (OSError, ValueError) as error:
        print(f'無人授權未開啟：{error}', file=sys.stderr)


def session_change(args, sid, path):
    import lat_ledger
    record = json.loads(path.read_text()) if path.exists() else {}
    import lat_duty
    import lat_scope
    if args.action == 'duty':
        if (record.get('status'), record.get('workspace'), record.get('session_id'), record.get('client')) != (
                'active', str(args.workspace.resolve()), sid, args.client):
            raise ValueError('Activate this workspace first')
        duty = lat_duty.checked(args.text, args.expected)
        print(lat_duty.save(sid, *duty))
        lat_scope.touch(record)
        start_grant(record, duty)
        return
    if args.action == 'activate':
        pair = getattr(args, 'duty_text', None), getattr(args, 'duty_expected', None)
        duty = lat_duty.checked(*pair) if pair != (None, None) else None
        workspace = args.workspace.resolve(strict=True)
        if record.get('status') != 'active':
            from lat_unattended_start import prepare
            agent = os.environ.get('HCOM_INSTANCE_NAME', sid)
            new_record = dict(version=2, client=args.client, session_id=sid, status='active',
                              workspace=str(workspace), agent=agent)
            if args.client == 'agy':
                if process := agy_process():
                    new_record['process'] = process
                with suppress(OSError):
                    new_record['checkpoint'] = agy_activation_checkpoint(sid)
            try:
                prepare(path, new_record, not record)
            except (OSError, ValueError) as error:
                print(f'無法套用無人啟動設定，先以人工確認開始：{error}', file=sys.stderr)
            number, ledger = lat_ledger.activate(workspace, sid, agent, args.integration_branch)
            record = dict(new_record, round=number, ledger=ledger, started_at_utc=lat_ledger.now())
            write(path, record)
            clear_start(path)
            warn_shared_name(args.client, sid, workspace, agent)
            activation_setup(workspace, sid)
        elif record['workspace'] != str(workspace):
            raise ValueError('Deactivate the current workspace first')
        else:
            agent = record['agent']
        board_bind(args.client, sid, agent, workspace)
        if duty:
            try:
                lat_duty.save(sid, *duty)
            except (OSError, ValueError) as error:
                print(f'Active, but duty write failed: {error}', file=sys.stderr)
                duty = None
        if not duty:
            print(f'Register board duty with session duty --client {args.client} --workspace '
                  f'{shlex.quote(str(workspace))} --text TEXT --expected RESULT', file=sys.stderr)
        lat_scope.touch(record)
        start_grant(record, duty)
        if note := controller_note(args.client, sid, workspace):
            print(note)
        if os.environ.get('HCOM_INSTANCE_NAME') and (args.client == 'agy' or os.environ.get('HERDR_PANE_ID')):
            # Only the watcher can wake an idle agy for an answer, and it follows any client's Herdr pane.
            import lat_watch
            try:
                lat_watch.ensure_running(record)
            except OSError as error:
                print(f'Active, but start watch run manually: {error}', file=sys.stderr)
    elif record.get('status') == 'active':
        if args.force_unfinished and not (args.reason or '').strip():
            raise ValueError('Give --force-unfinished --reason TEXT')
        import lat_ask
        # Before the ledger lock: `ask` takes a question's lock first and the ledger's inside it.
        if args.force_unfinished:
            ended = {}
            try:
                for key, data in lat_ask.withdraw_all(Path(record['workspace']), sid, args.reason):
                    ended[key] = data
            finally:
                if ended:
                    print('Withdrew these open questions; tell the user which ones:\n' + question_list(ended),
                          file=sys.stderr)
        elif waiting := lat_ask.open_questions(Path(record['workspace']), sid):
            raise ValueError('These questions are still open:\n' + question_list(waiting) + '\nWithdraw each one ('
                             + withdraw_command(args.client) + '), record an answer the user already gave, or use '
                             '--force-unfinished --reason TEXT, which withdraws them')
        with delivery(record) as reason:
            if reason and not args.force_unfinished:
                raise ValueError(f'{reason}\nFinish the work or use --force-unfinished --reason TEXT')
            workspace = Path(record['workspace'])
            settlements = lat_ask.summary(workspace, sid, record.get('started_at_utc', ''))
            lat_ask.close_grant(workspace, sid, record['round'], args.reason or 'deactivate')
            print(settlements, file=sys.stderr)
            write(path, dict(record, status='inactive', force_reason=args.reason, delivery_error=reason))
            lat_scope.touch(record)
            clear_start(path)
    print(path)


def question_list(waiting):
    lines = []
    for key, data in waiting.items():
        try:
            asked = datetime.fromisoformat(data['asked-at']).astimezone(ZoneInfo('Asia/Taipei')).strftime('%Y-%m-%d %H:%M')
        except (KeyError, ValueError):
            asked = 'unknown'
        lines.append(f"- {key} {data.get('version', 'r1')} 「{data.get('question', '')}」, asked {asked} (Asia/Taipei)")
    return '\n'.join(lines)


def withdraw_command(client):
    cli = shlex.quote(str(Path(__file__).resolve().with_name('lat.py')))
    return (f"`uv run --no-project python {cli} ask --client {client} --withdraw ID --reason '<why>' "
            "--source '<what shows it>'`")


# What a client submits without the user: HCOM deliveries, the watcher's lines and task notices.
HCOM_BLOCK = re.compile(r'<hcom>.*?</hcom>|<task-notification>.*?</task-notification>', re.S)
NOT_TYPED = re.compile(r'(?:<hcom>\s*)*(?:\[(?:\d+ )?(?:new message|request|inform|ack)\b.*|\[lat-watch\].*'
                       r'|<task-notification>.*)?', re.S)


def prompt_reminder(record, payload):
    """The questions still waiting when the user sends a message, or None (#1065)."""
    prompt = payload.get('prompt')
    if not isinstance(prompt, str) or NOT_TYPED.fullmatch(HCOM_BLOCK.sub('', prompt).strip()):
        return None
    try:
        import lat_ask
        waiting = lat_ask.with_user(Path(record['workspace']), record['session_id'])
    except Exception as error:  # noqa: BLE001 - a reminder never holds the user's message
        print(f'LAT question reminder skipped: {error}', file=sys.stderr)
        return None
    if waiting:
        return ('LAT: these questions still wait for the user:\n' + question_list(waiting) + '\nCheck each against this '
                f"message. No longer needed: {withdraw_command(record['client'])}. Premise changed: withdraw it and "
                'ask again. Otherwise keep waiting.')


@contextmanager
def delivery(record):
    """Hold the lock from final verification through deactivation."""
    import lat_ledger
    import _journal
    path = Path(record['ledger'])
    try:
        doc = lat_ledger.read(Path(record['ledger']))
        if preauth := sys.modules.get('lat_preauth'):
            for line in preauth.delivery_check(record):
                print(line, file=sys.stderr)
        lat_ledger.warnings(doc)
    except (OSError, ValueError) as error:
        yield str(error)
        return
    with _journal.locked(path):
        reason = None
        try:
            doc = lat_ledger.verified(path)
            lat_ledger.check(doc)
            if handover := sys.modules.get('lat_handover'):
                reason = handover.retro_gate(record, doc)
        except (OSError, ValueError) as error:
            reason = str(error)
        yield reason


def recover(record, extra=None, *, require_ledger=False):
    import fcntl
    import lat_watch
    here = Path(__file__).resolve()
    parts = [(here.parents[1] / 'SKILL.md').read_text()]
    try:
        from lat_stop_card import recover_cards
        recover_cards(Path(record['workspace']), record['session_id'])
    except (OSError, ValueError) as error:
        parts.append(f'Question cards were not checked: {error}')
    try:
        result = subprocess.run([sys.executable, here.with_name('lat.py'), 'ledger', 'show',
                                 '--ledger', record['ledger']], text=True, capture_output=True, timeout=15)
        if require_ledger and (result.returncode != 0 or not result.stdout.strip()):
            print(result.stderr.strip() or 'LAT ledger reload returned no content', file=sys.stderr)
            return False
        parts.extend(filter(None, [result.stdout, result.stderr]))
    except (OSError, subprocess.TimeoutExpired) as error:
        if require_ledger:
            print(f"Retry ledger show --ledger {record['ledger']}: {error}", file=sys.stderr)
            return False
        parts.append(f"Retry ledger show --ledger {record['ledger']}: {error}")
    try:
        directory = Path(record['workspace']) / '.lat/v2/watch' / lat_watch.name(record['agent'])
        directory.mkdir(parents=True, exist_ok=True)
        with (directory / 'run.lock').open('a') as lock:
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                pass
            else:
                fcntl.flock(lock, fcntl.LOCK_UN)
                lat_watch.ensure_running(record)
    except (OSError, ValueError) as error:
        parts.append(f'Restart watch run manually: {error}')
    parts.extend(filter(None, [extra]))
    print(json.dumps(dict(hookSpecificOutput=dict(hookEventName='SessionStart',
                                                  additionalContext='\n'.join(parts))), ensure_ascii=False))
    return True


def reload_controller(record, payload, *, same_launch, require_ledger=False):
    # A resumed session may sit in a new Herdr pane; keep the board pointing at it.
    board_bind(record['client'], record['session_id'], record['agent'], record['workspace'],
               hint=False, same_launch=same_launch)
    return recover(record, prompt_reminder(record, payload), require_ledger=require_ledger)


GIT_WORD = re.compile(r'(?<![\w./-])git(?![\w.-])')


def branch_drift(record, payload, path):
    """Before a git command, remind the controller once per drift when the main checkout is
    not on the integration branch; another controller may have switched it (#938)."""
    tool_input = payload.get('tool_input')
    command = tool_input.get('command') if isinstance(tool_input, dict) else None
    if (not isinstance(command, str) or not GIT_WORD.search(command)
            or re.search(r'\bgh\b.*\bissue\b', command, re.DOTALL)):
        return  # close_check may print its own hook output; one JSON object per hook.
    import lat_preauth
    main = lat_preauth.shared_lat_dir(record['workspace']).parent
    try:
        found = lat_preauth.integration_branch(lat_preauth.round_ledger(main, record['session_id']),
                                               lat_preauth.load_layers(main)[0])
    except lat_preauth.Refused:
        return  # The settings disagree on it: a merge or push says so.
    if not found:
        return
    branch, head = found[0], lat_preauth.git(main, 'rev-parse', '--short', 'HEAD')
    if not head:
        return  # Not a Git checkout, or no commit yet.
    current = lat_preauth.git(main, 'symbolic-ref', '--quiet', '--short', 'HEAD')
    marker = path.with_name(f'{path.stem}.branch-drift')
    if current == branch:
        marker.unlink(missing_ok=True)
        return
    now = current or f'a detached HEAD ({head})'
    try:
        if marker.read_text().strip() == now:
            return
    except FileNotFoundError:
        pass
    marker.write_text(now + '\n')
    print(json.dumps({'hookSpecificOutput': {'hookEventName': 'PreToolUse', 'additionalContext': (
        f'LAT branch reminder: the main checkout {main} is on `{now}`, not the integration branch '
        f'`{branch}`. Another controller may have switched it. Find out who before merging; '
        '`preauth do --action merge` refuses to merge on another branch.')}}))


def expanded(path):
    """A folder word as the shell reads it: $HOME, ${NAME} and a leading ~."""
    return os.path.expanduser(os.path.expandvars(path))


def switch_target(folder, args):
    """The branch `git switch` or `git checkout` moves to, else None (a path checkout)."""
    import lat_preauth
    if '--' in args:
        return None
    creating = {'-b', '-B', '-c', '-C', '--create', '--force-create', '--orphan'}
    words = [word for word in args[1:] if word == '-' or not word.startswith('-')]
    if not words:
        return None
    if creating & set(args):
        return words[0]
    if words[0] == '-':
        return lat_preauth.git(folder, 'rev-parse', '--abbrev-ref', '@{-1}') or '-'
    known = lat_preauth.git(folder, 'rev-parse', '--verify', '--quiet', f'refs/heads/{words[0]}')
    return words[0] if known else None


# Words that only run the command after them, and which of their options take the next word.
RUN_PREFIXES = {'if': (), 'then': (), 'elif': (), 'else': (), 'while': (), 'until': (), 'do': (), '!': (),
                '{': (), 'time': (), 'nohup': (), 'command': (), 'exec': (), 'sudo': ('-u', '-g'),
                'env': ('-u', '-C'), 'nice': ('-n',), 'timeout': ('-k', '-s', '--kill-after', '--signal')}


def command_words(words):
    """A simple command without its assignments, shell keywords and runners such as `timeout 60`."""
    words = list(words)
    while words:
        if re.fullmatch(r'[A-Za-z_]\w*=.*', words[0]):
            words.pop(0)  # GIT_EDITOR=true git merge ...
        elif words[0] in RUN_PREFIXES:
            name = words.pop(0)
            while words and words[0].startswith('-'):
                if words.pop(0) in RUN_PREFIXES[name]:
                    del words[:1]
            if name == 'timeout':
                del words[:1]  # the duration
        else:
            break
    return words


def simple_commands(words, operators, where):
    """Each command of the line with the folder its `cd`s put it in; a subshell's end with it."""
    current, outer = [], []
    for word in [*words, ';']:
        if not set(word) <= operators:
            current.append(word)
            continue
        if current and current[-1].isdigit() and set(word) & {'<', '>'}:
            current.pop()  # the 2 of `2>&1`
        found = command_words(current)
        if found[:1] == ['cd'] and found[1:] and '$' not in (target := expanded(found[1])):
            where = where / target
        elif found:
            yield where, found
        current = []
        for mark in word:
            if mark == '(':
                outer.append(where)
            elif mark == ')' and outer:
                where = outer.pop()


def catches_up(folder, args):
    """`git merge --ff-only` of the branch's own remote upstream brings nothing that was not pushed."""
    import lat_preauth
    harmless = {'--ff-only', '-q', '--quiet', '-v', '--verbose', '-n', '--stat', '--no-stat',
                '--progress', '--no-progress'}
    flags = {word for word in args[1:] if word.startswith('-')}
    refs = [word for word in args[1:] if not word.startswith('-')]
    if '--ff-only' not in flags or flags - harmless or len(refs) > 1:
        return False
    upstream = lat_preauth.git(folder, 'rev-parse', '--symbolic-full-name', '@{upstream}')
    return bool(upstream and upstream.startswith('refs/remotes/')) and (
        not refs or lat_preauth.git(folder, 'rev-parse', '--symbolic-full-name', refs[0]) == upstream)


def untracked_copy(folder, args, branch):
    """The remote's copy of `branch` that `git merge --ff-only` names while no upstream is set, else None."""
    import lat_preauth
    refs = [word for word in args[1:] if not word.startswith('-')]
    if '--ff-only' not in args or len(refs) != 1 or lat_preauth.git(
            folder, 'rev-parse', '--symbolic-full-name', '@{upstream}'):
        return None
    full = lat_preauth.git(folder, 'rev-parse', '--symbolic-full-name', refs[0]) or ''
    return refs[0] if re.fullmatch(rf'refs/remotes/[^/]+/{re.escape(branch)}', full) else None


def direct_merge(record, payload):
    """Refuse `git merge` typed on the integration branch: only `preauth do --action merge` checks
    review, QA and the pre-merge summary first (retro B16: a refused check followed by `; git merge`)."""
    import shlex
    import lat_preauth
    from lat_autostart import HEREDOC
    from lat_close import SHELL_OPERATORS, unquoted_newlines_end_commands
    tool_input = payload.get('tool_input')
    command = tool_input.get('command') if isinstance(tool_input, dict) else None
    if not isinstance(command, str) or 'merge' not in command:
        return 0
    # A heredoc body is text, unless a shell reads it.
    command = HEREDOC.sub(lambda m: m[0] if re.search(r'\b(?:sh|bash|zsh|ssh)\b', m[1]) else m[1] + m[4], command)
    try:
        lexer = shlex.shlex(unquoted_newlines_end_commands(command), posix=True, punctuation_chars=True)
        lexer.whitespace_split = True
        words = list(lexer)
    except ValueError:
        return 0  # Text the lexer cannot read is left to Git; this guard only catches the plain form.
    where = Path(payload.get('cwd') or record['workspace'])
    switched = {}  # git dir -> the branch an earlier command of this line switches it to
    for folder, found_words in simple_commands(words, SHELL_OPERATORS, where):
        if Path(found_words[0]).name != 'git':
            continue
        rest = found_words[1:]
        args = rest
        while args and args[0].startswith('-'):
            if args[0] in ('-C', '-c', '--git-dir', '--work-tree', '--namespace') and len(args) > 1:
                if args[0] in ('-C', '--git-dir', '--work-tree'):  # the printed command quotes: expand first
                    rest[len(rest) - len(args) + 1] = expanded(args[1])
                folder = folder / expanded(args[1]) if args[0] == '-C' else folder
                args = args[1:]
            args = args[1:]
        if args[:1] in (['switch'], ['checkout']) and (target := switch_target(folder, args)):
            switched[lat_preauth.git(folder, 'rev-parse', '--absolute-git-dir')] = target
            continue
        if args[:1] != ['merge'] or {'--abort', '--continue', '--quit', '-h', '--help'} & set(args):
            continue
        main = lat_preauth.shared_lat_dir(record['workspace']).parent
        # While the settings disagree, each branch they name is guarded; the check then refuses.
        named = {branch for branch, _ in lat_preauth.integration_claims(
            lat_preauth.round_ledger(main, record['session_id']), lat_preauth.load_layers(main)[0])}
        current = lat_preauth.git(folder, 'symbolic-ref', '--quiet', '--short', 'HEAD')
        store = [lat_preauth.git(place, 'rev-parse', '--path-format=absolute', '--git-common-dir')
                 for place in (folder, main)]
        # Another repository may have a branch of the same name; its merges are not this round's.
        if not (named and store[0] and store[0] == store[1]):
            continue
        target = switched.get(lat_preauth.git(folder, 'rev-parse', '--absolute-git-dir'))
        if target and (hit := next((name for name in (current, target) if name in named), None)):
            print(f'Blocked: this command line switches branch before it merges, and `{hit}` is the '
                  'integration branch, so the merge target cannot be read from here. Run the switch and the '
                  'merge as two separate commands; the merge is then checked on the branch it runs on.',
                  file=sys.stderr)
            return 2
        if not target and current in named and not catches_up(folder, args):
            cli = Path(__file__).with_name('lat.py')
            tracking = ''
            if ref := untracked_copy(folder, args, current):
                tracking = (f'\nIf you are only catching up with the remote, `{current}` has no upstream set: run '
                            f'`git branch -u {shlex.quote(ref)} {shlex.quote(current)}`, then this merge again.')
            print(f'Blocked: this merges into the integration branch `{current}` without the merge check. '
                  'Run it through the check, which records it and refuses when review, QA or the pre-merge '
                  f'summary is missing:\n  uv run --no-project python {cli} preauth do --action merge '
                  f'--branch {current} --commit <commit being merged> -- {shlex.join(["git", *rest])}\n'
                  'If the check refuses, fix what it lists. If no agent can fix a reason, or the user already '
                  f'agreed to an exception, do not merge another way:\n  uv run --no-project python {cli} '
                  f"preauth check --action merge --branch {current} --commit <commit> --cannot-fix '<why>'\n"
                  f"then ask the user with {lat_preauth.ask_again(f'merge {current} <commit>', client=record['client'])}, and add "
                  '--question <decision ID> to the first command.' + tracking, file=sys.stderr)
            return 2
    return 0


def hook(client):
    payload = json.loads(sys.stdin.buffer.read())
    if payload.get('hook_event_name') != 'Stop':
        return route(client, payload)
    from lat_ask import locked
    path = session_path(client, payload.get('session_id'))
    marker = path.parents[1] / 'links' / path.name
    if active_workspace(path) is None:
        return stop_hook(client, payload, path, marker)
    with locked(marker):
        return stop_hook(client, payload, path, marker)


def read_stop_state(path, *, empty=None):
    try:
        saved = path.read_text(encoding='utf-8')
        return json.loads(saved) if saved else empty
    except (OSError, ValueError):
        return None


def discard_stop_state(path):
    try:
        path.unlink(missing_ok=True)
    except OSError:
        return False
    return True


def stop_hook(client, payload, path, marker):
    import lat_links
    deferred = read_stop_state(marker, empty='')
    if isinstance(deferred, str):  # Older installations saved only the reply text.
        deferred = {'message': deferred}
    if not isinstance(deferred, dict) or not isinstance(deferred.get('message'), str):
        discard_stop_state(marker)
    elif lat_links.added(marker, payload, deferred.get('link')):
        record_stop_report(path, deferred)
        return  # The original reply already passed the other Stop checks.
    stop = {'message': payload.get('last_assistant_message'), 'turn_id': payload.get('turn_id')}
    with redirect_stdout(io.StringIO()) as answer:
        code = route(client, payload, stop)
    output = answer.getvalue()
    report = not output or json.loads(output).get('decision') != 'block'
    defer_report = False
    if not code:
        try:
            needed = lat_links.line(client, payload, lambda: stop_workspace(client, payload, path), path.parents[1],
                                    controller=active_workspace(path) is not None)
            output = lat_links.merge(output, needed, marker) if needed else output
            defer_report = bool(needed)
            if needed:
                stop['link'] = needed
        except Exception as error:  # noqa: BLE001 - a broken link check never holds the reply
            print(f'LAT ticket link check skipped: {error}', file=sys.stderr)
    if report and not stop.get('already_reported'):
        record_stop_report(path, stop, marker if defer_report else None)
    print(output, end='')
    return code


def record_stop_report(path, stop, pending=None):
    try:
        record = json.loads(path.read_text())
        if record.get('status') == 'active':
            if pending is not None:
                write(pending, stop)
            else:
                append_report(record, stop)
    except FileNotFoundError:
        pass
    except (OSError, ValueError, TypeError, KeyError, AttributeError) as error:
        print(f'LAT report warning: {error}', file=sys.stderr)


def report_path(sid):
    state = Path(os.environ.get('XDG_STATE_HOME') or Path.home() / '.local/state')
    directory = Path(os.environ.get('LAT_REPORTS_DIR') or state / 'lat/reports')
    if not directory.is_absolute():
        raise ValueError('LAT_REPORTS_DIR must be absolute')
    return directory / f'{sid}.jsonl'


def announcement_archive(record):
    session = session_path(record['client'], record['session_id'])
    return session.parents[1] / 'announcements' / session.name


def archived_announcements(record):
    try:
        saved = json.loads(announcement_archive(record).read_text())
    except (OSError, ValueError):
        saved = {}
    return saved if isinstance(saved, dict) else {}


def report_history(record):
    """Announcements and the last reply come from the same durable record."""
    announced = dict(record.get('announced', {})) | archived_announcements(record)
    last = {}
    try:
        with report_path(record['session_id']).open(encoding='utf-8') as stream:
            for line in stream:
                try:
                    row = json.loads(line)
                except ValueError:
                    continue
                if not isinstance(row, dict):
                    continue
                last = row
                if isinstance(last.get('announcements'), dict):
                    announced.update(last['announcements'])
    except FileNotFoundError:
        pass
    return announced, last


def append_report(record, stop):
    """Publish the report and any new announcement in a single append."""
    message = stop['message']
    lines = message.rstrip().splitlines() if isinstance(message, str) else []
    match = re.fullmatch(r'(DONE|DECIDE|NO REPLY):[ \t]*(.*)', lines[-1]) if lines else None
    if not match:
        return
    path = report_path(record['session_id'])
    directory = path.parent
    directory.mkdir(parents=True, exist_ok=True, mode=0o700)
    with (directory / f'{record["session_id"]}.lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        round_number = 1
        if path.exists():
            with path.open(encoding='utf-8') as stream:
                round_number += sum(1 for _ in stream)
        report = dict(time=datetime.now(timezone.utc).isoformat().replace('+00:00', 'Z'),
                      session_id=record['session_id'], hcom_name=record.get('agent', record['session_id']),
                      client=record['client'], workspace=record['workspace'], round=round_number,
                      tag=match[1], summary=match[2], message=message, final=False)
        if stop.get('announcements'):
            report['announcements'] = stop['announcements']
            report['turn_id'] = stop.get('turn_id')
        with path.open('a', encoding='utf-8') as stream:
            stream.write(json.dumps(report, ensure_ascii=False) + '\n')
            stream.flush()
            os.fsync(stream.fileno())
        if stop.get('announcements'):
            # Keep only the stamps when the board discards the report text under its retention policy.
            write(announcement_archive(record), archived_announcements(record) | stop['announcements'])


def active_workspace(path):
    try:
        record = json.loads(path.read_text())
    except FileNotFoundError:
        return None
    return record.get('workspace') if record.get('status') == 'active' else None


def stop_workspace(client, payload, path):
    """The controller's workspace, else the project this session was opened in."""
    from lat_autostart import root
    return active_workspace(path) or root(client == 'claude' and os.environ.get('CLAUDE_PROJECT_DIR') or payload.get('cwd'))


def route(client, payload, stop=None):
    sid = payload.get('session_id')
    path = session_path(client, sid)
    try:
        record = json.loads(path.read_text())
    except FileNotFoundError:
        record = {}
    if (record.get('version'), record.get('client'), record.get('session_id'),
            record.get('status')) != (2, client, sid, 'active'):
        import lat_autostart
        event = payload.get('hook_event_name')
        # A fresh session has no controller duties until activation; `/lat` activates it here.
        if event == 'UserPromptSubmit':
            return lat_autostart.prompt(client, payload, path)
        if event == 'PreToolUse':
            return lat_autostart.guard(client, payload, path)
        if event == 'PostToolUse':
            return lat_autostart.question_answer(client, payload, path)
        return
    if payload.get('hook_event_name') == 'SessionStart' and payload.get('source') in ('compact', 'resume'):
        reload_controller(record, payload, same_launch=payload.get('source') == 'compact')
        return
    if payload.get('hook_event_name') == 'UserPromptSubmit':
        if not (payload.get('prompt') or '').startswith(WORK_RETRY_HINT):
            discard_stop_state(work_retry_path(path))
            mark_prompt(path)
        if client == 'agy' and agy_prompt_reload(path, payload):
            return
        if text := prompt_reminder(record, payload):
            print(json.dumps(dict(hookSpecificOutput=dict(hookEventName='UserPromptSubmit', additionalContext=text)),
                             ensure_ascii=False))
        return
    if payload.get('hook_event_name') == 'PreToolUse' and payload.get('tool_name', 'Bash') == 'Bash':
        from lat_close import close_check
        try:
            branch_drift(record, payload, path)
        except Exception as error:  # noqa: BLE001 - a reminder never blocks the command
            print(f'LAT branch reminder skipped: {error}', file=sys.stderr)
        try:
            refused = direct_merge(record, payload)
        except Exception as error:  # noqa: BLE001 - a guard that cannot judge lets the command run
            print(f'LAT merge guard skipped: {error}', file=sys.stderr)
            refused = 0
        return refused or close_check(record, payload)
    if payload.get('hook_event_name') == 'Stop':
        repeat = payload.get('stop_hook_active')
        try:
            record['announced'], last = report_history(record)
            if repeat and not stop['turn_id'] and last.get('time'):
                prompt = read_stop_state(prompt_path(path))
                with suppress(TypeError, ValueError):
                    if datetime.fromisoformat(prompt) >= datetime.fromisoformat(last['time']):
                        last = {}
            elif not repeat and not stop['turn_id'] and last.get('announcements'):
                mark_prompt(path)
            reason = stop_reason(stop, record, repeat, last, work_retry_path(path))
            # A stale-question warning can only add to the first Stop block.
            if not repeat:
                reason = '\n\n'.join(filter(None, [reason, stale_questions(record, payload.get('last_assistant_message'))]))
            if not reason:
                from lat_stop_card import recover_cards
                recover_cards(Path(record['workspace']), sid)
        except (OSError, ValueError) as error:
            reason = str(error)
        if reason:
            print(json.dumps(dict(decision='block', reason=reason), ensure_ascii=False))


# Wording in a `NO REPLY:` summary line that asks the user to act (#813): `請…` opening a
# clause, alone or after a "now / next" adverb (elsewhere mid-clause `請你` is mostly a plan, as
# in 審完會請你確認), `告訴我` not yet happened, or waiting on you and not negated.
USER_REQUEST = re.compile(
    r'(?:^|[，。；：！？、,;:!?（(])\s*(?:現在|目前|下一步|接下來|另外|所以|因此|麻煩|也|先)?請(?:你|您|把|核准|回覆|確認|看過|看完|到|在(?!請)|先|有空|用手機)'
    r'|請告訴我|(?<![會已])告訴我'
    r'|(?<!沒有)(?<!沒)(?<!不需要)(?<!不需)(?<!不用)(?<!不必)(?<!無需)(?:等|待)[你您][^，。；,;]{0,6}?(?:看|確認|回覆|回答|答|核准|決定|選|處理|解鎖)')


# The question and masks come from experiment #957.
DECISION_TIMEOUT = 2
DECISION_QUESTION = {
    'type': 'noul',
    'instructions': (
        'The text is a status message (Traditional Chinese or English) from an AI agent to its user. '
        '你 / 您 / 使用者 / you is the user. Is something waiting right now for the user to act or '
        'answer, without an issued question ID being given for it?'
    ),
    'criteria': {
        'true': (
            'Right now the user has to do or answer something: log in, scan, tap, unlock, approve a '
            'request, supply data, choose, confirm, reply, or try something and report back. Also true '
            'if this appears only in one sentence of a longer report, if other work continues meanwhile, '
            'or if it says an unnamed question is still open (e.g. 那一題仍待答, 四題等你回答). Ticket '
            'numbers (#123) and pd request numbers (請求 #14) are not question IDs.'
        ),
        'false': (
            'It waits for agents, advisors, reviewers, tests, timers or other people; or the user will '
            'be asked only later (審完再請你確認, 會請你決定, 好了請你核准); or an advisor merely suggests '
            'asking; or the user already answered; or it is optional; or nothing is needed; or the wait '
            'on the user names an issued question ID (e.g. D149, q9, HEMU-776-CLAUDE, zohona-test-adc).'
        ),
    },
}
WORK_QUESTION = {
    'type': 'noul',
    'instructions': (
        'This is a Traditional Chinese or English status report from an AI agent. '
        'Does the report say work in the agent’s current assignment is still unfinished right now?'
    ),
    'criteria': {
        'true': (
            'At least one part of the current assignment is still running, awaiting a result, '
            'or still needs to be done. Include delegated workers, reviews, tests, builds and '
            'background jobs still running, even if another part is complete or the final line says DONE.'
        ),
        'false': (
            'The current assignment is complete, there is nothing pending, or running work is only '
            'mentioned as completed history. A separately scheduled future batch, optional follow-up, '
            'or unrelated activity does not count. Judge what the report explicitly says, without '
            'assuming unfinished work from a ticket number or a possible next step.'
        ),
    },
}
# Measured against actual DONE reports in #1090.
WORK_THRESHOLD = 0.6
DECISION_PASSWORD_FIELD = r'(?:password|passwd|pwd|密碼|口令|驗證碼|PIN)'
DECISION_TOKEN_FIELD = r'(?:secret|token|api[_ -]?key|金鑰)'
DECISION_FIELD_SEPARATOR = r'["`\']?[ \t]*(?:[:=：＝]|是|為)\s*'
DECISION_QUOTED_VALUE = r'''(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`[^`]*`)'''
DECISION_MASKS = [
    (re.compile(r'-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----.*?(-----END [A-Z0-9 ]*PRIVATE KEY-----|$)', re.S),
     '[MASKED-KEY]'),
    (re.compile(r'(?<![A-Za-z0-9_])(?:sk|pk|rk|ghp|gho|ghs|ghu|github_pat|xox[abprs]|glpat|hf|AIza|AKIA|ya29|eyJ)'
                r'[-_A-Za-z0-9.]{12,}'), '[MASKED-TOKEN]'),
    (re.compile(r'(?i)(bearer[^\S\n]+)[A-Za-z0-9._~+/=-]+'), r'\1[MASKED]'),
    # A labeled, unquoted passphrase can contain spaces. Mask the rest of its clause.
    (re.compile(rf'''(?i)({DECISION_PASSWORD_FIELD}(?:{DECISION_FIELD_SEPARATOR}|[ \t]*(?=["'`])))'''
                rf'(?:{DECISION_QUOTED_VALUE}|[^\r\n，。；、）)]+)'), r'\1[MASKED]'),
    (re.compile(rf'(?i)({DECISION_PASSWORD_FIELD}[ \t]+)'
                r'(?=[!-~]*[0-9!@$%^*_=+?])[!-~]+'), r'\1[MASKED]'),
    (re.compile(rf'(?i)({DECISION_TOKEN_FIELD}(?:{DECISION_FIELD_SEPARATOR}|[ \t]*))'
                rf'{DECISION_QUOTED_VALUE}'), r'\1[MASKED]'),
    (re.compile(rf'(?i)({DECISION_TOKEN_FIELD}{DECISION_FIELD_SEPARATOR})'
                r'[^\s`"\'，。；、）)]+'), r'\1[MASKED]'),
    (re.compile(r'(https?://)[^/\s:@]+:[^/\s@]+@'), r'\1[MASKED]@'),
    (re.compile(r'([?&](?:key|token|k|s|sig|secret|code|auth)=)[^&\s)]+', re.I), r'\1[MASKED]'),
    (re.compile(r'(?<![A-Za-z0-9_/.-])(?=[A-Za-z0-9_-]*\d)(?=[A-Za-z0-9_-]*[a-z])'
                r'(?=[A-Za-z0-9_-]*[A-Z])[A-Za-z0-9_-]{24,}(?![A-Za-z0-9_/.-])'), '[MASKED-TOKEN]'),
    (re.compile(r'(?<![A-Za-z0-9])[0-9a-f]{48,}(?![A-Za-z0-9])', re.I), '[MASKED-HEX]'),
    (re.compile(r'(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+\.[A-Za-z0-9.]+'), '[EMAIL]'),
]


# The wording and the 0.7 threshold come from experiment #1065.
STALE_QUESTION = {
    'type': 'noul',
    'instructions': (
        'An AI agent asked its user the question in <card>, still unanswered. <message> is the agent\'s latest '
        'status report. Does the report show that the card is out of date, so it should be withdrawn or rewritten?'
    ),
    'criteria': {
        'true': (
            'The report shows the asked thing is already done, decided, expired or replaced, the answer was found '
            'another way, an option can no longer be carried out, or it tells the user not to answer the card.'
        ),
        'false': (
            'The report says the card still waits for the user, or is about other work, and nothing in it changes '
            'what the card asks.'
        ),
    },
}


def decision_key():
    config = Path(os.environ.get('XDG_CONFIG_HOME') or Path.home() / '.config')
    path = config / 'lat/openrouter.env'
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK),
                   encoding='utf-8') as stream:
        info = os.fstat(stream.fileno())
        if not stat.S_ISREG(info.st_mode) or stat.S_IMODE(info.st_mode) != 0o600:
            raise PermissionError
        line = stream.read(1024).strip()
    match = re.fullmatch(r'OPENROUTER_API_KEY=([A-Za-z0-9._~+/=-]{1,512})', line)
    if not match:
        raise ValueError
    return match[1]


class NoDecisionRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def request_decision(request, result):
    try:
        opener = urllib.request.build_opener(NoDecisionRedirect)
        with opener.open(request, timeout=DECISION_TIMEOUT) as response:
            if response.status != 200:
                result.put((None, None, 'http_error'))
                return
            data = json.loads(response.read(64 * 1024))
        probability = data['answers']['q']['noul']
        if type(probability) not in (int, float) or not 0 <= probability <= 1:
            raise ValueError
        usage = data.get('usage')
        cost = usage.get('cost') if isinstance(usage, dict) else None
        if type(cost) not in (int, float) or not 0 <= cost < float('inf'):
            cost = None
        result.put((probability, cost, None))
    except urllib.error.HTTPError as error:
        error.close()
        result.put((None, None, 'http_error'))
    except urllib.error.URLError as error:
        reason = 'timeout' if isinstance(error.reason, TimeoutError) else 'network_error'
        result.put((None, None, reason))
    except TimeoutError:
        result.put((None, None, 'timeout'))
    except (OSError, http.client.HTTPException):
        result.put((None, None, 'network_error'))
    except (KeyError, TypeError, ValueError, RecursionError):
        result.put((None, None, 'invalid_response'))


def decision_model():
    """The model the host's settings give this use (hcom-spawn's model_config.py); None when they
    cannot be read, and the check is then left out as without a key."""
    script = Path(__file__).resolve().parents[2] / 'hcom-spawn/scripts/model_config.py'
    try:
        spec = importlib.util.spec_from_file_location('model_config', script)
        config = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(config)
        return config.load().table['uses']['decision-model']['model']
    except (OSError, ValueError, KeyError, ImportError):
        return None


def log_decision(model, probability=None, cost=None, latency_ms=None, fallback=None, **about):
    state = Path(os.environ.get('XDG_STATE_HOME') or Path.home() / '.local/state')
    path = state / 'lat/noreply-decisions.jsonl'
    row = dict(ts=datetime.now(timezone.utc).isoformat().replace('+00:00', 'Z'),
               model=model, probability=probability, cost=cost, latency_ms=latency_ms, **about)
    if fallback:
        row['fallback'] = fallback
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        with path.open('a', encoding='utf-8') as stream:
            stream.write(json.dumps(row) + '\n')
    except OSError:
        pass


def decision_probabilities(jobs):
    """One probability or None per `(question, state builder, log fields)`, all asked at once within
    DECISION_TIMEOUT. The builder gets the masking function, to mask before it cuts anything."""
    model = decision_model()
    try:
        key, fallback = decision_key(), None if model else 'no_model'
    except FileNotFoundError:
        fallback = 'missing_key'
    except (OSError, ValueError):
        fallback = 'invalid_key'
    if fallback:
        for _, _, about in jobs:
            log_decision(model, fallback=fallback, **about)
        return [None] * len(jobs)

    def masked(text):
        text = text.replace(key, '[MASKED]')
        for pattern, replacement in DECISION_MASKS:
            text = pattern.sub(replacement, text)
        return text

    requests = []
    for question, state, _ in jobs:
        data = dict(model=model, state=state(masked), questions={'q': question},
                    provider={'data_collection': 'deny'})
        requests.append(urllib.request.Request(
            'https://openrouter.ai/api/v1/decisions',
            data=json.dumps(data).encode(),
            headers={'Authorization': f'Bearer {key}', 'Content-Type': 'application/json'},
            method='POST',
        ))

    # A socket timeout is per operation. Bound the hook's wait across DNS, connect and reads.
    started = time.monotonic()
    results = []
    for request in requests:
        results.append(Queue(maxsize=1))
        Thread(target=request_decision, args=(request, results[-1]), daemon=True).start()
    found = []
    for result, (_, _, about) in zip(results, jobs):
        try:
            remaining = max(0, DECISION_TIMEOUT - (time.monotonic() - started))
            probability, cost, fallback = result.get(timeout=remaining)
        except Empty:
            probability, cost, fallback = None, None, 'timeout'
        log_decision(model, probability, cost, round((time.monotonic() - started) * 1000), fallback, **about)
        found.append(probability)
    return found


def decision_probability(message):
    return decision_probabilities([(DECISION_QUESTION, lambda masked: masked(message.strip())[-4000:], {})])[0]


# Wording and threshold measured on real cards (#1075): a score from the threshold up sends the card to
# the user without a vote.
HANDS_ON_THRESHOLD = 0.5
HANDS_ON_QUESTION = {
    'type': 'noul',
    'instructions': (
        'The text is a question card (Traditional Chinese or English) that an AI agent wants answered. '
        '你 / 您 / 使用者 / you is the user. Does the card ask the user to report what they saw or heard '
        'when trying something, or to judge the look of a design shown in a demo page or picture?'
    ),
    'criteria': {
        'true': (
            "It asks whether something works or looks right on the user's own device, which visual design "
            'or mock-up to pick or approve, or what bothered them while using it.'
        ),
        'false': (
            'It asks to approve doing work (a ticket, a spec, a fix, a test, a release, a purchase) or to '
            'choose behaviour, rules or technology that the words describe fully, even when a demo link or '
            'later testing is mentioned.'
        ),
    },
}


def hands_on_probability(card):
    """How likely only the user's own trial answers this card, or None when the model gave no score."""
    asked = card.split('\n【詳細資訊】')[0]
    return decision_probabilities(
        [(HANDS_ON_QUESTION, lambda masked: masked(asked)[:2000], {'kind': 'hands-on'})])[0]


def stale_state(card, message):
    """The card's title and options with the report, as the model reads them."""
    lines = '\n'.join(line for line in card.splitlines() if re.match(r'## |- |[A-Z]\. ', line))
    return lambda masked: (f'<card>\n{masked(lines)[:900]}\n</card>\n'
                           f'<message>\n{masked(message)[-2500:]}\n</message>')


def stale_questions(record, message):
    """Name the waiting questions this report seems to have overtaken, or None. It only warns (#1065)."""
    if not isinstance(message, str) or not message.strip():
        return None
    try:
        import lat_ask
        workspace, waiting, jobs = Path(record['workspace']), {}, []
        for key, data in lat_ask.with_user(workspace, record['session_id']).items():
            card = re.search(r'^## Card\n\n    (.+)$', lat_ask.decision(workspace, key).read_text(), re.M)
            if card:
                waiting[key] = data
                jobs.append((STALE_QUESTION, stale_state(json.loads(card[1]), message),
                             dict(check='stale-question', question=key)))
        scores = decision_probabilities(jobs) if jobs else []
    except Exception as error:  # noqa: BLE001 - a warning never holds the turn by failing
        print(f'LAT stale question check skipped: {error}', file=sys.stderr)
        return None
    stale = {key: waiting[key] for key, score in zip(waiting, scores) if score is not None and score >= 0.7}
    if stale:
        return ('This report may have overtaken these questions:\n' + question_list(stale) + '\nFor each, withdraw it ('
                + withdraw_command(record['client']) + '), withdraw it and ask a new version, or say in the reply why '
                'the user still has to answer it.')


def pending_questions(record):
    from lat_ask import fields, open_questions
    workspace = Path(record['workspace'])
    current = open_questions(workspace, record['session_id'])
    for path in (workspace / '.lat/v2/decisions').glob('*.md'):
        data = fields(path.read_text())
        if data.get('status') == 'pending' and data.get('session') == record['session_id']:
            current.setdefault(path.stem, data)
    return current


HELP_ASK_HINT = ('Publish a question with L ask (--category help --tried TEXT with outcome options, '
                 '--action-only for a plain action, or --free-text for a typed value)')


def announcement(data):
    return {'version': data.get('version'), 'reopened_at': data.get('reopened-at')}


def was_announced(record, key, data):
    saved = record.get('announced', {}).get(key)
    return bool(saved) and (saved == announcement(data)
                            or 'reopened-at' not in data and saved == data.get('version'))


def consensus_version(data):
    from lat_consensus import is_spec
    receipt = re.fullmatch(r'(v[1-9][0-9]*) [0-9a-f]{64}', data.get('consensus', ''))
    return receipt[1] if is_spec(data) and receipt else None


def decide_hint(questions):
    from lat_consensus import is_spec
    versions = {key: consensus_version(data) for key, data in questions.items()}
    if missing := next((key for key, data in questions.items() if is_spec(data) and not versions[key]), None):
        return f'Run consensus --spec FILE --decisions DIR --decision-id {missing} before announcing it.'
    version = next((version for version in versions.values() if version), None)
    if len(set(versions.values()) - {None}) > 1:
        first = next(key for key, value in versions.items() if value == version)
        questions = {first: questions[first]}
    ending = 'DECIDE: ' + ', '.join(f"{key} {data['version']}" for key, data in questions.items()
                                  if versions[key] in (None, version))
    if version:
        return ('Use the lines below to announce the questions, then announce any remaining questions '
                f'in a later reply. Keep only the consensus version shown here.\n共識 {version}\n{ending}')
    return f'Use the following last line to announce the questions waiting for the user.\n{ending}'


def waiting_hint(questions):
    return 'NO REPLY: 等待 ' + '、'.join(questions)


def question_blocks(record, waiting, internal):
    if fresh := {key: data for key, data in waiting.items() if not was_announced(record, key, data)}:
        return decide_hint(fresh)
    if waiting:
        return f'Use {waiting_hint(waiting)} while the user still has to answer.'
    if internal:
        return f'Use {waiting_hint(internal)} while advisor votes or submitted answers are still being processed.'


def named_revisions(summary, key):
    return re.findall(rf'(?<![\w.-]){re.escape(key)}(?![\w-]|\.\w)(?:[ \t]+(r\d+))?', summary, re.ASCII)


def internal_question(data):
    from lat_ask import voting
    return voting(data) or 'submitted' in data


def unannounced(summary, record, message, waiting, internal):
    named = []
    for key, data in waiting.items():
        matches = named_revisions(summary, key)
        if not matches:
            continue
        if not was_announced(record, key, data):
            return question_blocks(record, waiting, {})
        if any(rev and rev != data.get('version') for rev in matches):
            return f'Use the current question ID in {waiting_hint([key])}.'
        named.append(key)
    if named:
        return None
    if not USER_REQUEST.search(summary) and any(named_revisions(summary, key) for key in internal):
        return None
    probability = decision_probability(message)
    asks_user = USER_REQUEST.search(summary) if probability is None else probability >= 0.5
    if asks_user:
        if announced := [key for key, data in waiting.items() if was_announced(record, key, data)]:
            return f'Name the pending question ID on the last line. Use {waiting_hint(announced)}.'
        if waiting:
            return question_blocks(record, waiting, {})
        return (f'{HELP_ASK_HINT}, then use '
                'DECIDE: <ID> r<N>.')


WORK_RETRY_HINT = ('If work remains, register a wait or alarm and end with NO REPLY: <status>. '
                   'If all work is finished, send DONE: <result> again.')


def work_retry_path(path):
    return path.parents[1] / 'work-retries' / path.name


def prompt_path(path):
    return path.parents[1] / 'stop-boundaries' / path.name


def mark_prompt(path):
    with suppress(OSError):
        write(prompt_path(path), datetime.now(timezone.utc).isoformat())


def done_decision_check(message, repeat, turn_id, retry_path):
    previous = read_stop_state(retry_path)
    if discard_stop_state(retry_path) and previous == {'turn_id': turn_id}:
        return None

    def state(masked):
        return masked(message.strip())[-4000:]

    jobs = [(WORK_QUESTION, state, {'check': 'unfinished-work'})]
    if not repeat:
        jobs.append((DECISION_QUESTION, state, {}))
    work, *user = decision_probabilities(jobs)
    if user and user[0] is not None and user[0] >= 0.7:
        return f'{HELP_ASK_HINT} and end this turn with DECIDE: <ID> r<N>.'
    if work is not None and work >= WORK_THRESHOLD:
        with suppress(OSError):
            write(retry_path, {'turn_id': turn_id})
            return WORK_RETRY_HINT


# The user reads every controller reply, whoever triggered the turn (retro #111: English narration in
# 12 sessions). Same measure as the board's isEnglish (board/src/lib/board/translate.ts), applied to the
# text above the label line.
REPLY_CODE = re.compile(r'^```.*?^```[^\n]*$|``[^\n]+?``|`[^`\n]+`|\bhttps?://\S+|\S*/\S*', re.M | re.S)
REPLY_CJK = re.compile('[\u3000-\u303f\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff\uff00-\uffef]')


def english_reply(message):
    """Why a controller's English reply is sent back, or None. Only an active LAT controller reaches this."""
    body = '\n'.join(line for line in message.rstrip().splitlines()[:-1]  # label lines have their own check
                     if not re.match(r'(?:DONE|DECIDE|NO REPLY):', line))
    prose = REPLY_CODE.sub(' ', body)
    words = len(re.findall(r'(?<![\w-])[A-Za-z]{2,}(?![\w-])', prose))  # test_names and kebab-ids are not prose
    if words >= 3 and len(REPLY_CJK.findall(prose)) <= words / 2:
        return ('Rewrite this reply in Traditional Chinese: the user reads every controller reply, whoever '
                'triggered the turn. Keep code, paths, IDs and the label word (DONE, DECIDE, NO REPLY) as they are.')


def stop_reason(stop, record, repeat, last, retry_path):
    message = stop['message']
    lines = message.rstrip().splitlines() if isinstance(message, str) else []
    tag, separator, summary = lines[-1].partition(':') if lines else ('', '', '')
    if tag != 'DONE':
        discard_stop_state(retry_path)
    if not separator or tag not in ('DONE', 'DECIDE', 'NO REPLY'):
        return 'End the last nonblank line with a labeled report (DONE:, DECIDE: <ID> r<N>, or NO REPLY:).'
    state = Path(record['workspace']) / '.lat/v2'
    if tag == 'DECIDE':
        reason = check_questions(state, record, summary, repeat, message, stop, last)
    else:
        pending = pending_questions(record)
        internal = {key: data for key, data in pending.items() if internal_question(data)}
        waiting = {key: data for key, data in pending.items() if key not in internal}
        active = active_wait(state, record, pending)
        if tag == 'NO REPLY':
            if not (active or internal or any(was_announced(record, key, data) for key, data in waiting.items())):
                return (question_blocks(record, waiting, internal)
                        or 'Declare an active agent or decision wait or a future alarm before NO REPLY:.')
            reason = unannounced(summary, record, message, waiting, internal)
        else:
            if reason := question_blocks(record, waiting, internal):
                return reason
            if active:
                return 'An active wait is registered. End with NO REPLY: <status>.'
            with delivery(record) as reason:
                if reason:
                    return reason
            reason = done_decision_check(message, repeat, stop['turn_id'], retry_path)
    if reason:
        return reason
    if tag in ('DECIDE', 'DONE') and not repeat:
        from lat_duty import duty_path
        if not duty_path(record['session_id']).is_file():
            return (f"Register the board duty with session duty --client {record['client']} "
                    f"--workspace {shlex.quote(record['workspace'])} --text TEXT --expected RESULT")
    if not repeat and (reason := english_reply(message)):
        return reason


def check_questions(state, record, summary, repeat, message, stop, last):
    from lat_ask import fields, owns
    from lat_consensus import is_spec
    sid, workspace = record['session_id'], Path(record['workspace'])
    seen = set(record.get('sent', [])) | record.get('announced', {}).keys()
    candidates, duplicates, internal = {}, {}, {}
    open_cards = pending_questions(record)
    for item in re.split(r'[,，、]', summary):
        pair = re.fullmatch(r'([A-Za-z0-9_.-]+)[ \t]+(r[0-9]+)', item.strip())
        if not pair:
            return ('Publish a question with L ask, then list only the newly asked IDs with their revisions, '
                    'e.g. DECIDE: D1 r1, D2 r2.')
        identifier, revision = pair.groups()
        ask = sys.modules.get('lat_ask')
        path = ask.decision(workspace, identifier) if ask else state.parent / 'decisions' / f'{identifier}.md'
        if not path.exists():
            path = state / 'decisions' / f'{identifier}.md'
        try:
            header = path.read_text().split('\n## ', 1)[0]
        except FileNotFoundError:
            header = ''
        data = fields(header)
        if data.get('status') != 'pending' or data.get('version') != revision or not owns(sid, data):
            return f'Check {identifier} {revision} against this session’s pending records in {path.parent}.'
        if internal_question(open_cards.get(identifier, {}) | data):
            internal[identifier] = data
        elif was_announced(record, identifier, data):
            duplicates[identifier] = data
        else:
            candidates[identifier] = (data, path, header)
    if duplicates or internal:
        if candidates:
            return decide_hint({key: data for key, (data, _, _) in candidates.items()})
        if (repeat and not internal and duplicates and stop['turn_id'] == last.get('turn_id')
                and last.get('announcements') == {key: announcement(data) for key, data in duplicates.items()}):
            stop['already_reported'] = True
            return None
        return question_blocks(record, duplicates, internal)
    for identifier, (data, path, header) in candidates.items():
        if data.get('kind') == 'help' and not data.get('tried', '').strip():
            return f'Add - tried: <steps and result> to {identifier} before asking for help.'
        if is_spec(data):
            receipts = re.findall(r'^- consensus:.*$', header, re.M | re.I)
            version = consensus_version(data)
            if len(receipts) != 1 or not version:
                return f'Run consensus --spec FILE --decisions {path.parent} --decision-id {identifier}.'
            if set(re.findall(r'共識 (v[1-9][0-9]*)(?![0-9A-Za-z_])', message)) != {version}:
                return decide_hint({key: value for key, (value, _, _) in candidates.items()})
        if preauth := sys.modules.get('lat_preauth'):
            sent = identifier in seen or bool(ask and ask.sent(workspace, sid, identifier))
            block, warning = preauth.recheck(path, workspace, sid, sent)
            if block and not repeat:
                return block
            if block:
                print(block, file=sys.stderr)
            if warning:
                print(warning, file=sys.stderr)
    stop['announcements'] = {key: announcement(data) for key, (data, _, _) in candidates.items()}


def active_wait(state, record, questions):
    path = state / 'watch/waits' / f"{record['client']}-{record['session_id']}.json"
    try:
        wait = json.loads(path.read_text())
    except (FileNotFoundError, ValueError):
        wait = None
    if (not isinstance(wait, dict) or wait.get('active') is not True
            or wait.get('ledger', record['ledger']) != record['ledger']):
        return False
    now = time.time()
    if wait.get('kind') == 'alarm':
        from lat_watch import process_start
        due = wait.get('due_at')
        return (isinstance(due, (int, float)) and due > now
                and not (wait.get('file') and Path(wait['file']).exists())
                and not ('pid' in wait and (wait.get('start') is None or process_start(wait['pid']) != wait['start'])))
    from lat_watch import bind_owner, decisions, extend_wait, release, roster
    root = state / 'watch'
    owner = record['agent']
    if 'cursor' in wait and any(entry.get('kind') == 'agent' for entry in wait.get('targets', [])):
        try:
            agents = roster(timeout=1)
            bind_owner(agents, record)
            if owner in agents and release(wait, agents, owner, root, now, timeout=1):
                return False
        except (OSError, ValueError) as error:
            print(f'LAT wait status refresh skipped: {error}', file=sys.stderr)
        if now >= wait.get('deadline', float('inf')) and not extend_wait(root, owner, wait, now):
            return False
    for entry in wait.get('targets') or [wait]:
        kind, target = entry.get('kind'), entry.get('target')
        if not isinstance(target, str) or not target.strip():
            continue
        if kind == 'agent':
            deadline = wait.get('deadline') if target == wait.get('target') else None
            if (not isinstance(deadline, (int, float)) or now < deadline
                    or extend_wait(root, owner, wait, now)):
                return True
        if kind == 'decision':
            data = questions.get(target)
            if data is None:
                data = decisions(root).get(target, {})
            if data.get('status') == 'pending' and 'submitted' not in data:
                return True
    return False


def lat_handler(handler):
    if handler.get('type') != 'command':
        return False
    try:
        words = shlex.split(handler.get('command', ''))
    except ValueError:
        return False
    if len(words) < 6 or words[:4] != ['uv', 'run', '--no-project', 'python']:
        return False
    name, action = Path(words[4]).name, words[5:]
    if action[-2:] in (['--client', 'claude'], ['--client', 'codex']):
        action = action[:-2]
    # `install` takes over the hook an earlier LAT left in the client's settings; left beside the
    # router it would fail on every event once that version is uninstalled.
    return (name in ('lat-session.py', 'codex-lat-session.py') and action == ['hook']
            or name == 'lat.py' and action == ['session', 'hook'])


def install(args):
    from lat_autostart import QUESTION_TOOLS

    if args.client == 'agy':
        raise ValueError('Install agy hooks with host-guard/scripts/agy-hook.py install')
    path = (args.codex_home / 'hooks.json' if args.client == 'codex'
            else args.claude_settings).expanduser()
    original = path.read_bytes() if path.exists() else None
    config = json.loads(original) if original is not None else {}
    hooks = config.setdefault('hooks', {})
    command = shlex.join(['uv', 'run', '--no-project', 'python', str(Path(__file__).resolve().with_name("lat.py")),
                          'session', 'hook', '--client', args.client])
    for event, matcher in EVENTS.items():
        previous = None
        if event == 'PreToolUse':
            previous = 'Bash'
        if event == 'PostToolUse':
            previous = matcher
            matcher += '|' + QUESTION_TOOLS[args.client]
        groups = hooks.setdefault(event, [])
        owned = [(g, h) for g in groups for h in g['hooks'] if lat_handler(h)]
        if len(owned) > 1:
            raise ValueError(f'Remove duplicate LAT handlers from {event} in {path} and retry')
        if owned:
            group, handler = owned[0]
            if previous and group.get('matcher') == previous:
                # Widen only LAT's matcher, preserving any other handlers on the original one.
                if len(group['hooks']) > 1:
                    group['hooks'].remove(handler)
                    group = dict(matcher=matcher, hooks=[handler])
                    groups.append(group)
                group['matcher'] = matcher
            if group.get('matcher') != matcher:
                raise ValueError(f'Check the LAT matcher for {event} in {path} and retry')
            handler['command'] = command
        else:
            group = dict(hooks=[dict(type='command', command=command)])
            if matcher:
                group['matcher'] = matcher
            groups.append(group)
    if (path.read_bytes() if path.exists() else None) != original:
        raise ValueError(f'{path} changed during setup. Inspect it and retry')
    if original is None or config != json.loads(original):
        write(path, config)
    print(f'Check the router in /hooks after restarting {args.client}')


def register(groups):
    actions = groups.add_parser('session', help='activate, deactivate, hook, install').add_subparsers(
        dest='action', required=True)
    start = actions.add_parser('activate', help='Enable LAT 2 for the current client session')
    project = actions.add_parser('setup-project', help='Write missing project settings without activating LAT')
    project.add_argument('--workspace', type=Path, default=Path.cwd())
    start.add_argument('--workspace', type=Path, default=Path.cwd())
    start.add_argument('--integration-branch')
    start.add_argument('--duty-text')
    start.add_argument('--duty-expected')
    duty = actions.add_parser('duty', help='Update the active controller’s board duty')
    duty.add_argument('--workspace', type=Path, default=Path.cwd())
    duty.add_argument('--text', required=True)
    duty.add_argument('--expected', required=True)
    stop = actions.add_parser('deactivate', help='End this activation')
    stop.add_argument('--force-unfinished', action='store_true')
    stop.add_argument('--reason')
    actions.add_parser('hook', help='Route a client hook payload from stdin')
    setup = actions.add_parser('install', help='Register the router in the client hooks')
    setup.add_argument('--codex-home', type=Path, default=os.environ.get('CODEX_HOME', '~/.codex'))
    setup.add_argument('--claude-settings', type=Path, default='~/.claude/settings.json')
    for action in actions.choices.values():
        action.add_argument('--client', choices=CLIENTS, default='codex')
        action.set_defaults(func=session)
