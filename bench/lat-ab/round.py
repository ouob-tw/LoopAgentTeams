"""Launch one controller in an offline container and collect its evidence."""
import argparse
import io
import json
from pathlib import Path
from hashlib import sha256
import shutil
import subprocess as sp
import tarfile
import tempfile
import time
import uuid

from bench import PROJECTS, archive, container, pack, save

HERE = Path(__file__).resolve().parent
SKILLS = ("lat", "hcom-spawn", "three-tier-testing", "lat-handover", "retro-log")


def bundle(args, row, root):
    home = root / "home"
    home.mkdir()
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
    save(home / "config.json", dict(version=args.version, commit=commit, forbidden=forbidden))
    prefix = "skills/" + args.version
    raw = sp.check_output(["git", "-C", HERE.parents[1], "archive", commit, *[f"{prefix}/{s}" for s in SKILLS]])
    with tarfile.open(fileobj=io.BytesIO(raw)) as tar:
        tar.extractall(root, filter="data")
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
        shutil.copyfile(args.install_next, home / "install-next")
    (root / "base.tar").write_bytes(archive(row))
    return pack(root)


def summarize(out, elapsed, status):
    record = out / "record"
    events = [json.loads(line) for line in (record / "events.jsonl").read_text().splitlines()]
    questions = (record / "questions.jsonl").read_text().splitlines()
    models = sorted({e["model"] for e in events if e["type"] == "usage"})
    check = [e for e in events if e["type"] == "compact"]
    if (not models or len(check) != 1 or not check[0].get("checklist") or not check[0].get("trigger")
            or not any(e["type"] == "controller_rule" for e in events)):
        raise ValueError("missing usage or compression evidence")
    save(out / "round.json", dict(status=status, elapsed_seconds=elapsed, models=models,
         skills=json.loads((record / "skills.json").read_text()), questions=len(questions),
         tokens=sum(e["tokens"] for e in events if e["type"] == "usage"),
         rule_tokens=sum(e["tokens"] for e in events if e["type"] == "controller_rule"),
         compression=check[0]))


def launch(args):
    lock = json.loads(args.lock.read_text())
    row = next(r for r in lock["selected"] if r["id"] == args.id)
    out = args.out
    out.mkdir()
    shutil.copyfile(args.issue, out / "issue.json")
    with tempfile.TemporaryDirectory(dir=out) as tmp:
        payload = bundle(args, row, Path(tmp))
    name = "lat2bench-" + uuid.uuid4().hex
    # Unpack both the bootstrap bundle and the history-free Git archive as runner.
    script = """set -e
mkdir /tmp/input
tar xf - -C /tmp/input
cp -a /tmp/input/home/. "$HOME"
tar xf /tmp/input/base.tar
exec uv run --no-project python "$HOME/inside.py"
"""
    start = time.monotonic()
    try:
        with (out / "console").open("wb") as log:
            try:
                status = sp.run([*container(name, row["image"]), "sh", "-c", script],
                                input=payload, stdout=log, stderr=sp.STDOUT, timeout=10800).returncode
            except sp.TimeoutExpired:
                sp.run(["docker", "stop", "-t", "0", name], check=True)
                status = "timeout"
        elapsed = time.monotonic() - start
        save(out / "attempt.json", dict(id=args.id, container=name, status=status, elapsed_seconds=elapsed))
        sp.run(["docker", "cp", name + ":/home/runner/record", out], check=True)
    finally:
        sp.run(["docker", "rm", "-f", name], check=True)
    if status:
        raise SystemExit(f"controller failed ({status}), retained attempt at {out}")
    summarize(out, elapsed, status)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("lock", type=Path)
    parser.add_argument("id", type=int)
    parser.add_argument("out", type=Path)
    parser.add_argument("--version", choices=["local", "next"], required=True)
    parser.add_argument("--ref", required=True)
    for key in ("controller", "issue", "other", "install-next"):
        parser.add_argument("--" + key, type=Path, required=key != "install-next")
    launch(parser.parse_args())
