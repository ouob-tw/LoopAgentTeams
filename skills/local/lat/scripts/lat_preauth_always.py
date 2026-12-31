"""The user's standing yes to one repeated action: 「以後都自動同意」 (ouob-tw/LoopAgentTeams-work#1071).

`always` in an action's project-layer table lists entries: the branch or deploy target, the reason
kinds the card showed, the question the user answered, and when it was closed. Only `preauth do`
writes one, from the user's own answer to that question; the board closes it.

A project with [branch_targets] keeps them in the branch's own table instead: each entry names its
action, and for a deploy the site. Read, an entry carries its branch either way."""
from datetime import timedelta
import json
from pathlib import Path
import re

import lat_preauth as preauth

ACTIONS = (*preauth.BRANCH_ACTIONS, *preauth.DEPLOY_ACTIONS, preauth.DEPLOY)
NEEDED, DAYS = 3, 30
# What a standing yes may let through, in the card's words. Every other kind keeps asking.
KINDS = {'unset': '沒有預先授權設定', 'allow-false': '設定寫明要問', 'branch-list': '分支不在允許清單',
         'missing-record': '審查或驗收紀錄不齊', 'no-ticket': '提交沒有本專案的票號'}
NEVER = '這次有不能長期放過的項目（例如測試或驗收失敗、未處理的問題，或無法確認這次部署包含哪些提交）'
ACTION_WORDS = {'merge': '合併到', 'push': '推送', 'deploy-test': '部署測試站', 'deploy-preview': '部署預覽站',
                'deploy-prod': '部署正式站', 'deploy': '部署'}
# The user's own channels, the board's voice assistant included: the user speaks each answer. The
# other services answer through an agent (ANSWER_SOURCES in the panel).
OWN_CHANNELS = ('面板', '聊天', '看板語音')
PHRASE = r'不要再問(?:我)?(?:了)?\s*[。.！!]?'
FIELDS = {'branch': str, 'target': str, 'kinds': list, 'source': str, 'at': str, 'over': list,
          'closed_at': str}
PLACE = ('branch', 'target', 'site')


def problems(entries, where):
    if not isinstance(entries, list):
        return [f'{where}: `always` must be a list']
    found = []
    for entry in entries:
        if not isinstance(entry, dict) or ('branch' in entry) == ('target' in entry) or malformed(entry, FIELDS):
            found.append(f'{where}: an `always` entry takes one of branch and target, plus kinds (of '
                         f'{", ".join(KINDS)}), source and at')
    return found


def malformed(entry, fields):
    return (any(type(value) is not fields.get(key) for key, value in entry.items())
            or not {'kinds', 'source', 'at'} <= entry.keys()
            or not all(isinstance(kind, str) and kind in KINDS for kind in entry['kinds'])
            or any(layer not in ('project', 'global') for layer in entry.get('over', []))
            or any(preauth.parse_time(entry[key]) is None for key in ('at', 'closed_at') if key in entry))


def branch_problems(entries, where):
    """Problems with the `always` of one [branch_targets.<branch>]."""
    fields = {**{key: kind for key, kind in FIELDS.items() if key not in (*PLACE, 'over')}, 'action': str, 'site': str}
    if not isinstance(entries, list):
        return [f'{where}: `always` must be a list']
    return [f'{where}: an `always` entry takes action (merge, push or deploy), site for a deploy only, kinds (of '
            f'{", ".join(KINDS)}), source and at' for entry in entries
            if not isinstance(entry, dict) or entry.get('action') not in list(preauth.SWITCHES)
            or ('site' in entry) != (entry['action'] == preauth.DEPLOY) or malformed(entry, fields)]


def place(action, branch, target):
    """The part of an entry that says where it applies; the target of `deploy` is a site."""
    if action == preauth.DEPLOY:
        return {'branch': branch, 'site': target or ''}
    return {'branch': branch} if action in preauth.BRANCH_ACTIONS else {'target': target or ''}


