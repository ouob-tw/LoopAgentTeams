"""Agent-side bootstrap. Receives no lock, original fixes or host client state."""
import json
import os
from pathlib import Path
import shutil
import socket
import subprocess as sp
import sys
import threading
from concurrent.futures import ThreadPoolExecutor

home = Path.home()
record = home / "record"
record.mkdir()
config = json.loads((home / "config.json").read_text())
skills = home / ".agents/skills"
env = os.environ
env.update(PATH=f"{home}/bin:{env['PATH']}", CODEX_HOME=str(home / ".codex"),
           CLAUDE_CONFIG_DIR=str(home / ".claude"), HCOM_DIR=str(home / ".hcom"))
for key in ("CODEX_HOME", "CLAUDE_CONFIG_DIR", "HCOM_DIR"):
    Path(env[key]).mkdir()
(home / ".claude/skills").symlink_to(skills)
(home / ".codex/skills").symlink_to(skills)


def call(*args):
    return sp.check_output(args, text=True).strip()


def save(name, obj):
    (record / name).write_text(json.dumps(obj, ensure_ascii=False, indent=2))


call("git", "init", "-q")
call("git", "config", "user.name", "Benchmark")
call("git", "config", "user.email", "bench@localhost")
call("git", "add", "-f", ".")
call("git", "commit", "-qm", "Initial snapshot")
base = call("git", "rev-parse", "HEAD")
# A hard stop skips the driver finalizer. Keep a commit witness outside the tree.
if (home / "driver.py").exists():
    witness = Path(".git/hooks/post-commit")
    witness.write_text('#!/bin/sh\ngit rev-parse HEAD > "$HOME/record/commit-observed"\n')
    witness.chmod(0o755)
checks = {path: not os.access(path, os.R_OK) for path in config["forbidden"]}
checks.update(no_remote=not call("git", "remote"), history=call("git", "rev-list", "--count", "HEAD") == "1",
              no_tokens=not any(k in env for k in ("GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN")),
              loopback_only=all(name == "lo" for _, name in socket.if_nameindex()),
              fake_tracker=shutil.which("gh") == str(home / "bin/gh"),
              hcom=bool(call("hcom", "--version")))
try:
    socket.getaddrinfo("api.github.com", 443)
    checks["tracker_unreachable"] = False
except OSError:
    checks["tracker_unreachable"] = True
save("isolation.json", checks)
if not all(checks.values()):
    sys.exit(86)

suffix = "2" if config["version"] == "next" else ""
session = ["uv", "run", "--no-project", "python"]
if suffix:
    session.extend([skills / "lat2/scripts/lat.py", "session"])
else:
    session.append(skills / "lat/scripts/lat-session.py")
gate = skills / f"three-tier-testing{suffix}/scripts/suite-gate.py"
if (home / "gate.py").exists():
    gate.rename(gate.with_name("suite-gate-core.py"))
    shutil.copyfile(home / "gate.py", gate)
for client, path in (("claude", home / ".claude/settings.json"), ("codex", home / ".codex/hooks.json")):
    call(*session, "install", "--client", client)
    data = json.loads(path.read_text())
    spawn = skills / f"hcom-spawn{suffix}/scripts"
    for tool in (spawn / "block-broadcast.py", spawn / "block-start-ack.py", spawn / "spawn-guard.py", f"{gate} hook"):
        data["hooks"]["PreToolUse"].append(dict(matcher="Bash", hooks=[
            dict(type="command", command=f"uv run --no-project python {tool}")]))
    path.write_text(json.dumps(data))
    save(client + "-hooks.json", data)
save("arm.json", dict(version=config["version"], commit=config["commit"]))
save("skills.json", {str(p): config["commit"] for p in skills.iterdir()})
(record / "questions.jsonl").touch()
# Preserve ballots even if the host enforces the deadline before normal exit.
(record / "decisions").mkdir()
Path(".lat").mkdir(exist_ok=True)
with Path(".git/info/exclude").open("a") as exclude:
    exclude.write("\n/.lat/\n")
Path(".lat/decisions").symlink_to(record / "decisions")


def monitor(stop):
    cgroup = Path("/sys/fs/cgroup")
    peak = {}
    while True:
        for key in ("pids", "memory"):
            current = int((cgroup / f"{key}.current").read_text())
            high = cgroup / f"{key}.peak"
            observed = int(high.read_text()) if high.exists() else current
            peak[key] = max(peak.get(key, 0), current, observed)
            peak[key + "_limit"] = int((cgroup / f"{key}.max").read_text())
        tmp = record / "resources.tmp"
        tmp.write_text(json.dumps(peak))
        tmp.replace(record / "resources.json")
        if stop.is_set():
            return
        stop.wait(.2)


stop = threading.Event()
with ThreadPoolExecutor(1) as pool:
    watch = pool.submit(monitor, stop)
    try:
        status = sp.run(["sh", home / "controller"]).returncode
    finally:
        stop.set()
        save("git.json", dict(status=call("git", "status", "--porcelain"),
                              branches=call("git", "branch", "-a")))
        watch.result()
with (record / "delivery.patch").open("wb") as out:
    sp.run(["git", "diff", "--binary", base, "HEAD"], stdout=out, check=True)
save("commits.json", call("git", "log", "--oneline", base + "..HEAD").splitlines())
sys.exit(status)
