"""Launch one controller in an offline container and collect its evidence."""
import argparse
from contextlib import nullcontext
from transport import bridge
from telemetry import export
import json
from pathlib import Path
from hashlib import sha256
import shutil
import subprocess as sp
import tempfile
import time
import uuid

from bench import PROJECTS, archive, container, pack, save, unpack

HERE = Path(__file__).resolve().parent
SKILLS = ("lat", "hcom-spawn", "three-tier-testing", "lat-handover", "retro-log")


def bundle(args, row, root):
    home = root / "home"
    home.mkdir()
    if not args.other.is_file():
        raise ValueError("provide an existing other-round marker")
    content = args.issue.read_bytes()
    if sha256(content).hexdigest() != row["issue_sha256"]:
        raise ValueError("changed issue")
    tracker = json.loads(content)
    if tracker["number"] != row["issue"]:
        raise ValueError("wrong issue")
    save(home / "issue.json", {k: tracker[k] for k in ("number", "title", "body", "comments", "state")})
    forbidden = [str(Path.home() / project) for project in PROJECTS.values()]
    forbidden += [str(args.lock.resolve()), str(args.other.resolve()), "/var/run/docker.sock",
                  "/home/runner/.config/gh/hosts.yml", "/root/.config/gh/hosts.yml"]
    commit = sp.check_output(["git", "-C", HERE.parents[1], "rev-parse", "--verify", args.ref + "^{commit}"], text=True).strip()
    save(home / "config.json", dict(version=args.version, commit=commit, forbidden=forbidden, spec=bool(row.get("tickets"))))
    prefix = "skills/" + args.version
    raw = sp.check_output(["git", "-C", HERE.parents[1], "archive", commit, *[f"{prefix}/{s}" for s in SKILLS]])
    unpack(raw, root)
    (home / ".agents").mkdir()
    (root / prefix).rename(home / ".agents/skills")
    (root / "skills").rmdir()
    (home / "bin").mkdir()
    for name in ("gh", "ask"):
        shutil.copyfile(HERE / "tracker.py", home / "bin" / name)
        (home / "bin" / name).chmod(0o755)
    shutil.copyfile(HERE / "inside.py", home / "inside.py")
    shutil.copyfile(args.controller, home / "controller")
    if args.version == "next":
        for skill in SKILLS:
            (home / ".agents/skills" / skill).rename(home / ".agents/skills" / (skill + "2"))
        # The pinned v2 router requires the legacy hook for inactive sessions.
        raw = sp.check_output(["git", "-C", HERE.parents[1], "archive", commit, "skills/local/lat/scripts"])
        unpack(raw, root)
        (root / "skills/local/lat").rename(home / ".agents/skills/lat")
    if getattr(args, "budget", None):
        for script in ("driver.py", "telemetry.py", "gate.py"):
            shutil.copyfile(HERE / script, home / script)
    (root / "base.tar").write_bytes(archive(row))
    return pack(root)


def summarize(out, elapsed, status):
    record = out / "record"

    def lines(name):
        path = record / name
        return path.read_bytes().splitlines() if path.exists() else []

    events = []
    malformed = False
    for line in lines("events.jsonl"):
        try:
            events.append(json.loads(line))
        except (json.JSONDecodeError, UnicodeDecodeError):
            malformed = True
    models = sorted({e["model"] for e in events if e["type"] == "usage"})
    check = [e for e in events if e["type"] == "compact"]
    skills = record / "skills.json"

    def total(kind):
        values = [e["tokens"] for e in events if e["type"] == kind]
        return sum(values) if values else None

    metrics = dict(status=status, elapsed_seconds=elapsed, models=models or None,
                   skills=json.loads(skills.read_text()) if skills.exists() else None,
                   questions=len(lines("questions.jsonl")), tokens=total("usage"),
                   rule_tokens=total("controller_rule"),
                   compression=check[0] if len(check) == 1 and check[0].get("checklist")
                   and check[0].get("trigger") else None)
    if (record / "spec-controller").exists():
        # Codex-only metrics have no equivalent in the Claude CLI.
        metrics.pop("rule_tokens")
        metrics.pop("compression")
        metrics["forced_compaction"] = (record / "compact-time").exists()
    if (record / "resources.json").is_file():
        metrics["peak"] = json.loads((record / "resources.json").read_text())
    elif not status:
        metrics["peak"] = None
    metrics["agy_deadlocks"] = [
        p.name for p in sorted((record / "decisions").glob("*.md"))
        if any(line.startswith("- 4 agy ") and " failed must_ask=" in line
               for line in p.read_text().splitlines())]
    metrics["review_reopens"] = next((e["count"] for e in events if e["type"] == "review_reopens"), 0)
    if (record / "state.json").exists() and "compression" in metrics:
        metrics["missed_rules"] = (4 - sum(metrics["compression"]["checklist"].values())
                                   if metrics["compression"] else 4)
        metrics["scored_seconds"] = 10800 if status else elapsed
    metrics["missing"] = [key for key, value in metrics.items() if value is None]
    if malformed:
        metrics["missing"].append("truncated events")
    save(out / "round.json", metrics)
    if metrics["missing"] and not status:
        raise ValueError(f"incomplete round evidence: {metrics['missing']}")