def at_place(entries, where):
    return next((entry for entry in entries if where.items() <= entry.items()), None)


def listed(layers, action, branch=None):
    if preauth.branch_targets(layers) is not None and action in preauth.SWITCHES:
        row = preauth.section(layers[0], ('branch_targets', branch or '')) or {}
        return [dict(entry, branch=branch) for entry in row.get('always', []) if entry['action'] == action]
    section = preauth.section(layers[0], ('actions', action)) if layers[0].present else None
    return (section or {}).get('always', [])


def current_target(layers, action, branch=None):
    if action == preauth.DEPLOY:
        return (preauth.section(layers[0], ('branch_targets', branch or '')) or {}).get('site', '')
    return preauth.deploy_target(preauth.action_settings(layers, action)) or ''


def always_asks(layers, action, branch):
    """Whether a push to this branch releases, which no standing yes of a project with [branch_targets]
    covers: the user confirms each one."""
    return (action == 'push' and bool(branch) and preauth.branch_targets(layers) is not None
            and preauth.releases(Path(layers[0].location).parent.parent, branch))


def in_force(layers, action, branch, site=None):
    """The open entry for this action here. It lets through only the reasons it `covers`. A hotfix may go to
    a `site` that is not its branch's own."""
    if action not in ACTIONS:
        return None
    entry = at_place(listed(layers, action, branch),
                     place(action, branch, site or current_target(layers, action, branch)))
    return entry if entry and 'closed_at' not in entry and not always_asks(layers, action, branch) else None


def covers(entry, kind, layer=None):
    """Whether the card behind the entry showed this kind of reason and, for a setting that says to ask,
    that layer's. An entry of a branch (it names its `action`) answers to that branch's one switch."""
    return kind in entry['kinds'] and (kind != 'allow-false' or 'action' in entry or layer in entry.get('over', []))


def in_effect(layers, action, entry):
    """Whether the entry gives the permission under the present settings."""
    if preauth.branch_targets(layers) is not None and action in preauth.SWITCHES:
        if always_asks(layers, action, entry['branch']):
            return False
        allow = preauth.branch_settings(layers, action, entry['branch'])['allow']
        return (allow[0] or covers(entry, 'allow-false', allow[1])) and (
            'site' not in entry or entry['site'] == current_target(layers, action, entry['branch']))
    settings = preauth.action_settings(layers, action)
    allow, branches = settings.get('allow'), settings.get('branches')
    allowed = covers(entry, 'unset') if allow is None else allow[0] or covers(entry, 'allow-false', allow[1])
    if 'branch' not in entry:
        return allowed and entry['target'] == current_target(layers, action)
    return allowed and (covers(entry, 'unset') if branches is None else
                        entry['branch'] in map(preauth.short_branch, branches[0]) or covers(entry, 'branch-list'))


def state(layers, action, entry):
    """What `show` adds to an entry that gives no permission now."""
    if 'closed_at' in entry:
        return f' (closed {entry["closed_at"]})'
    return '' if in_effect(layers, action, entry) else (
        ' (not in effect: the settings now ask for a reason its card did not show)')


def describe(action, entry):
    where = ' '.join(filter(None, map(entry.get, PLACE)))
    return (f'always {action}{f" {where}" if where else ""} from project (source {entry["source"]}), covers '
            f'{", ".join(entry["kinds"])}')


