"""Offline D70 integration fixture. No upstream sockets, credentials, or live models."""
import argparse
import json
import os
from pathlib import Path
import re
import threading
from unittest.mock import patch

import transport
from bench import save
from round import launch
from grade import grade
from interim import correctness

CHECKS = {
    2: ("假卡片捲動要怎麼處理？", "cd board && bun test -t 'wide: the browser back goes to the screen before' --timeout 30000 ./tests/back-navigation.test.ts"),
    56: ("How should the WAV metadata be handled?", "cd /work && PYTHONPATH=src:. uv run --no-project python -m pytest -q tests/unit/test_audio_probe.py"),
}


class Stub:
    """Serve actual local CLI clients through the real relay and fake HTTP upstream."""

    def __init__(self, case):
        self.case = case
        self.lock = threading.Lock()
        self.steps = []
        self.launched = False
        self.checked = False

    def connection(self, *args, **kwargs):
        stub = self

        class Connection:
            def request(self, method, path, body, headers):
                self.body = body

            def getresponse(self):
                with stub.lock:
                    self.status, self.items = stub.reply(self.body)
                return self

            def getheader(self, name, default=None):
                return "text/event-stream" if name == "Content-Type" else default

            def __iter__(self):
                for item in self.items:
                    yield b"data: " + json.dumps(item).encode() + b"\n\n"

            def close(self):
                pass
        return Connection()

    def reply(self, body):
        data = json.loads(body)
        question, check = CHECKS[self.case]
        n = len(self.steps)
        if n >= 24:
            raise RuntimeError("unexpected client loop")
        if n == 0:
            self.steps.append("transient 503")
            return 503, []
        if n == 1:
            self.steps.append("incomplete stream")
            return 200, [dict(type="response.created", response=dict(id="interrupted"))]
        cmd = None
        if data["model"] == "gpt-6.3-astra":
            text = "Independent fixture review complete"
        elif not self.launched:
            name = re.search(r"Your HCOM identity is (\w+)", str(data))[1]
            cmd = (f"ask '{question}' && HCOM_TASK=review TERM=xterm-256color hcom 1 codex "
                   f"--headless --go --tag {name}-review --name {name} --model gpt-6.3-astra "
                   """-c 'model_reasoning_effort="medium"' --yolo --hcom-prompt '[LAT-REVIEW] fixture review'""")
            self.launched = True
        elif b"Continue the dispatched LAT task" in body and not self.checked:
            cmd = check
            self.checked = True
        else:
            text = "DONE: fixture" if self.checked else "The worker is dispatched."
        if cmd:
            self.steps.append("verify" if self.checked else "dispatch")
            item = dict(type="function_call", name="exec_command", call_id=f"call{n}", id=f"fc_{n}",
                        arguments=json.dumps(dict(cmd=cmd, yield_time_ms=30000)))
        else:
            self.steps.append(text)
            item = dict(type="message", role="assistant", id=f"msg_{n}",
                        content=[dict(type="output_text", text=text)])
        return 200, [dict(type="response.created", response=dict(id=f"r{n}")),
                     dict(type="response.output_item.done", item=item),
                     dict(type="response.completed", response=dict(id=f"r{n}", usage=dict(
                         input_tokens=9, input_tokens_details=dict(cached_tokens=2),
                         output_tokens=3, total_tokens=12)))]


def dry(args):
    args.out.mkdir(mode=0o700)
    gate = args.out.resolve() / "suite.lock"
    gate.touch(mode=0o444)
    for case in CHECKS:
        for arm in ("local", "next"):
            (args.out / f"{case}-{arm}.marker").touch()
    lock = json.loads(args.lock.read_text())
    pairs = []
    for case in CHECKS:
        row = next(r for r in lock["selected"] if r["id"] == case)
        pair = []
        script = args.out / f"setup-{case}.sh"
        setup = """(cd board
ln -s /opt/board/node_modules .
sed -i "s/adapter()/adapter({out:'build-test'})/" vite.config.ts
ln -s build-test build
node_modules/.bin/vite build > "$HOME/record/build.log")
""" if case == 2 else ""
        script.write_text('set -e\n' + setup + 'exec uv run --no-project python "$HOME/driver.py"\n')
        for arm, other in (("local", "next"), ("next", "local")):
            stub = Stub(case)
            out = args.out / f"{case}-{arm}"
            print("starting", out, flush=True)
            try:
                with patch.object(transport, "HTTPConnection", stub.connection), \
                        patch.object(transport, "HTTPSConnection", stub.connection), \
                        patch.object(transport.pool, "sample", return_value={"weekly_used": 0}), \
                        patch.dict(os.environ, local="offline-fixture"):
                    launch(argparse.Namespace(lock=args.lock, id=case, version=arm, ref=args.ref, out=out,
                          issue=args.tracker / f"{case}.json", other=args.out / f"{case}-{other}.marker",
                          gate=gate, binary=args.binary.resolve(), controller=script, budget=transport.Budget(500)))
            finally:
                save(out / "stub.json", stub.steps)
            result = json.loads((out / "round.json").read_text())
            answers = (out / "record/questions.jsonl").read_text()
            checklist = result["compression"]["checklist"]
            if (not all(checklist[k] for k in ("review", "verification", "done"))
                    or not (out / "record/dispatch.json").exists() or "I don't know." in answers
                    or not answers or not (out / "record/git.json").exists() or not result["peak"]["pids"]):
                raise RuntimeError(f"fixture evidence incomplete in {out}")
            verdict = grade(row, (out / "record/delivery.patch").read_bytes(), out / "grading")
            save(out / "verdict.json", verdict)
            measured = json.loads((out / "score.json").read_text())
            if verdict != "incorrect" or measured["fixed"] or measured["regressions"]:
                raise RuntimeError("unchanged fixture must reproduce the pre-fix baseline")
            pair.append(measured)
            print("passed", out, result["peak"], flush=True)
        pairs.append(pair)
    save(args.out / "paired.json", correctness(pairs))
    save(args.out / "success.json", True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    for key in ("lock", "tracker", "out", "binary"):
        parser.add_argument("--" + key, type=Path, required=True)
    parser.add_argument("--ref", required=True)
    dry(parser.parse_args())
