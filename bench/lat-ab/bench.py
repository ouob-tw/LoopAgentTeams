"""Prepare, validate and grade the four-project LAT replay corpus."""
import argparse
from concurrent.futures import ThreadPoolExecutor
from hashlib import sha256
import io
import json
import os
from pathlib import Path
import re
import shlex
import subprocess as sp
import tarfile
import tempfile
import uuid
import xml.etree.ElementTree as ET

PROJECTS = dict(LAT="LoopAgentTeams", spotify="spotify-controller",
                shopee="shopee-chat-agent", gohakka="gohakka-infra")
EXCLUDE = [":(exclude,glob)**/" + pattern for pattern in
           (".env", ".env.*", "*.env", ".keys/**", ".lat/**", "*.pem", "*.key", ".npmrc")]


def save(path, obj):
    path.write_text(json.dumps(obj, ensure_ascii=False, indent=2) + "\n")


def lock(root, dependencies, tracker):
    groups = {key: [] for key in PROJECTS}
    seen = set()
    excluded = {}
    for path in sorted(root.glob("*/result.json")):
        row = json.loads(path.read_text())
        key = (row["project"], row["issue"])
        if key in seen or row["project"] not in groups:
            raise ValueError(f"duplicate or out of scope: {key}")
        seen.add(key)
        if row["valid"]:
            issue = (tracker / f"{row['id']}.json").read_bytes()
            if json.loads(issue)["number"] != row["issue"]:
                raise ValueError("wrong issue")
            row["issue_sha256"] = sha256(issue).hexdigest()
            groups[row["project"]].append(row)
        else:
            excluded[row["id"]] = row["reason"]
    counts = {key: len(rows) for key, rows in groups.items()}
    if min(counts.values()) == 0 or sum(counts.values()) < 50:
        print("shortfall", counts, "seek additional candidates within these projects")
        raise SystemExit(1)
    # Preserve a reserve in every project when possible, in source order.
    selected = [rows.pop(0) for rows in groups.values()]
    while len(selected) < 50:
        available = [k for k in groups if len(groups[k]) > 1] or groups
        project = max(available, key=lambda k: len(groups[k]) / counts[k])
        selected.append(groups[project].pop(0))
    path = root / "lock.json"
    if path.exists():
        raise FileExistsError(path)
    save(path, dict(selected=selected, substitutes=groups, excluded=excluded,
                    dependencies=dependencies.read_text().splitlines()))


def replace(path, ident, out):
    data = json.loads(path.read_text())
    rows = data["selected"]
    i = next(i for i, row in enumerate(rows) if row["id"] == ident)
    project = rows[i]["project"]
    pool = data["substitutes"][project]
    if not pool:
        raise SystemExit(f"{project} exhausted: seek more {project} candidates, then report shortfall")
    if out.exists():
        raise FileExistsError(out)
    data["excluded"][str(ident)] = f"invalid pair, replaced by {pool[0]['id']}"
    rows[i] = pool.pop(0)
    save(out, data)


# Use the regression cases in the long shared browser/send suites.
FILTERS = {
    2: "the copy of a report scrolls",
    3: "a question opened from another of the same controller",
    4: "the questions one message asked",
    7: "an English reply that is a pending",
    8: "a tall explanation stays",
    9: "interrupt|stop follows|action from another device",
    11: "last part|@last|long controller name|full name|tagged name",
    12: "an agent opened from another agent",
    13: "the answered option|the question shows on its agent",
    15: "light theme|catppuccin-latte|board white",
    16: "open or folded state|edit request keeps",
    17: "link text|title shows",
    20: "anywhere on the bar|22px wide",
    21: "Taiwan|given time zone",
    22: "computer: a click draws|computer: the .* menu|Shift[+]Esc",
    38: "403 Restriction violated|other 403 messages",
    40: "immediate Play|pending remote pause|expired unconfirmed pause|Next then|track-change state exception",
    43: "third_identical_reply",
    44: "not test_send.py or persist_before_send or send_modes_quality_gate",
    48: "not test_send.py or crash_after_delivery",
}


def candidates(path):
    for line in path.read_text().splitlines():
        if not re.match(r"^\| \d+ \|", line):
            continue
        n, project, issue, title, _, _, _, base, fixes, _, _, command, _ = (
            x.strip() for x in line.strip("|").split("|"))
        if project in PROJECTS:
            tests = re.findall(r"[\w/.-]+\.(?:ts|py)\b", command.replace("vitest.browser.config.ts", ""))
            yield dict(id=int(n), project=project, issue=int(issue[1:]), title=title,
                       base=base, fixes=fixes.split(", "), tests=tests, pattern=FILTERS.get(int(n)))


def git(row, *args):
    return sp.check_output(["git", "-C", Path.home() / PROJECTS[row["project"]], *args])


def archive(row):
    return git(row, "archive", row["base"], "--", ".", *EXCLUDE)