def launch(args):
    lock = json.loads(args.lock.read_text())
    row = next(r for r in lock["selected"] if r["id"] == args.id)
    out = args.out
    out.mkdir()
    start = time.monotonic()
    name = "lat2bench-924-" + uuid.uuid4().hex
    state = dict(id=args.id, container=name, status="bootstrap failed")
    save(out / "attempt.json", dict(state, status="started"))
    try:
        execute(args, row, out, name, state)
    finally:
        state.setdefault("elapsed_seconds", time.monotonic() - start)
        save(out / "attempt.json", state)


def execute(args, row, out, name, state):
    shutil.copyfile(args.issue, out / "issue.json")
    with tempfile.TemporaryDirectory(dir=out) as tmp:
        payload = bundle(args, row, Path(tmp))
    # Unpack both the bootstrap bundle and the history-free Git archive as runner.
    script = """set -e
mkdir /tmp/input
tar xf - -C /tmp/input
cp -a /tmp/input/home/. "$HOME"
tar xf /tmp/input/base.tar
exec uv run --no-project python "$HOME/inside.py"
"""
    start = time.monotonic()
    save(out / "recovery.json", dict(container=name, source="/home/runner/record"))
    budget = getattr(args, "budget", None)
    channel = bridge(budget, args.binary, args.gate, getattr(args, "claude", None)) if budget else nullcontext([])
    state["status"] = "interrupted"
    with channel as mounts, (out / "console").open("wb") as log:
        command = container(name, row)
        command[2:2] = mounts
        with tempfile.TemporaryFile() as src:
            src.write(payload)
            src.seek(0)
            proc = sp.Popen([*command, "sh", "-c", script], stdin=src, stdout=log, stderr=sp.STDOUT)
        with proc:
            while True:
                try:
                    proc.wait(timeout=1)
                    status = proc.returncode
                    break
                except sp.TimeoutExpired:
                    if time.monotonic() - start >= 10800 or (budget and budget.stopped()):
                        sp.run(["docker", "stop", "-t", "0", name], check=True)
                        status = (budget.reason or "batch stopped") if budget and budget.stopped() else "timeout"
                        break
        if budget:
            if status == 86:
                budget.halt("isolation")
            save(out / "transport.json", budget.record())
        elapsed = time.monotonic() - start
        state.update(status=status, elapsed_seconds=elapsed)
        sp.run(["docker", "cp", name + ":/home/runner/record", out], check=True)
        if budget:
            isolation = out / "record/isolation.json"
            if isolation.exists() and not all(json.loads(isolation.read_text()).values()):
                budget.halt("isolation")
                save(out / "transport.json", budget.record())
        sp.run(["docker", "rm", "-f", name], check=True)
    if budget and status and (out / "record/state.json").exists():
        export(out / "record", **json.loads((out / "record/state.json").read_text()))
    summarize(out, elapsed, status)
    if status:
        raise SystemExit(f"controller failed ({status}), retained attempt at {out}")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("lock", type=Path)
    parser.add_argument("id", type=int)
    parser.add_argument("out", type=Path)
    parser.add_argument("--version", choices=["local", "next"], required=True)
    parser.add_argument("--ref", required=True)
    for key in ("controller", "issue", "other"):
        parser.add_argument("--" + key, type=Path, required=True)
    launch(parser.parse_args())
