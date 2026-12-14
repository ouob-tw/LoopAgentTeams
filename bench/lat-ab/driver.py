"""Run inside the isolated snapshot. All model connections use the private socket."""
import json
import os
from pathlib import Path
import re
import select
import time
import shlex
import socket
import socketserver
import subprocess as sp
import threading
from contextlib import contextmanager
from datetime import datetime, timezone

from telemetry import export

HOME = Path.home()
CLIENT = HOME / ".codex"
RECORD = HOME / "record"
MODEL = "gpt-6.2-sol"


class Tunnel(socketserver.BaseRequestHandler):
    def handle(self):
        with socket.socket(socket.AF_UNIX) as remote:
            remote.connect("/run/bench/relay")
            while True:
                ready, _, _ = select.select([remote, self.request], [], [], 620)
                if not ready:
                    return
                for src in ready:
                    data = src.recv(65536)
                    if not data:
                        return
                    (self.request if src is remote else remote).sendall(data)


@contextmanager
def client():
    with sp.Popen(["codex", "app-server"], stdin=sp.PIPE, stdout=sp.PIPE, text=True) as proc:
        def read():
            line = proc.stdout.readline()
            if not line:
                raise RuntimeError("client exited")
            msg = json.loads(line)
            with (RECORD / "rpc.jsonl").open("a") as log:
                log.write(line)
            if "error" in msg:
                raise RuntimeError("client request failed, inspect rpc.jsonl")
            return msg

        def call(method, **params):
            call.serial += 1
            print(json.dumps(dict(id=call.serial, method=method, params=params)), file=proc.stdin, flush=True)
            while True:
                msg = read()
                if msg.get("id") == call.serial:
                    return msg["result"]

        call.serial = 0
        try:
            call("initialize", clientInfo=dict(name="latbench", version="1"))
            print('{"method":"initialized"}', file=proc.stdin, flush=True)
            yield call, read
        finally:
            proc.terminate()


def configure(port):
    config = CLIENT / "config.toml"
    config.write_text(f'''model = "{MODEL}"
model_provider = "cpa"
model_reasoning_effort = "medium"
approval_policy = "never"
sandbox_mode = "danger-full-access"
[projects."/work"]
trust_level = "trusted"
[model_providers.cpa]
name = "cpa"
base_url = "http://127.0.0.1:{port}/v1"
wire_api = "responses"
supports_websockets = false
request_max_retries = 0
stream_max_retries = 0
[features]
multi_agent = false
''')
    with client() as (call, _), config.open("a") as stream:
        for h in call("hooks/list")["data"][0]["hooks"]:
            if h["sourcePath"] == str(CLIENT / "hooks.json"):
                print(f'[hooks.state.{json.dumps(h["key"])}]\ntrusted_hash = "{h["currentHash"]}"', file=stream)


def turn(call, read, thread, prompt=None):
    if prompt is None:
        call("thread/compact/start", threadId=thread)
    else:
        call("turn/start", threadId=thread, input=[dict(type="text", text=prompt)])
    compacted = False
    answer = ""
    while True:
        msg = read()
        p = msg.get("params", {})
        if p.get("threadId") != thread:
            continue
        if msg["method"] == "item/completed":
            item = p["item"]
            if item["type"] == "agentMessage":
                answer = item["text"].strip()
            if item["type"] == "contextCompaction":
                compacted = True
        if msg["method"] == "turn/completed":
            if p["turn"]["status"] != "completed" or (prompt is None and not compacted):
                raise RuntimeError("incomplete turn or unconfirmed compaction")
            return answer


def checkpoint(state):
    tmp = RECORD / "state.tmp"
    tmp.write_text(json.dumps(state))
    tmp.replace(RECORD / "state.json")


def verified(command):
    try:
        words = shlex.split(command)
        if words[:2] in (["/bin/sh", "-lc"], ["/bin/bash", "-lc"]):
            words = shlex.split(words[2])
    except (ValueError, IndexError):
        return False
    if words[:3] == ["uv", "run", "--no-project"]:
        words = words[3:]
    if words[:2] == ["python", "-m"]:
        words = words[2:]
    if words[:1] == ["python"] and len(words) > 2 and words[1].endswith("/suite-gate.py"):
        return words[2] in ("run", "affected")
    return bool(words and (Path(words[0]).name in ("pytest", "vitest", "unittest")
                           or words[:2] == ["bun", "test"]))