def unpack(raw, directory):
    with tarfile.open(fileobj=io.BytesIO(raw)) as tar:
        if hasattr(tarfile, "data_filter"):
            tar.extractall(directory, filter="data")
            return
        # Early Python 3.11 lacks filters. Allow only plain entries and
        # sibling links to archived files (e.g. CLAUDE.md -> AGENTS.md).
        files = {Path(m.name) for m in tar.getmembers() if m.isfile()}
        for member in tar:
            path = Path(member.name)
            sibling = (member.issym() and Path(member.linkname).name == member.linkname
                       and path.parent / member.linkname in files)
            if path.is_absolute() or ".." in path.parts or not (member.isfile() or member.isdir() or sibling):
                raise ValueError(f"unsupported archive entry: {path}")
        tar.extractall(directory)


def spec_row(issue, project, base, tickets, image):
    """Flatten reviewed ticket merges in application order for the existing grader."""
    if (not 2 <= len(tickets) <= 4 or len({t["issue"] for t in tickets}) != len(tickets)
            or any(not t["tests"] or not t["merges"] for t in tickets)):
        raise ValueError("expected two to four distinct tested tickets")
    return dict(id=issue, issue=issue, project=project, base=base, image=image, tickets=tickets,
                fixes=[ref for t in tickets for ref in t["merges"]],
                tests=sorted({path for t in tickets for path in t["tests"]}))


def prepare(row, directory, raw):
    # Apply only the cited commits, never the intervening branch history.
    unpack(raw, directory)
    for ref in row["fixes"]:
        if "tickets" in row:
            patch = git(row, "diff", "--binary", ref + "^1", ref, "--", ".", *EXCLUDE)
        else:
            patch = git(row, "show", "--format=", "--binary", ref, "--", ".", *EXCLUDE)
        sp.run(["git", "apply", "--whitespace=nowarn", "-"], cwd=directory,
               input=patch, check=True, capture_output=True,
               env=dict(os.environ, GIT_CEILING_DIRECTORIES=str(directory.parent.resolve())))


def test_path(path):
    return "tests" in path.parts or path.parts[0] == "integration"


def pack(tree):
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w") as tar:
        for path in sorted(tree.iterdir()):
            tar.add(path, arcname=path.name)
    return buf.getvalue()


def inputs(row, tmp):
    base, fixed = tmp / "base", tmp / "fixed"
    base.mkdir()
    fixed.mkdir()
    raw = archive(row)
    unpack(raw, base)
    prepare(row, fixed, raw)
    # Overlay the original test changes, including helpers and binary fixtures.
    digest = sha256()
    for source in sorted(fixed.rglob("*")):
        rel = source.relative_to(fixed)
        if not test_path(rel) or not source.is_file():
            continue
        data = source.read_bytes()
        target = base / rel
        if not target.exists() or target.read_bytes() != data:
            digest.update(str(rel).encode() + b"\0" + sha256(data).digest())
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(data)
    return pack(base), pack(fixed), digest.hexdigest()


def container(name, row):
    # Worker startup tests resolve their own hostname even on a loopback-only network.
    host = ["--hostname=localhost"] if row["project"] == "gohakka" and row["issue"] in (80, 42) else []
    return ["docker", "run", "--name", name, *host, "--network=none", "--cap-drop=ALL",
            "--security-opt=no-new-privileges", "--memory=4g", "--cpus=2", "--pids-limit=4096",
            "--user=10001", "-w", "/work", "-e", "HOME=/home/runner", "-e", "TZ=UTC",
            "-e", "PLAYWRIGHT_BROWSERS_PATH=/opt/pw", "-e", "UV_OFFLINE=1", "-i", row["image"]]


def commands(row):
    files = row["tests"]
    pattern = shlex.quote(row["pattern"]) if row.get("pattern") else ""
    if row["project"] == "spotify":
        yield "ln -s /opt/spotify/node_modules . && npm run build"
        flag = f"-t {pattern}" if pattern else ""
        for browser in (False, True):
            paths = [p for p in files if p.endswith(".browser.ts") == browser]
            if paths:
                config = "--config vitest.browser.config.ts" if browser else ""
                yield f"node_modules/.bin/vitest run {config} {flag} {' '.join(paths)} --reporter=default --reporter=junit --outputFile.junit=/tmp/reports/{browser}.xml"
        return
    ts = [p for p in files if p.endswith(".ts")]
    if ts:
        yield """(cd board && ln -s /opt/board/node_modules . &&
if grep -q '"build:test"' package.json; then bun run build:test
else sed -i "s/adapter()/adapter({out:'build-test'})/" vite.config.ts
ln -s build-test build && node_modules/.bin/vite build; fi)"""
        flag = f"-t {pattern}" if pattern else ""
        yield f"(cd board && bun test {flag} --timeout 30000 {' '.join('./' + p for p in ts)} --reporter=junit --reporter-outfile=/tmp/reports/bun.xml)"
    for worker in (False, True):
        paths = [p.removeprefix("worker/") for p in files
                 if p.endswith(".py") and p.startswith("worker/") == worker]
        if paths:
            cwd = "worker" if worker else "."
            flag = f"-k {pattern}" if pattern else ""
            pythonpath = "src:.:tests/unit:tests/integration" if row["project"] == "shopee" else "src:."
            yield f"(cd {cwd} && PYTHONPATH={pythonpath} uv run --no-project python -m pytest {flag} -q --tb=short --junitxml=/tmp/reports/python{worker}.xml {' '.join(paths)})"


