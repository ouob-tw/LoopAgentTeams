#!/usr/bin/env python3
"""PreToolUse hook: refuse an `hcom send` to the agent's own launcher that only says
"received" or "starting". Anything the check cannot read is let through."""
import http.client
import importlib.util
import json
import os
import re
import stat
import sys
import time
from pathlib import Path
from queue import Empty, Queue
from threading import Thread
import urllib.error
import urllib.request

_spec = importlib.util.spec_from_file_location(
    'block_broadcast', Path(__file__).resolve().parent / 'block-broadcast.py')
shell = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(shell)

BYPASS = 'ACK_GUARD=off'
DECISION_TIMEOUT = 2
DECISION_THRESHOLD = 0.8
DECISION_QUESTION = {
    'type': 'noul',
    'instructions': ('The text is a message an AI agent sent to the agent that gave it a task. '
                     'Does it only acknowledge the task or announce that work is starting or under way, '
                     'with nothing else the receiver can use?'),
    'criteria': {
        'true': ('It only says received, understood, starting or still working, or restates the task, '
                 'scope, limits, plan or estimated time.'),
        'false': ('It carries any result, finding, verdict, delivered file or commit, blocker, question, '
                  'request, correction, disagreement, decision, risk, change of plan, or a state change '
                  'others wait for.'),
    },
}
DECISION_PASSWORD_FIELD = r'(?:password|passwd|pwd|密碼|口令|驗證碼|PIN)'
DECISION_TOKEN_FIELD = r'(?:secret|token|api[_ -]?key|金鑰)'
DECISION_FIELD_SEPARATOR = r'["`\']?(?:[ \t]*(?:[:=：＝]|是|為)\s*|[ \t]+is\b(?:[ \t]*[:=：＝]\s*|\s+))'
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
    (re.compile(r'([A-Za-z][A-Za-z0-9+.-]*://)[^/\s:@]+:[^/\s@]+@'), r'\1[MASKED]@'),
    (re.compile(r'([?&](?:key|token|k|s|sig|secret|code|auth)=)[^&\s)]+', re.I), r'\1[MASKED]'),
    (re.compile(r'(?<![A-Za-z0-9_/.-])(?=[A-Za-z0-9_-]*\d)(?=[A-Za-z0-9_-]*[a-z])'
                r'(?=[A-Za-z0-9_-]*[A-Z])[A-Za-z0-9_-]{24,}(?![A-Za-z0-9_/.-])'), '[MASKED-TOKEN]'),
    (re.compile(r'(?<![A-Za-z0-9])[0-9a-f]{48,}(?![A-Za-z0-9])', re.I), '[MASKED-HEX]'),
    (re.compile(r'(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+\.[A-Za-z0-9.]+'), '[EMAIL]'),
]

REASON = ('Blocked: this message to {launcher} only acknowledges or announces a start, '
          'and it would wake {launcher} for nothing. Report when you have a result, '
          'are stuck, or have a question. If the message does carry one of those, '
          f'resend it with `{BYPASS}` in front: `{BYPASS} hcom send @{{launcher}} ...`.')

# Rule 1: the message opens with a bare acknowledgement ...
ACK = re.compile(r'^\W*((ack(nowledged)?|received|got it|ok(ay)?|noted|understood|roger)\b'
                 r'|收到|了解|好的)\W*', re.I)
# ... and nothing follows it, or what follows opens like a start or plan notice.
START = re.compile(r"""^\W*(
    accepted | on\ it | will\ do
  | start(ing|ed)? | begin(ning)? | began | continuing | resum(ing|ed) | proceeding
  | (i\ )?will | i'll | (i\ am|i'm)\ (applying|drafting|reading|reviewing|freezing|restoring)
  | re-?(review|check|verif)\w* | reviewing
  | review\ (started|underway|in\ progress)
)\b | ^\W*開始""", re.I | re.X)
# Rule 2: any word that hints at a result, a blocker or a question lets the message through.
SIGNAL = re.compile(r"""(
  \b(pass(ed)? | fail(ed|s|ure)? | done | complete[ds]? | finished | ready | resolved | closed
   | blocked | blocker | blocking | stuck | halt(ed)? | paused | waiting | cannot | can't
   | unable | error | broken | found | identified | confirm(s|ed) | reproduced | committed
   | frozen | question | decide | decision | needs? | please | unproven | incident
   | no\ (findings|issues|problems|regressions) | concerns? | remains? | preliminary | never
   | stop(ping)? | quota | unsure | not\ sure | hand(ing)?\ over | handover | start(ing)?\ over
   | regressions? | red | green | clean | attach(ed|ing)? | wiped | lost | missing)\b
  | \? | 完成 | 卡住 | 失敗 | 問題 | 請 | 壞 | 確認 | 嗎
)""", re.I | re.X)


def only_acknowledges(text):
    """True when the text is a bare acknowledgement or a start notice with no result in it."""
    text = text.strip()
    if not text:
        return False
    ack = ACK.match(text)
    remainder = text[ack.end():] if ack else text
    start = START.match(remainder)
    if (ack and not remainder) or (start and not SIGNAL.search(remainder)):
        return True
    # Match the short and acknowledgement-like groups evaluated in #959.
    if len(text) >= 250 and not (ack or start):
        return False
    probability = decision_probability(text)
    return probability is not None and probability >= DECISION_THRESHOLD


class NoDecisionRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def decision_model():
    """The model the host's settings give this use (model_config.py)."""
    spec = importlib.util.spec_from_file_location('model_config', Path(__file__).with_name('model_config.py'))
    config = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(config)
    return config.load().table['uses']['decision-model']['model']


def decision_key():
    config = Path(os.environ.get('XDG_CONFIG_HOME') or Path.home() / '.config')
    path = config / 'lat/openrouter.env'
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), encoding='utf-8') as stream:
        info = os.fstat(stream.fileno())
        if not stat.S_ISREG(info.st_mode) or stat.S_IMODE(info.st_mode) != 0o600:
            raise PermissionError
        line = stream.read(1024).strip()
    match = re.fullmatch(r'OPENROUTER_API_KEY=([A-Za-z0-9._~+/=-]{1,512})', line)
    if not match:
        raise ValueError
    return match[1]


def request_decision(request, result, timeout):
    try:
        opener = urllib.request.build_opener(NoDecisionRedirect)
        with opener.open(request, timeout=timeout) as response:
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


def log_decision(model, probability=None, cost=None, latency_ms=None, fallback=None, *, log):
    state = Path(os.environ.get('XDG_STATE_HOME') or Path.home() / '.local/state')
    path = state / 'lat' / log
    row = dict(model=model, probability=probability, cost=cost, latency_ms=latency_ms)
    if fallback:
        row['fallback'] = fallback
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        with path.open('a', encoding='utf-8') as stream:
            stream.write(json.dumps(row) + '\n')
    except OSError:
        pass


def masked(text):
    """The text with credentials it shows replaced by placeholders."""
    for pattern, replacement in DECISION_MASKS:
        text = pattern.sub(replacement, text)
    return text


def decision_probability(message, question=DECISION_QUESTION, timeout=DECISION_TIMEOUT,
                         log='noreply-decisions.jsonl'):
    """How likely the model finds the question true of the message, or None without a usable answer.
    captcha-handoff.py asks its own question here."""
    model = decision_model()
    try:
        key = decision_key()
    except FileNotFoundError:
        log_decision(model, fallback='missing_key', log=log)
        return None
    except (OSError, ValueError):
        log_decision(model, fallback='invalid_key', log=log)
        return None
    state = masked(message.strip().replace(key, '[MASKED]'))
    data = dict(model=model, state=state[:4000], questions={'q': question},
                provider={'data_collection': 'deny'})
    request = urllib.request.Request('https://openrouter.ai/api/v1/decisions',
                                     data=json.dumps(data).encode(),
                                     headers={'Authorization': f'Bearer {key}',
                                              'Content-Type': 'application/json'}, method='POST')
    # Bound the whole HTTP wait, including DNS and slow response reads.
    result = Queue(maxsize=1)
    started = time.monotonic()
    Thread(target=request_decision, args=(request, result, timeout), daemon=True).start()
    try:
        remaining = max(0, timeout - (time.monotonic() - started))
        probability, cost, fallback = result.get(timeout=remaining)
    except Empty:
        probability, cost, fallback = None, None, 'timeout'
    log_decision(model, probability, cost, round((time.monotonic() - started) * 1000), fallback, log=log)
    return probability


def addressed_to(name, launcher):
    """True for `@<launcher>` and `@<launcher's base name>`; a `@<tag>-` group never counts."""
    if name.endswith('-'):
        return False
    return name == launcher or name == launcher.rsplit('-', 1)[-1]


def start_ack(words, launcher):
    """True when this simple command is `hcom send` of an acknowledgement to the launcher."""
    words = shell.executable(words)
    if words[0].rsplit('/', 1)[-1] != 'hcom':
        return False
    rest = words[1:]
    while rest[:1] and rest[0].startswith('-'):  # global options before `send`
        rest = rest[2:] if rest[0] in shell.VALUE_OPTIONS else rest[1:]
    if rest[:1] != ['send']:
        return False
    rest, recipients, index = rest[1:], [], 0
    while index < len(rest) and rest[index] != '--':
        word = rest[index]
        if word in ('--file', '--base64', '--thread') or word.startswith('--thread='):
            return False  # text the check does not read, or a thread
        if word == '--intent=request' or (word == '--intent'
                                         and rest[index + 1:index + 2] == ['request']):
            return False
        if word.startswith('@'):
            recipients.append(word[1:])
        index += 2 if word in shell.VALUE_OPTIONS else 1
    text = ' '.join(rest[index + 1:])
    return (bool(recipients) and all(addressed_to(r, launcher) for r in recipients)
            and only_acknowledges(text))


def main():
    launcher = os.environ.get('HCOM_LAUNCHED_BY', '').strip()
    if not launcher:
        return 0
    try:
        command = json.load(sys.stdin).get('tool_input', {}).get('command', '')
        if not isinstance(command, str) or BYPASS in command:
            return 0
        blocked = any(start_ack(words, launcher) for words in shell.commands(command))
    except Exception:  # unreadable payload or command: let it through
        return 0
    if blocked:
        print(REASON.format(launcher=launcher), file=sys.stderr)
        return 2
    return 0


if __name__ == '__main__':
    sys.exit(main())
