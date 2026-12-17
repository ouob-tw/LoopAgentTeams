"""Harvest preauth `ask` episodes and their outcomes from local history. Read-only on sources.

Writes one mode-0600 JSONL file of episodes. Raw reasons stay local; `redact` makes the
outbound text. Prints only counts.

    uv run --no-project python harvest.py OUT.jsonl [--lat-root DIR] [--home DIR]
"""
import argparse
from collections import Counter
from datetime import datetime, timedelta, timezone
import json
import os
from pathlib import Path
import re
import subprocess
from zoneinfo import ZoneInfo

TAIPEI = ZoneInfo('Asia/Taipei')
PREAUTH = re.compile(r'lat-preauth(?:\.py)?\S*\s+(check|do|record|grant)\b')
VERDICT = re.compile(r'^(?:.*?check did not allow [a-z-]+, so the command was not run: )?(ask|allow) ([a-z][a-z-]*)(?: (.*?))? — (reasons|basis): (.*)$', re.M)
FIX = re.compile(r'^Fix: (.*)$', re.M)
BRANCH_ARG = re.compile(r'--branch[ =](\S+)')
QUESTION_ARG = re.compile(r'--question[ =](\S+)')
SHELL_TOOLS = {'Bash', 'exec_command', 'exec', 'shell_command', 'functions.exec', 'shell'}
# Same order and wording as lat-preauth.py `evaluate`; first match wins.
KIND_PATTERNS = (
    ('always-ask', r'^always ask: |is not in a Git repository'),
    ('error', r'^unknown action |^--branch is required|^cannot resolve the version|'
              r'^cannot list the commits|^global layer|^project layer|\.toml'),
    ('unset', r'^no layer sets '),
    ('allow-false', r'\.allow=false from '),
)
EPISODE_GAP = timedelta(hours=6)    # an ask this long after the last one starts a new episode
USER_WINDOW = timedelta(hours=24)   # a decision answered this long after an ask can belong to it


def reason_kind(reason):
    for kind, pattern in KIND_PATTERNS:
        if re.search(pattern, reason):
            return kind
    return 'condition'


def stamp(value):
    if not value:
        return None
    try:
        moment = datetime.fromisoformat(value.replace('Z', '+00:00'))
    except ValueError:
        return None
    return (moment if moment.tzinfo else moment.replace(tzinfo=TAIPEI)).astimezone(timezone.utc)


def text_of(content):
    if isinstance(content, list):
        return '\n'.join(t.get('text', '') for t in content if isinstance(t, dict))
    return content if isinstance(content, str) else ''


def command_of(item):
    raw = item.get('input', item.get('arguments', ''))
    if isinstance(raw, str) and raw.startswith('{'):
        try:
            raw = json.loads(raw)
        except ValueError:
            pass
    if isinstance(raw, dict):
        raw = raw.get('command', raw.get('cmd', ''))
    if isinstance(raw, list):
        raw = ' '.join(map(str, raw))
    return raw if isinstance(raw, str) else ''


def session_of(path):
    """Claude sub-agent files belong to their parent session; Codex ids end the file name."""
    if path.parent.name == 'subagents':
        return path.parent.parent.name
    match = re.search(r'([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$', path.stem)
    return match[1] if match else path.stem


def preauth_calls(path):
    """Yield (time, subcommand, command, output) for each preauth call with a result."""
    pending = {}
    with path.open('rb') as stream:
        for line in stream:
            if b'lat-preauth' not in line and not pending:
                continue
            if not any(k in line for k in (b'tool_use', b'tool_result', b'function_call')):
                continue
            try:
                event = json.loads(line)
            except ValueError:
                continue
            when = stamp(event.get('timestamp'))
            if event.get('type') == 'response_item':
                items = [event.get('payload', {})]
            else:
                items = (event.get('message') or {}).get('content', [])
            for item in items if isinstance(items, list) else []:
                if not isinstance(item, dict):
                    continue
                kind = item.get('type')
                if kind in ('tool_use', 'function_call', 'custom_tool_call'):
                    if item.get('name') not in SHELL_TOOLS:
                        continue
                    cmd = command_of(item)
                    match = PREAUTH.search(cmd)
                    if match:
                        pending[item.get('id') or item.get('call_id')] = (match[1], cmd)
                elif kind in ('tool_result', 'function_call_output', 'custom_tool_call_output'):
                    pair = pending.pop(item.get('tool_use_id') or item.get('call_id'), None)
                    if pair:
                        out = text_of(item.get('content', item.get('output', '')))
                        if out.startswith('{') and '"output"' in out[:20]:
                            try:
                                out = json.loads(out).get('output', out)
                            except ValueError:
                                pass
                        yield when, pair[0], pair[1], out


