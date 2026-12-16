"""Board duty uses the same report directory, lock and displayed length as legacy LAT."""
from datetime import datetime, timezone
import fcntl
import ipaddress
import os
from pathlib import Path
import re
from urllib.parse import urlsplit

from lat_session import write


DUTY_LINK = re.compile(r'\[([^\[\]]+)\]\(([^\s()]+)\)')
_DUTY_HOST = re.compile(r'[^\s\x00-\x1f\x7f#%/?<>\\^|\[\]@:]+')


def _ipv4_number(part):
    if re.fullmatch(r'0[xX][0-9a-fA-F]*', part):
        return int(part[2:] or '0', 16)
    if re.fullmatch(r'0[0-7]+', part):
        return int(part, 8)
    if re.fullmatch(r'0[0-9]+', part):
        return -1  # numeric but not valid octal: never an address
    if re.fullmatch(r'[0-9]+', part):
        return int(part)
    return None


def _valid_ipv4_like(host):
    """A host whose last label is numeric must be a valid IPv4 address, as the board's parser demands."""
    labels = host.rstrip('.').split('.') if host.rstrip('.') else ['']
    if _ipv4_number(labels[-1]) is None and not re.fullmatch(r'0[xX]', labels[-1]):
        return True
    if len(labels) > 4:
        return False
    numbers = [_ipv4_number(label) if label else None for label in labels]
    if any(n is None for n in numbers):
        return False
    return all(0 <= n < 256 for n in numbers[:-1]) and 0 <= numbers[-1] < 256 ** (5 - len(numbers))


def _web_link(url):
    """Whether the board makes ``url`` a link: an http/https address its URL parser accepts."""
    match = re.match(r'(?i)(https?):[/\\]*(.+)', url)
    if not match:
        return False
    try:
        parts = urlsplit(f'{match.group(1)}://{match.group(2)}')
        parts.port
    except ValueError:
        return False
    host = parts.hostname
    if host and ':' in host:
        try:
            ipaddress.IPv6Address(host.split('%')[0])
        except ValueError:
            return False
        return '%' not in host
    if not (host and _DUTY_HOST.fullmatch(host) and _valid_ipv4_like(host)):
        return False
    try:
        for label in host.split('.'):
            if label and (not label.isascii() or label.lower().startswith('xn--')):
                label.encode('idna').decode('idna')
    except (UnicodeError, ValueError):
        return False
    return True


def shown_duty(text):
    """``text`` as the board shows it: a web link ``[a](url)`` is just ``a``."""
    return DUTY_LINK.sub(lambda m: m.group(1) if _web_link(m.group(2)) else m.group(0), text)


def checked(text, expected):
    if text is None or expected is None:
        raise ValueError('Give --duty-text and --duty-expected together')
    text, expected = text.strip(), expected.strip()
    if not text or not expected or len(text.splitlines()) != 1 or len(shown_duty(text)) > 40:
        raise ValueError('Give one duty line of at most 40 displayed characters and a nonempty expected result')
    return text, expected


def duty_path(sid):
    state = Path(os.environ.get('XDG_STATE_HOME') or '.')
    if not state.is_absolute():
        state = Path.home() / '.local/state'
    root = Path(os.environ.get('LAT_REPORTS_DIR') or state / 'lat/reports')
    if not root.is_absolute():
        raise ValueError('LAT_REPORTS_DIR must be absolute')
    return root / f'{sid}.duty.json'


def save(sid, text, expected):
    path = duty_path(sid)
    root = path.parent
    root.mkdir(parents=True, exist_ok=True, mode=0o700)
    with (root / f'{sid}.lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        write(path, dict(text=text, expected=expected, time=datetime.now(timezone.utc).isoformat().replace('+00:00', 'Z')))
    return path