def scope(action_line, workspace, sid, controller=None):
    """(what a standing yes to this action would cover, None) or (None, why it is never offered, in
    Chinese): a dry run of the check with the entry in place must allow the action."""
    action, branch, site, commit = preauth.split_action(action_line)
    if action not in ACTIONS:
        return None, '這個動作不提供長期自動同意'
    run = dict(branch=branch, commit=commit, workspace=workspace, session=sid, controller=controller)
    try:
        layers, wrong, _, _ = preauth.load_layers(workspace)
        if wrong:
            return None, NEVER
        switched = preauth.branch_targets(layers)
        if switched is not None and branch not in switched:
            return None, '這個分支不在分支設定裡，沒有地方記長期自動同意'
        if site and site != current_target(layers, action, branch):
            return None, '急修直接部署正式站，每次都要確認'
        if always_asks(layers, action, branch):
            return None, '推送正式分支，每次都要確認'
        held = in_force(layers, action, branch) or {}
        kinds = list(dict.fromkeys([*held.get('kinds', []), *preauth.evaluate(action, **run)['reason_kinds']]))
        if 'release' in kinds:
            return None, '有發布流程的專案推送正式分支，每次都要確認'
        if set(kinds) - KINDS.keys():
            return None, NEVER
        entry = dict(place(action, branch, current_target(layers, action, branch)), kinds=kinds)
        asks = [layer.name for layer in layers if (preauth.section(layer, ('actions', action)) or {}).get('allow') is False]
        if switched is not None:
            asks = ['project']  # the only layer with branch switches
        if 'allow-false' not in kinds:
            asks = []
        if over := list(dict.fromkeys([*held.get('over', []), *asks])):
            entry['over'] = over
        if preauth.evaluate(action, standing=dict(entry, source='-'), **run)['verdict'] != 'allow':
            return None, NEVER
    except preauth.DO_ERRORS as error:
        return None, f'無法確認能不能長期放過（{error}）'
    return dict(entry, action=action), None


def with_option(card, found, workspace):
    """(the card with the standing option after its last one, its letter), or (card, None) when the
    card has no lettered options or no letter is left."""
    import lat_ask
    hidden = re.sub(r'(?s)【詳細資訊】.*?【詳細資訊結束】', lambda m: re.sub(r'[^\n]', ' ', m[0]), card)
    body = hidden[:marker.start()] if (marker := re.search(lat_ask.RECOMMENDATION, hidden)) else hidden
    options = list(re.finditer(lat_ask.SINGLE, body, re.M))
    letter = next((chr(code) for code in range(65, 91)
                   if options and chr(code) > max(option[1] for option in options)), None)
    if not letter:
        return card, None
    at = options[-1].end()
    while more := re.match(r'\n[^\S\n]+\S.*', body[at:]):  # the option's own explanation
        at += more.end()
    project = preauth.shared_lat_dir(preauth.project_folder(workspace)).parent.name
    where = ' 到 '.join(filter(None, map(found.get, PLACE)))
    over = [name for layer, name in (('project', '專案'), ('global', '全域')) if layer in found.get('over', [])]
    lines = [f'- {letter}. {lat_ask.ALWAYS}',
             f'  範圍：專案 {project}，{ACTION_WORDS[found["action"]]}{f" {where}" if where else ""}',
             f'  自動放過：{"、".join(KINDS[kind] for kind in found["kinds"])}',
             *([f'  優先於{"與".join(over)}設定的「要問」'] if over else []),
             '  要關閉請告訴主控' if preauth.branch_targets(preauth.load_layers(workspace)[0]) is None else
             '  可在看板的預先授權頁關閉']
    return card[:at] + '\n' + '\n'.join(lines) + card[at:], letter


def answered_with(path):
    """The channel of the latest answer, or ''."""
    found = preauth.sections(path.read_text(encoding='utf-8'), '答覆')
    heading = found and re.match(r'## 答覆（r\d+，([^，]+)，', found[-1][0])
    return heading[1] if heading else ''


def card_target(path, header, top, action, commit):
    """The deploy target a question was about; None when nothing says."""
    if stored := re.search(r'^- action-target: (.*)$', header, re.M):
        return json.loads(stored[1])
    try:
        history = preauth.read_deploy_history(top)
    except (OSError, ValueError):
        return None
    return next((entry.get('target') or '' for entry in reversed(history) if entry.get('question') == path.stem
                 and entry.get('action') == action and preauth.same_commit(entry.get('commit'), commit)), None)