def verdicts(output):
    """Each verdict in the output as a dict: verdict, action, target, reasons, kinds, fixes."""
    found = []
    text = output.strip()
    if text.startswith('{') and '"verdict"' in text:
        try:
            data = json.loads(text)
            found.append(dict(verdict=data['verdict'], action=data['action'],
                              target=data.get('target', ''), reasons=data.get('reasons', []),
                              kinds=data.get('reason_kinds') or
                              [reason_kind(r) for r in data.get('reasons', [])],
                              fixes=data.get('fixes', [])))
            return found
        except (ValueError, KeyError):
            pass
    fixes = FIX.findall(output)
    for verdict, action, target, _, rest in VERDICT.findall(output):
        reasons = [rest] if verdict == 'ask' else []
        found.append(dict(verdict=verdict, action=action, target=target or '',
                          reasons=reasons, kinds=[reason_kind(r) for r in reasons],
                          fixes=fixes if verdict == 'ask' else []))
    return found


def events_from(files):
    for path in files:
        session = session_of(path)
        client = 'codex' if '.codex' in path.parts else 'claude'
        for when, sub, cmd, out in preauth_calls(path):
            if when is None:
                continue
            branch = BRANCH_ARG.search(cmd)
            question = QUESTION_ARG.search(cmd)
            for v in verdicts(out):
                yield dict(session=session, client=client, at=when, sub=sub,
                           branch=branch[1].strip('\'"') if branch else None,
                           question=question[1].strip('\'"') if question else None, **v)
            if sub == 'grant':
                yield dict(session=session, client=client, at=when, sub=sub, verdict='grant',
                           action=None, target='', reasons=[], kinds=[], fixes=[])


def decisions(root):
    """Decision records raised from a preauth ask: session, action, answer time and choice."""
    found = []
    for path in sorted((root / 'decisions').glob('*.md')):
        try:
            text = path.read_text()
        except (OSError, UnicodeDecodeError):
            continue
        header = text.split('\n## ', 1)[0]
        fields = dict(re.findall(r'^- ([a-z -]+): (.+)$', header, re.M))
        ask = re.match(r'ask ([a-z-]+)', fields.get('preauth', ''))
        action = (ask[1] if ask else (fields.get('action') or '').split(' ')[0]) or None
        answers = re.findall(r'^## 答覆（r\d+，(?:面板|聊天)，([^）\n]+)）\n(.*?)(?=^## |\Z)',
                             text, re.M | re.S)
        when = stamp(answers[-1][0]) if answers else None
        choice = re.search(r'^- 答覆：([A-Z])(?=\. |$)', answers[-1][1], re.M) if answers else None
        recommended = re.search(r'([A-Z])\.? [^/／\n]*（建議）', fields.get('options', ''))
        found.append(dict(id=f'{root.parent.name}/{path.stem}', session=fields.get('session'), action=action,
                          from_preauth=bool(ask) or 'preauth' in fields.get('advisor', ''),
                          advisor=fields.get('advisor', ''), status=fields.get('status'),
                          answered=when, choice=choice[1] if choice else None,
                          recommended=recommended[1] if recommended else None))
    return found


def manual_records(root):
    found = []
    for path in sorted((root / 'preauth-records').glob('*.jsonl')):
        if path.stem.endswith('no-recipient'):
            continue
        session = re.sub(r'-r\d+$', '', path.stem)
        for line in path.read_text().splitlines():
            try:
                row = json.loads(line)
            except ValueError:
                continue
            if row.get('kind') == 'manual' and row.get('question'):
                found.append(dict(session=session, action=row.get('action'),
                                  at=stamp(row.get('at')), question=row['question']))
    return found


