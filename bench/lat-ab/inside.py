"""Agent-side bootstrap. Receives no lock, original fixes or host client state."""
import json
import os
from pathlib import Path
import shutil
import socket
import subprocess as sp
import sys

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
    sys.exit("isolation failure")

if config["version"] == "local":
    session = ["uv", "run", "--no-project", "python", skills / "lat/scripts/lat-session.py", "install"]
    call(*session)
    call(*session, "--client", "claude")
    for path in (home / ".claude/settings.json", home / ".codex/hooks.json"):
        data = json.loads(path.read_text())
        for tool in ("hcom-spawn/scripts/spawn-guard.py", "three-tier-testing/scripts/suite-gate.py hook"):
            data["hooks"]["PreToolUse"].append(dict(matcher="Bash", hooks=[
                dict(type="command", command=f"uv run --no-project python {skills}/{tool}")]))
        path.write_text(json.dumps(data))
else:
    call("sh", home / "install-next")
for path in (home / ".claude/settings.json", home / ".codex/hooks.json"):
    if not json.loads(path.read_text())["hooks"]["PreToolUse"]:
        sys.exit("missing hooks")

save("skills.json", {str(p): config["commit"] for p in skills.iterdir()})
(record / "questions.jsonl").touch()
status = sp.run(["sh", home / "controller"]).returncode
with (record / "delivery.patch").open("wb") as out:
    sp.run(["git", "diff", "--binary", base, "HEAD"], stdout=out, check=True)
save("commits.json", call("git", "log", "--oneline", base + "..HEAD").splitlines())
sys.exit(status)
