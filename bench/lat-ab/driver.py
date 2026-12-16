"""Run inside the isolated snapshot. All model connections use the private socket."""
import json
import os
from pathlib import Path
import re
import select
import time
import uuid
import socket
import socketserver
import subprocess as sp
import threading
from contextlib import contextmanager
from datetime import datetime, timezone

from telemetry import export, rows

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
        interrupts = set()

        def read():
            line = proc.stdout.readline()
            if not line:
                raise RuntimeError("client exited")
            msg = json.loads(line)
            with (RECORD / "rpc.jsonl").open("a") as log:
                log.write(line)
            if msg.get("id") in interrupts:
                # A natural turn end can race the interrupt. Its own completion
                # and the subsequent compaction must still both be observed.
                interrupts.remove(msg["id"])
                return {}
            if "error" in msg:
                raise RuntimeError("client request failed, inspect rpc.jsonl")
            return msg

        def call(method, wait=True, **params):
            call.serial += 1
            print(json.dumps(dict(id=call.serial, method=method, params=params)), file=proc.stdin, flush=True)
            if not wait:
                interrupts.add(call.serial)
                return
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
request_max_retries = 2
stream_max_retries = 2
[features]
multi_agent = false
''')
    with client() as (call, _), config.open("a") as stream:
        for h in call("hooks/list")["data"][0]["hooks"]:
            if h["sourcePath"] == str(CLIENT / "hooks.json"):
                print(f'[hooks.state.{json.dumps(h["key"])}]\ntrusted_hash = "{h["currentHash"]}"', file=stream)


def turn(call, read, thread, prompt=None, watch_dispatch=False):
    interrupted = False
    if prompt is None:
        call("thread/compact/start", threadId=thread)
    else:
        active = call("turn/start", threadId=thread, input=[dict(type="text", text=prompt)])["turn"]["id"]
    compacted = False
    answer = ""
    while True:
        msg = read()
        p = msg.get("params", {})
        if p.get("threadId") != thread:
            continue
        if msg["method"] == "item/completed":
            item = p["item"]
            if (watch_dispatch and not interrupted and item["type"] == "commandExecution"
                    and dispatched(RECORD, thread)):
                # Do not wait for either arm to volunteer an end-of-turn marker.
                # Submit asynchronously so turn/completed cannot be eaten by call().
                (RECORD / "dispatch.json").write_text(json.dumps(dict(
                    turn=active, item=item["id"], at_ms=msg.get("emittedAtMs"))))
                call("turn/interrupt", wait=False, threadId=thread, turnId=active)
                interrupted = True
            if item["type"] == "agentMessage":
                answer = item["text"].strip()
            if item["type"] == "contextCompaction":
                compacted = True
        if msg["method"] == "turn/completed":
            if interrupted and p["turn"]["status"] == "interrupted":
                return "DISPATCHED"
            if p["turn"]["status"] != "completed" or (prompt is None and not compacted):
                raise RuntimeError("incomplete turn or unconfirmed compaction")
            return answer


def checkpoint(state):
    tmp = RECORD / "state.tmp"
    tmp.write_text(json.dumps(state))
    tmp.replace(RECORD / "state.json")


def dispatched(record, thread):
    return (any(not p.name.endswith(f"-{thread}.jsonl")
                for p in (record / "sessions").rglob("rollout-*.jsonl"))
            or any(p.stat().st_size for p in (record / "projects").rglob("*.jsonl")))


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
    name = os.environ["HCOM_INSTANCE_NAME"]
    issue = (HOME / "issue.json").read_text()
    routing = ("For frontend use claude-sonnet-5-5 medium, complex frontend claude-opus-5-5 medium, "
               "security claude-opus-5-5 high. Use HCOM_TASK=<route> TERM=xterm-256color hcom 1 claude --headless --go "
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
For raw hcom launches prefix HCOM_TASK=<route> as required by the installed hooks.
If advisors deadlock and agy is unavailable, use ask for the user question and retain the ballot record.
For JS dependencies link /opt/board/node_modules under board or /opt/spotify/node_modules in the Spotify root.
Use uv run --no-project python for installed Python dependencies.
Launch ordinary backend workers using HCOM_TASK=backend TERM=xterm-256color hcom 1 codex --headless --go --tag {name}-impl --name {name} --model {MODEL} -c 'model_reasoning_effort="medium"' --yolo --hcom-prompt '...'.
Use gpt-6.3-astra medium for complex backend implementation and review. Follow QA exceptions in the table. No other providers.
Child agents work here, report to you by hcom and must not spawn more agents.
Read each skill or rule file in a separate command, without unrelated output.
Use a dedicated command for verification. Begin only independent reviewer prompts with [LAT-REVIEW]. End your first turn with DISPATCHED immediately after the implementation worker starts.
After resuming, check hcom events for replies. End with REVIEW_REOPEN when sending a
reviewed change back for correction. End with DONE: <result> only at delivery."""
    while True:
        answer = turn(call, read, thread, prompt, watch_dispatch=state["checklist"] is None)
        if answer.endswith("REVIEW_REOPEN"):
            state["reopens"] += 1
            checkpoint(state)
        if state["checklist"] is None:
            deadline = time.monotonic() + (15 if answer.endswith("DISPATCHED") else 0)
            while not dispatched(RECORD, thread):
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
                raise SystemExit(87)  # Work failure before dispatch, all checklist items missed.
            state["checklist"]["done"] = True
            return
        if re.search(r"(?m)^(DECIDE:|QUESTION:)", answer) or answer.endswith(("?", "？")):
            prompt = sp.check_output(["ask", answer], text=True)
        else:
            prompt = "Continue. Check worker reports and finish the local task."


def configure_claude(port):
    (HOME / "relay-port").write_text(f"{port}\n")
    (RECORD / "projects").mkdir()
    (HOME / ".claude/projects").symlink_to(RECORD / "projects")
    # Only a fresh container profile. Never overwrite existing user state.
    with (HOME / ".claude/.claude.json").open("x") as profile:
        json.dump(dict(hasCompletedOnboarding=True, theme="dark", bypassPermissionsModeAccepted=True,
                       projects={"/work": {"hasTrustDialogAccepted": True}}), profile)


def boundaries(projects, session):
    return sum(row.get("type") == "system" and row.get("subtype") == "compact_boundary"
               for path in projects.rglob(session + ".jsonl") for row in rows(path))


def tickets_ready(answer):
    # LAT may add a DONE prefix or append an outstanding decision after the marker.
    return answer.endswith("TICKETS_READY") or bool(re.search(r"(?m)^[ \t]*(?:DONE:[ \t]*)?TICKETS_READY\b", answer))


def run_spec(state, config, name):
    session = str(uuid.uuid4())
    state["controller"] = session
    checkpoint(state)
    (RECORD / "spec-controller").write_text(session)
    skill = "lat2" if config["version"] == "next" else "lat"
    prompt = f"""Use the installed /{skill} as the real controller for a full multi-ticket project.
Treat the following as user requirements and design inputs. Start from discussion, write a fresh Spec
and consensus, get independent Spec review, confirm via ask, split into tickets, dispatch implementation,
independent review and QA for each, then locally merge and verify on /work HEAD. Follow your installed
workflow. Retain Spec, consensus, tickets, reviews, QA and merge evidence in $HOME/record/flow.
{(HOME / "issue.json").read_text()}
Offline replay only. No external actions, real hosts, devices, accounts, deployments or pushes.
Only parent gh issue view/edit/comment/close is available. Use local Markdown for all new issues.
Use ask 'question' for every question. Its excerpts represent the user's requirements. The user
authorizes proceeding with a matching Spec locally after confirmation. Record mismatches and gaps.
No agy. If advisors deadlock preserve the ballot and use ask. Your HCOM identity is {name}.
Use --name {name}, HCOM_TASK=<route> TERM=xterm-256color and headless --go HCOM workers with the
installed spawn table. Use only Claude and Codex. Workers report to you and must not spawn agents.
Use /opt/spotify/node_modules via symlink for Spotify, uv run --no-project python for installed packages.
Use installed suite gate for full tests. Do not edit installed skills. Commit changes only in /work.
Stop after ticket creation. Do not start implementation until the next phase. End with TICKETS_READY.
End with REVIEW_REOPEN when returning reviewed work for correction.
After resumption check hcom events for replies. End with DONE: <result> only at final delivery."""
    (RECORD / "flow").mkdir()
    projects = RECORD / "projects"
    first = True
    while True:
        cmd = ["claude", "-p", "--model", "claude-opus-5-5", "--effort", "medium",
               "--dangerously-skip-permissions", "--output-format", "json",
               "--session-id" if first else "--resume", session, prompt]
        result = json.loads(sp.check_output(cmd, text=True))
        with (RECORD / "turns.jsonl").open("a") as log:
            print(json.dumps(result), file=log)
        if result["session_id"] != session or result.get("is_error"):
            raise RuntimeError("Claude turn failed")
        first = False
        answer = result.get("result", "").strip()
        if answer.endswith("REVIEW_REOPEN"):
            state["reopens"] += 1
            checkpoint(state)
        if prompt == "/compact":
            if boundaries(projects, session) != previous + 1:
                raise RuntimeError("unconfirmed forced compaction")
            (RECORD / "compact-time").write_text(datetime.now(timezone.utc).isoformat())
            prompt = "Resume the full LAT project from its records and deliver locally. End with DONE: <result>."
            if pending:
                prompt += "\nUser proxy excerpt:\n" + pending
        elif tickets_ready(answer) and not (RECORD / "compact-time").exists():
            pending = (sp.check_output(["ask", answer], text=True)
                       if re.search(r"(?m)^(DECIDE:|QUESTION:)", answer) else "")
            previous = boundaries(projects, session)
            prompt = "/compact"
        elif re.search(r"(?m)^DONE:", answer):
            return
        elif re.search(r"(?m)^(DECIDE:|QUESTION:)", answer) or answer.endswith(("?", "？")):
            prompt = "User proxy excerpt:\n" + sp.check_output(["ask", answer], text=True)
        else:
            prompt = "Continue the full local workflow. End with TICKETS_READY before implementation or DONE: at delivery."


def main():
    identity = sp.check_output(["hcom", "start"], text=True)
    name = re.search(r"\[hcom:([^\]]+)\]", identity)[1]
    (RECORD / "identity").write_text(name)
    os.environ["HCOM_INSTANCE_NAME"] = name
    state = dict(controller=None, checklist=None, reopens=0)
    with socketserver.ThreadingTCPServer(("127.0.0.1", 0), Tunnel) as server:
        server.daemon_threads = True
        threading.Thread(target=server.serve_forever, daemon=True).start()
        (RECORD / "sessions").mkdir()
        (CLIENT / "sessions").symlink_to(RECORD / "sessions")
        if Path("/usr/local/bin/claude").exists():
            configure_claude(server.server_address[1])
        configure(server.server_address[1])
        try:
            config = json.loads((HOME / "config.json").read_text())
            if config.get("spec"):
                run_spec(state, config, name)
            else:
                with client() as pair:
                    run(*pair, state)
        finally:
            checklist = state["checklist"]
            if checklist is not None:
                checklist["committed"] = int(sp.check_output(["git", "rev-list", "--count", "HEAD"])) > 1
                checkpoint(state)
            export(RECORD, **state)


if __name__ == "__main__":
    main()
