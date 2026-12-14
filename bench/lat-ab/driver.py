"""Run inside the isolated snapshot. All model connections use the private socket."""
import json
import os
from pathlib import Path
import re
import select
import socket
import socketserver
import subprocess as sp
import threading
from contextlib import contextmanager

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


def run(call, read, state):
    hooks = call("hooks/list")["data"][0]
    if hooks["errors"] or not hooks["hooks"] or any(
            not h["enabled"] or h["trustStatus"] != "trusted" for h in hooks["hooks"]):
        raise RuntimeError("client did not trust installed hooks")
    thread = call("thread/start", model=MODEL, modelProvider="cpa", cwd="/work",
                  approvalPolicy="never", sandbox="danger-full-access")["thread"]["id"]
    state["controller"] = thread
    arm = json.loads((HOME / "config.json").read_text())["version"]
    skill = "lat2" if arm == "next" else "lat"
    identity = sp.check_output(["hcom", "start"], text=True)
    name = re.search(r"\[hcom:([^\]]+)\]", identity)[1]
    (RECORD / "identity").write_text(name)
    issue = (HOME / "issue.json").read_text()
    prompt = f"""Use ${skill} as the real LAT controller. Activate it, dispatch implementation,
review it independently and deliver committed changes on /work HEAD for this issue.
{issue}
This is an offline replay. Only local gh and ask are available. No remote actions.
Use ask 'question' for every question. No pushes, deployments, real services or accounts.
Use build-test/ only for board builds. Use the installed suite gate for full tests.
Your HCOM identity is {name}. Use --name {name} with hcom commands. No terminal UI.
Launch workers using hcom 1 codex --headless --tag {name}-impl --name {name} --model {MODEL} -c 'model_reasoning_effort="medium"' --yolo --hcom-prompt '...'.
Use gpt-6.3-astra medium for review and gpt-6.1-terra medium for QA. No other providers.
Child agents work here, report to you by hcom and must not spawn more agents.
End your first turn with DISPATCHED immediately after the implementation worker starts.
After resuming, check hcom events for replies. End with REVIEW_REOPEN when sending a
reviewed change back for correction. End with DONE: <result> only at delivery."""
    while True:
        answer = turn(call, read, thread, prompt)
        if state["checklist"] is None and any(
                not p.name.endswith(f"-{thread}.jsonl") for p in (CLIENT / "sessions").rglob("rollout-*.jsonl")):
            turn(call, read, thread)
            state["checklist"] = dict(review=False, verification=False, committed=False, done=False)
            prompt = "Continue the dispatched LAT task. Report DONE: <result> when delivered."
            continue
        if answer.endswith("REVIEW_REOPEN"):
            state["reopens"] += 1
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
        configure(server.server_address[1])
        try:
            with client() as pair:
                run(*pair, state)
        finally:
            sessions = CLIENT / "sessions"
            if sessions.exists():
                sessions.rename(RECORD / "sessions")
            checklist = state["checklist"]
            if checklist is not None:
                checklist["committed"] = int(sp.check_output(["git", "rev-list", "--count", "HEAD"])) > 1
                after = (RECORD / "rpc.jsonl").read_text().rsplit('"type":"contextCompaction"', 1)[-1]
                for line in after.splitlines()[1:]:
                    msg = json.loads(line)
                    item = msg.get("params", {}).get("item", {})
                    if msg.get("method") == "item/completed" and item.get("exitCode") == 0:
                        command = item.get("command", "")
                        checklist["review"] |= "hcom" in command and "gpt-6.3-astra" in command
                        checklist["verification"] |= bool(re.search(r"pytest|bun test|vitest|suite-gate.py (affected|run)", command))
            export(RECORD, **state)


if __name__ == "__main__":
    main()