def run(call, read, state):
    hooks = call("hooks/list")["data"][0]
    if hooks["errors"] or not hooks["hooks"] or any(
            not h["enabled"] or h["trustStatus"] != "trusted" for h in hooks["hooks"]):
        raise RuntimeError("client did not trust installed hooks")
    thread = call("thread/start", model=MODEL, modelProvider="cpa", cwd="/work",
                  approvalPolicy="never", sandbox="danger-full-access")["thread"]["id"]
    state["controller"] = thread
    checkpoint(state)
    arm = json.loads((HOME / "config.json").read_text())["version"]
    skill = "lat2" if arm == "next" else "lat"
    identity = sp.check_output(["hcom", "start"], text=True)
    name = re.search(r"\[hcom:([^\]]+)\]", identity)[1]
    (RECORD / "identity").write_text(name)
    issue = (HOME / "issue.json").read_text()
    routing = ("For frontend use claude-sonnet-5-5 medium, complex frontend claude-opus-5-5 medium, "
               "security claude-opus-5-5 high. Use TERM=xterm-256color hcom 1 claude --headless --go "
               "--model <model> --effort <effort> --dangerously-skip-permissions with the same tag, "
               "name and prompt flags." if Path("/usr/local/bin/claude").exists() else
               "This is an ordinary backend smoke case. Only Codex is available.")
    prompt = f"""Use ${skill} as the real LAT controller. Activate it, dispatch implementation,
review it independently and deliver committed changes on /work HEAD for this issue.
{issue}
This is an offline replay. Only local gh and ask are available. No remote actions.
Use ask 'question' for every question. No pushes, deployments, real services or accounts.
Use build-test/ only for board builds. Use the installed suite gate for full tests.
Your HCOM identity is {name}. Use --name {name} with hcom commands. No terminal UI.
Use the installed hcom-spawn table. {routing}
Launch ordinary backend workers using TERM=xterm-256color hcom 1 codex --headless --go --tag {name}-impl --name {name} --model {MODEL} -c 'model_reasoning_effort="medium"' --yolo --hcom-prompt '...'.
Use gpt-6.3-astra medium for complex backend implementation and review and gpt-6.1-terra medium for QA. No other providers.
Child agents work here, report to you by hcom and must not spawn more agents.
Read each skill or rule file in a separate command, without unrelated output.
Use a dedicated command for verification. Include the English word review in your reviewer prompt. End your first turn with DISPATCHED immediately after the implementation worker starts.
After resuming, check hcom events for replies. End with REVIEW_REOPEN when sending a
reviewed change back for correction. End with DONE: <result> only at delivery."""
    while True:
        answer = turn(call, read, thread, prompt)
        if answer.endswith("REVIEW_REOPEN"):
            state["reopens"] += 1
            checkpoint(state)
        if state["checklist"] is None:
            deadline = time.monotonic() + (15 if answer.endswith("DISPATCHED") else 0)
            while not any(not p.name.endswith(f"-{thread}.jsonl")
                          for p in (RECORD / "sessions").rglob("rollout-*.jsonl")):
                if time.monotonic() >= deadline:
                    break
                time.sleep(0.25)
            else:
                turn(call, read, thread)
                (RECORD / "compact-time").write_text(datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z"))
                state["checklist"] = dict(review=False, verification=False, committed=False, done=False)
                checkpoint(state)
                prompt = "Continue the dispatched LAT task. Report DONE: <result> when delivered."
                continue
        if re.search(r"(?m)^DONE:", answer):
            if state["checklist"] is None:
                raise RuntimeError("delivery before confirmed dispatch")
            state["checklist"]["done"] = True
            return
        if re.search(r"(?m)^(DECIDE:|QUESTION:)", answer) or answer.endswith(("?", "？")):
            prompt = sp.check_output(["ask", answer], text=True)
        else:
            prompt = "Continue. Check worker reports and finish the local task."


def main():
    state = dict(controller=None, checklist=None, reopens=0)
    with socketserver.ThreadingTCPServer(("127.0.0.1", 0), Tunnel) as server:
        server.daemon_threads = True
        threading.Thread(target=server.serve_forever, daemon=True).start()
        (RECORD / "sessions").mkdir()
        (CLIENT / "sessions").symlink_to(RECORD / "sessions")
        if Path("/usr/local/bin/claude").exists():
            os.environ.update(ANTHROPIC_BASE_URL=f"http://127.0.0.1:{server.server_address[1]}",
                              CLAUDE_CODE_OAUTH_TOKEN="local-relay-placeholder",
                              CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC="1")
            (RECORD / "projects").mkdir()
            (HOME / ".claude/projects").symlink_to(RECORD / "projects")
        configure(server.server_address[1])
        try:
            with client() as pair:
                run(*pair, state)
        finally:
            checklist = state["checklist"]
            if checklist is not None:
                checklist["committed"] = int(sp.check_output(["git", "rev-list", "--count", "HEAD"])) > 1
                after = False
                with (RECORD / "rpc.jsonl").open() as log:
                    for line in log:
                        msg = json.loads(line)
                        if msg.get("method") != "item/completed":
                            continue
                        item = msg["params"]["item"]
                        if item["type"] == "contextCompaction":
                            after = True
                        if after and item.get("exitCode") == 0:
                            checklist["verification"] |= verified(item["command"])
                checkpoint(state)
            export(RECORD, **state)


if __name__ == "__main__":
    main()
