"""Does a lettered demo link open the page version titled with that letter?

``ui-choice-demo`` installs separately and may be absent, so nothing is imported from it: its
settings are read as its demo.py reads them (env, then ~/.agents/demo.json) and the pages from the
folder it publishes into. Nothing here uses the network. No message carries a URL or anything after
its ``#``, which may hold the demo key.
"""

from html.parser import HTMLParser
import json
import os
from pathlib import Path
import re
import shlex
from urllib.parse import parse_qs, unquote, urlsplit


# demo.py's NAME_RE, which the board's demo routes use too.
_NAME = re.compile(r"[a-z0-9][a-z0-9._-]{0,63}")
# In a page an agent wrote whole, these switch between views; they are not the versions.
_CONTROLS = {"a", "button", "input", "label", "option", "select"}
_PORTS = {"http": 80, "https": 443}


class _Unchecked(Exception):
    """Why a link that may be a demo page could not be checked."""


def _board_service_value(name):
    """``name`` as the board gets it: this environment, else its user service and drop-ins."""
    if os.environ.get(name):
        return os.environ[name]
    config = Path(os.environ.get("XDG_CONFIG_HOME") or Path.home() / ".config") / "systemd/user"
    value = None
    for unit in (config / "lat-board.service",
                 *sorted((config / "lat-board.service.d").glob("*.conf"))):
        try:
            lines = unit.read_text(encoding="utf-8").splitlines()
        except (OSError, ValueError):
            continue
        for line in lines:
            key, equals, written = line.strip().partition("=")
            if key.strip() != "Environment" or not equals:
                continue
            if not written.strip():
                value = None
                continue
            try:
                assignments = shlex.split(written)
            except ValueError:
                continue
            for assignment in assignments:
                variable, _, given = assignment.partition("=")
                if variable == name:
                    value = given
    return value


def _address(parts):
    return parts.hostname, parts.port or _PORTS.get(parts.scheme)


class _Demos:
    """Where this host's demo pages are published and the addresses that open them."""

    def __init__(self):
        path = Path(os.environ.get("DEMO_CONFIG") or Path.home() / ".agents/demo.json")
        try:
            conf = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            conf = None
        conf = conf if isinstance(conf, dict) else {}

        def pick(env, key):
            return str(os.environ.get(env) or conf.get(key) or "")

        self.data = Path(pick("DEMO_DATA", "data") or Path.home() / ".local/share/demo-publish")
        self.host = pick("DEMO_HOST", "host").lower()
        port = pick("DEMO_PORT", "port")
        self.port = int(port) if port.isdecimal() else None
        # (address, path before the demo's name)
        self.sites = []
        for url, under in ((pick("DEMO_BOARD", "board"), "/demo/"),
                           (_board_service_value("LAT_BOARD_URL"), "/demo/"),
                           (_board_service_value("LAT_BOARD_DEMO_URL"), "/")):
            try:
                parts = urlsplit(url or "")
                if parts.hostname:
                    prefix = parts.path.rstrip("/") + under if under != "/" else under
                    self.sites.append((_address(parts), prefix))
            except ValueError:
                continue

    def _is_key(self, sent):
        try:
            return sent == (self.data / ".key").read_text(encoding="utf-8").strip()
        except (OSError, ValueError):
            return False

    def rest(self, parts):
        """What follows the demo root in a link to one of these addresses, else None."""
        for address, prefix in self.sites:
            if _address(parts) == address and parts.path.startswith(prefix):
                return parts.path[len(prefix):]
        # The intranet address carries the key, so another name for this host is known by it.
        if self.port is not None and _address(parts)[1] == self.port:
            sent = parse_qs(parts.query).get("k", [""])[0]
            if (self.host and parts.hostname == self.host) or (sent and self._is_key(sent)):
                return parts.path[1:]
        if self.port is None or not self.host:
            raise _Unchecked("the ui-choice-demo settings are missing or incomplete, so it is "
                             "unknown whether this is a demo page")
        return None

    def page(self, rest):
        """``(name, HTML)`` of the page ``rest`` opens, or None when it opens another file."""
        name, *inside = [unquote(part) for part in rest.split("/")]
        while inside and not inside[-1]:
            inside.pop()
        if not _NAME.fullmatch(name) or any(
                not part or part.startswith(".") or set(part) & {"/", "\\", "\0"}
                for part in inside):
            raise _Unchecked("the link names no page inside the demo folder")
        try:
            root = (self.data / "site").resolve(strict=True)
            own = (root / name).resolve(strict=True)
            if not own.is_relative_to(root) or own == root or not own.is_dir():
                raise _Unchecked(f'demo "{name}" is not inside the demo folder')
            file = own.joinpath(*inside).resolve(strict=True)
            if file.is_dir():
                file = (file / "index.html").resolve(strict=True)
            if not file.is_relative_to(own) or not file.is_file():
                raise _Unchecked(f'demo "{name}" has no such page inside its folder')
            if file.suffix.lower() not in (".html", ".htm"):
                return None
            return name, file.read_text(encoding="utf-8", errors="replace")
        except (OSError, RuntimeError) as error:
            reason = getattr(error, "strerror", None) or "unreadable"
            raise _Unchecked(f'the page of demo "{name}" cannot be read ({reason})') from error