def run(row, payload, directory, patch=b""):
    directory.mkdir()
    name = "lat2bench-924-" + uuid.uuid4().hex
    script = "set -e\nmkdir /tmp/reports\ntar xf -\n"
    if patch:
        buf = io.BytesIO(payload)
        with tarfile.open(fileobj=buf, mode="a") as tar:
            info = tarfile.TarInfo(".delivery.patch")
            info.size = len(patch)
            tar.addfile(info, io.BytesIO(patch))
        payload = buf.getvalue()
        script += "git apply --exclude='tests/*' --exclude='*/tests/*' --exclude='integration/*' .delivery.patch\n"
    script += "rc=0\n" + "\n".join(
        cmd + (" || rc=1" if "--reporter=" in cmd or "--junitxml=" in cmd else "")
        for cmd in commands(row)) + "\nexit $rc"
    try:
        with (directory / "log").open("wb") as log:
            try:
                status = sp.run([*container(name, row), "sh", "-c", script],
                                input=payload, stdout=log, stderr=sp.STDOUT, timeout=240).returncode
            except sp.TimeoutExpired:
                return dict(status="timeout", passed=[], failed=[], skipped=[])
        copied = sp.run(["docker", "cp", f"{name}:/tmp/reports/.", directory], capture_output=True)
        return observations(row, directory, status if not copied.returncode else "missing reports")
    finally:
        cleanup = sp.run(["docker", "rm", "-f", name], capture_output=True)
        if cleanup.returncode and b"No such container" not in cleanup.stderr:
            (directory / "cleanup-error").write_bytes(cleanup.stderr)
            cleanup.check_returncode()


def observations(row, directory, status):
    result = dict(status=status, passed=[], failed=[], skipped=[])
    for xml in directory.glob("*.xml"):
        file = xml.stem
        try:
            report = ET.parse(xml)
        except ET.ParseError:
            result["status"] = "malformed report"
            continue
        for case in report.iter("testcase"):
            # JS reporters can encode out-of-pattern cases as skipped. A selected skip still fails.
            if file in ("bun", "False", "True") and row.get("pattern") and not re.search(row["pattern"], case.attrib["name"]):
                continue
            key = file + ":" + (case.get("file") or case.get("classname", "")) + "::" + case.attrib["name"]
            outcome = "skipped" if case.find("skipped") is not None else (
                "failed" if any(case.find(t) is not None for t in ("failure", "error")) else "passed")
            result[outcome].append(key)
    return result


def assess(directory, row, before, after):
    save(directory / "observations.json", [before, after])
    row["items"] = sorted(after["passed"])
    row["fail_to_pass"] = sorted(before["failed"])
    row["valid"] = bool(row["test_diff_sha256"] != sha256().hexdigest()
                        and len(row["items"]) == len(set(row["items"]))
                        and before["failed"] and before["status"] and not before["skipped"]
                        and not after["status"] and not after["failed"] and not after["skipped"]
                        and row["items"] == sorted(before["passed"] + before["failed"]))
    if not row["valid"]:
        row["reason"] = [dict(exit=r["status"], **{k: len(r[k]) for k in ("passed", "failed", "skipped")})
                         for r in (before, after)]


def validate(root, row):
    directory = root / f"{row['id']:03}"
    directory.mkdir()
    row["valid"] = False
    try:
        with tempfile.TemporaryDirectory(dir=directory) as tmp:
            base, fixed, row["test_diff_sha256"] = inputs(row, Path(tmp))
        before = run(row, base, directory / "before")
        after = run(row, fixed, directory / "after")
        assess(directory, row, before, after)
    except sp.CalledProcessError as error:
        row["reason"] = (error.stderr or str(error).encode()).decode(errors="replace")[:500]
    save(directory / "result.json", row)
    print(row["id"], row.get("reason", "qualified"), flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("action", choices=["lock", "validate", "replace"])
    parser.add_argument("root", type=Path)
    parser.add_argument("--tracker", type=Path)
    parser.add_argument("--dependencies", type=Path)
    parser.add_argument("--out", type=Path)
    parser.add_argument("--candidates", type=Path)
    parser.add_argument("--image")
    parser.add_argument("--ids", nargs="+", type=int)
    args = parser.parse_args()
    if args.action == "lock":
        lock(args.root, args.dependencies, args.tracker)
    elif args.action == "replace":
        replace(args.root, args.ids[0], args.out)
    else:
        args.root.mkdir(parents=True, exist_ok=True)
        rows = [dict(row, image=args.image) for row in candidates(args.candidates)
                if not args.ids or row["id"] in args.ids]
        if args.ids:
            rows.sort(key=lambda r: args.ids.index(r["id"]))
        with ThreadPoolExecutor(2) as pool:
            list(pool.map(lambda row: validate(args.root, row), rows))