def answers(decisions, top, where, action):
    """(yeses, noes) the user gave to this action here, each a time `answered_later` compares. An
    advisor's settlement and a question withdrawn or unanswered are neither."""
    lat = preauth.shared_lat_dir(top)
    folders = {folder.resolve(): folder for folder in (Path(decisions), lat / 'decisions')}
    yeses, noes = [], []
    for folder in folders.values():
        places = preauth.recorded_order(folder)
        for path in sorted(folder.glob('*.md')):
            try:
                found = preauth.read_decision_action(path)
                if (not found or found[0] != action
                        or preauth.read_decision_status(path).status not in preauth.HUMAN_ANSWERED):
                    continue
                header = path.read_text(encoding='utf-8').split('\n## ', 1)[0]
                elsewhere = re.search(r'^- action-workspace: (.+)$', header, re.M)
                home = Path(elsewhere[1]) if elsewhere else folder.parent.parent
                if preauth.shared_lat_dir(home).resolve() != lat.resolve():
                    continue
                target = preauth.read_action_site(path) if 'site' in where else (
                    '' if 'branch' in where else card_target(path, header, top, action, found[2]))
                if target is not None and place(action, preauth.short_branch(found[1]), target) != where:
                    continue
                text, stamp = preauth.answer_line(path, header)
                offer = preauth.read_offer(path)
                if offer:
                    try:
                        preauth.require_yes(path, offer)
                        yes = True
                    except (preauth.Refused, IndexError):
                        yes = False
                elif preauth.REFUSAL.match(text):
                    yes = False
                else:
                    continue
                when = (preauth.answer_time(stamp, not yes), folder.resolve(),
                        places.get(('recorded_question', path.stem)))
                own = answered_with(path) in OWN_CHANNELS and not preauth.human_answer_problems(path)[0]
            except (OSError, ValueError):
                continue
            if not yes:
                noes.append(when)
            elif own and target is not None:
                yeses.append(when)
    return yeses, noes


def repeated(decisions, workspace, found):
    """Whether the user said yes to this NEEDED times in a row within DAYS, since any no and since the
    standing yes here was last closed."""
    where = {key: found[key] for key in PLACE if key in found}
    top = preauth.repo_top(workspace)
    yeses, noes = answers(decisions, top, where, found['action'])
    since = preauth.current_time() - timedelta(days=DAYS)
    entries = listed(preauth.load_layers(workspace)[0], found['action'], found.get('branch'))
    closed = closed_time(at_place(entries, where))
    kept = [yes for yes in yeses if yes[0] >= since and (closed is None or yes[0] > closed)
            and all(preauth.answered_later(yes, no) for no in noes)]
    return len(kept) >= NEEDED


def closed_time(entry):
    return preauth.parse_time(entry['closed_at']) if entry and 'closed_at' in entry else None


def only_phrase(note):
    """Whether a 備註 says 「不要再問」 and nothing else."""
    return bool(re.fullmatch(PHRASE, note.strip()))


def said(path, offer):
    """How the user's yes asks for a standing one: 'option', 'phrase' (the yes option and 「不要再問」,
    typed after its letter or alone in the 備註, and nothing else), or None for a plain yes. Call
    after require_yes. Picking a yes option that is itself worded so is a plain yes."""
    text = path.read_text(encoding='utf-8')
    answer = preauth.one_line(preauth.recorded(preauth.sections(text, '答覆')[-1]))
    answer = answer.strip().removeprefix('其他：').strip()
    picked = preauth.yes_remark(answer, offer['letter'], offer['label']) == ''
    if not picked and re.fullmatch(rf'(?i:{offer["letter"]})[\s.、，,：:]*{PHRASE}', answer):
        return 'phrase'
    if only_phrase(preauth.latest_note(text)) and picked:
        return 'phrase'
    always = offer.get('always')
    return 'option' if always and preauth.yes_remark(answer, *always) is not None else None