class _Versions(HTMLParser):
    """Each ``data-variant`` of a page with the title its switch button shows."""

    def __init__(self):
        super().__init__()
        self.titles = {}
        self._templates = 0

    def handle_starttag(self, tag, attrs):
        if tag == "template":
            self._templates += 1
        values = dict(attrs)
        variant = values.get("data-variant")
        if variant and not self._templates and tag not in _CONTROLS:
            self.titles[variant] = self.titles.get(variant) or values.get("data-title")

    def handle_endtag(self, tag):
        if tag == "template" and self._templates:
            self._templates -= 1


def _versions(text):
    parser = _Versions()
    parser.feed(text)
    parser.close()
    return {variant: title or variant for variant, title in parser.titles.items()}


def _starts_with(title, letter):
    """``A``, ``A 新版``, ``A. 新版`` and ``a`` start with A; ``About`` and ``A2`` do not."""
    title = title.strip()
    after = title[1:2]
    return title[:1].upper() == letter and not (after.isascii() and after.isalnum())


def _printable(text):
    return "".join(char if char.isprintable() else " " for char in text)


def _mismatch(letter, name, versions, variant):
    """Why the link to ``variant`` is wrong and how to fix it, or None when it is right."""
    if variant in versions and _starts_with(versions[variant], letter):
        return None
    if not variant:
        problem = f'links to demo "{name}", which has several versions, without naming one'
    elif variant not in versions:
        problem = f'links to a version that demo "{name}" does not have'
    else:
        problem = (f'links to version #{variant} of demo "{name}", '
                   f'titled "{versions[variant]}"')
    right = next((key for key, title in versions.items() if _starts_with(title, letter)), None)
    fix = (f'link it as #{right} (titled "{versions[right]}")' if right is not None else
           f'start the data-title of the version for this option with "{letter}", publish the '
           "page again and link it as #<version>")
    listed = ", ".join(f'#{key} "{title}"' for key, title in versions.items())
    return _printable(f"option {letter} {problem}; {fix}. Versions: {listed}.")


def check_demo_visuals(links):
    """Refuse (``ValueError``) a lettered link to a local demo page with several versions unless
    it names the version titled with its letter; return why any link could not be checked."""
    lettered = [link for link in links if link.option]
    if not lettered:
        return []
    demos = _Demos()
    unchecked = []
    for link in lettered:
        try:
            parts = urlsplit(link.url)
            rest = demos.rest(parts)
            page = None if rest is None else demos.page(rest)
        except (_Unchecked, ValueError) as error:
            reason = str(error) if isinstance(error, _Unchecked) else "the link cannot be read"
            unchecked.append(_printable(f"option {link.option}: {reason}"))
            continue
        if page is None:
            continue
        name, text = page
        versions = _versions(text)
        if len(versions) < 2:
            continue
        # As written: the page's switch compares the address's # text without decoding it.
        error = _mismatch(link.option, name, versions, parts.fragment)
        if error:
            raise ValueError(f"demo link refused: {error} Nothing was changed.")
    return unchecked