def episodes(events, decision_rows, manual_rows):
    """Group asks per (session, action) and label each group with what ended it."""
    by_key = {}
    for e in sorted(events, key=lambda e: e['at']):
        by_key.setdefault(e['session'], []).append(e)
    out = []
    for session, rows in by_key.items():
        open_by_action = {}
        for e in rows:
            action = e['action']
            if e['verdict'] == 'grant':
                for ep in open_by_action.values():
                    ep['grant_between'] = True
                continue
            ep = open_by_action.get(action)
            if e['verdict'] == 'ask':
                if ep and e['at'] - ep['last_at'] > EPISODE_GAP:
                    out.append(ep)
                    ep = None
                if ep is None:
                    ep = open_by_action[action] = dict(
                        session=session, client=e['client'], action=action, target=e['target'],
                        branch=e['branch'], first_at=e['at'], last_at=e['at'],
                        reasons=e['reasons'], kinds=e['kinds'], fixes=e['fixes'],
                        later_reasons=[], checks=0, end=None, end_at=None, grant_between=False)
                ep['checks'] += 1
                ep['last_at'] = e['at']
                if e['reasons'] != ep['reasons'] and e['reasons'] not in ep['later_reasons']:
                    ep['later_reasons'].append(e['reasons'])
            elif e['verdict'] == 'allow' and ep:
                ep['end'], ep['end_at'] = ('allow-' + e['sub']), e['at']
                ep['end_question'] = e['question']
                out.append(open_by_action.pop(action))
        out.extend(open_by_action.values())
    for ep in out:
        ep['outcome'], ep['user_evidence'] = outcome(ep, decision_rows, manual_rows)
    return out


def outcome(ep, decision_rows, manual_rows):
    """agent: ended by an allow with no user act in between; user: a decision, manual record or
    grant ties the user to it; open: nothing ended it (dropped, or asked in chat unrecorded)."""
    start = ep['first_at']
    stop = (ep['end_at'] or ep['last_at']) + USER_WINDOW
    for d in decision_rows:
        if (d['session'] == ep['session'] and d['action'] == ep['action'] and d['answered']
                and start <= d['answered'] <= stop):
            return 'user', dict(decision=d['id'], choice=d['choice'], linked=d['from_preauth'],
                                recommended=d['recommended'], status=d['status'])
    for m in manual_rows:
        if m['session'] == ep['session'] and m['action'] == ep['action'] and m['at'] \
                and start <= m['at'] <= stop:
            return 'user', by_question(m['question'], ep, decision_rows)
    if ep.get('end_question'):
        return 'user', by_question(ep['end_question'], ep, decision_rows)
    if ep['grant_between']:
        return 'user', dict(grant=True, linked=False)
    if ep['end']:
        return 'agent', None
    return 'open', None


def by_question(question, ep, decision_rows):
    """The user evidence for a manual record naming a decision: its answer when the decision
    with that ID is found (same session first, then any project of that ID)."""
    named = [d for d in decision_rows if d['id'].rsplit('/', 1)[-1] == question]
    found = next((d for d in named if d['session'] == ep['session']), None) or \
        (named[0] if len(named) == 1 else None)
    if not found:
        return dict(question=question, linked=True)
    return dict(question=question, decision=found['id'], choice=found['choice'], linked=True,
                recommended=found['recommended'], status=found['status'])


def lat_roots(home):
    return sorted(p for pattern in ('*/.lat', '*/*/.lat') for p in home.glob(pattern)
                  if (p / 'decisions').is_dir() or (p / 'preauth-records').is_dir())


def transcript_files(home):
    """Only files that mention lat-preauth; rg narrows 13 GB to a few hundred files."""
    roots = [str(home / base) for base in ('.claude/projects', '.codex/sessions')
             if (home / base).exists()]
    if not roots:
        return []
    found = subprocess.run(['rg', '-l', '--no-messages', '-F', 'lat-preauth', '-g', '*.jsonl',
                            *roots], capture_output=True, text=True).stdout
    return sorted(Path(line) for line in found.splitlines())


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('out', type=Path)
    parser.add_argument('--lat-root', type=Path, action='append',
                        help='a project .lat folder; default: every ~/*/.lat and ~/*/*/.lat')
    parser.add_argument('--home', type=Path, default=Path.home())
    args = parser.parse_args()
    roots = args.lat_root or lat_roots(args.home)
    events = list(events_from(transcript_files(args.home)))
    rows = episodes(events, [d for r in roots for d in decisions(r)],
                    [m for r in roots for m in manual_records(r)])
    os.umask(0o077)
    with args.out.open('w') as file:
        for i, ep in enumerate(sorted(rows, key=lambda r: r['first_at'])):
            ep = {k: (v.isoformat() if isinstance(v, datetime) else v) for k, v in ep.items()}
            print(json.dumps(dict(id=f'ep{i:04d}', **ep), ensure_ascii=False), file=file)
    os.chmod(args.out, 0o600)
    print('events', len(events), 'asks', sum(e['verdict'] == 'ask' for e in events),
          'episodes', len(rows))
    print('outcomes', dict(Counter(r['outcome'] for r in rows)))


if __name__ == '__main__':
    main()