def refusal(path, offer, action, branch, workspace):
    """Why this answer, though a yes, writes no standing one (in Chinese), or None."""
    found = offer.get('scope')
    if not found:
        return offer.get('no_scope') or '這張卡片沒有列出長期自動同意的範圍'
    if answered_with(path) not in OWN_CHANNELS:
        return '答覆是代送的，長期自動同意只能由使用者本人選'
    layers = preauth.load_layers(workspace)[0]
    where = place(action, branch, current_target(layers, action, branch))
    if found.get('action') != action or not where.items() <= found.items():
        return '部署目標或分支和卡片寫的不同'
    header = path.read_text(encoding='utf-8').split('\n## ', 1)[0]
    stamp = preauth.answer_line(path, header)[1]
    when = (preauth.answer_time(stamp, False), path.parent.resolve(),
            preauth.recorded_order(path.parent).get(('recorded_question', path.stem)))
    noes = answers(path.parent, preauth.repo_top(workspace), where, action)[1]
    if not all(preauth.answered_later(when, no) for no in noes):
        return '使用者之後拒絕過同一類動作'
    return None


def grant(path, found, workspace, top, session, number):
    """Write the standing yes of question `path` to the project layer of the action's repository and
    log it like any grant. Returns the line written, or None when it is already there or was closed after that
    answer. Raises when it cannot be written, so the action does not run."""
    action, source = found['action'], path.stem
    where = {key: found[key] for key in PLACE if key in found}
    target = preauth.shared_lat_dir(preauth.project_folder(workspace)) / 'preauth.toml'
    header = path.read_text(encoding='utf-8').split('\n## ', 1)[0]
    answered = preauth.answer_time(preauth.answer_line(path, header)[1], False)
    with preauth.locked(preauth.session_lock(top, session)), \
            preauth.locked(target.with_name(f'.{target.name}.lock')):
        layer, wrong = preauth.file_layer('project', target)
        if wrong:
            raise preauth.Refused('; '.join(wrong))
        table = ('actions', action)
        if preauth.branch_targets([layer]) is not None:
            table = ('branch_targets', where.pop('branch'))
            where['action'] = action
            if preauth.section(layer, table) is None:
                raise preauth.Refused(f'[branch_targets] in {target} no longer lists `{table[1]}`')
        entries = list((preauth.section(layer, table) or {}).get('always', []))
        old = at_place(entries, where)
        closed = closed_time(old)
        if closed and answered <= closed:
            return None
        entry = dict(where, kinds=list(found['kinds']), source=source,
                     at=preauth.current_time().isoformat(timespec='seconds'))
        if found.get('over') and table[0] == 'actions':
            entry['over'] = list(found['over'])
        if old and not closed:
            entry['kinds'] = list(dict.fromkeys([*old['kinds'], *entry['kinds']]))
            if over := list(dict.fromkeys([*old.get('over', []), *entry.get('over', [])])):
                entry['over'] = over
            if {**entry, 'source': 0, 'at': 0} == {**old, 'source': 0, 'at': 0}:
                return None
        entries = [item for item in entries if item is not old] + [entry]
        before, written = preauth.write_file_layer(target, table, {'always': entries})
        line = f'project {describe(action, dict(found, **entry))}'
        try:
            preauth.append_record(top, session, number,
                                  dict(kind='grant', grant=line, source=source, file=str(target)))
        except (OSError, ValueError) as error:
            preauth.restore(target, before, written)
            raise ValueError(f'could not log the standing yes ({error}); {target} was restored') from None
    return line


def close(entries, places, at):
    """`entries` with the open ones at these branches or targets closed, or all when `places` is None.
    An entry stays, so the count of yeses starts again from its closing time."""
    return [dict(entry, closed_at=at) if 'closed_at' not in entry
            and (places is None or entry.get('branch', entry.get('target')) in places) else entry for entry in entries]


def close_action(entries, action, at, site=None):
    """A branch's `entries` with the open ones for this action, or only for its deploys to `site`, closed;
    the others stay as they are."""
    return [dict(entry, closed_at=at) if entry['action'] == action and 'closed_at' not in entry
            and site in (None, entry.get('site')) else entry for entry in entries]
