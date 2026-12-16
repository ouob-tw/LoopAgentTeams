import contextlib
from decimal import Decimal
import hashlib
from http.server import BaseHTTPRequestHandler, HTTPServer
import io
import json
from pathlib import Path
import tempfile
import threading
import unittest
from unittest.mock import patch

import build
import evaluate as ev


RECORD = """# Test
- status: approved
- version: r2
- advisor: needs-human
- question: 要選哪個？
- options: A 此項（建議） / B 第二項
- authority gap: 需決定

## 參謀意見
- one 建議 A
- two 建議 A

## 答覆（r1，面板，2026-10-01）
- 答覆：A. old answer

## 答覆（r2，面板，2026-11-01T00:00:00+08:00）
- 答覆：B. private
- 來源：secret
"""


class Dataset(unittest.TestCase):
    def test_version_and_labels(self):
        self.assertIsNone(build.parse(RECORD, "Test")["needed"])
        original = RECORD.replace("r1", "r0").replace("r2", "r1")
        row = build.parse(original, "Test")
        self.assertEqual(row["choice"], "B")
        self.assertEqual(row["at"], "2026-10-31T16:00:00+00:00")
        self.assertEqual(row["basis"], "advisor override")
        self.assertTrue(row["needed"])
        self.assertNotIn("private", repr(row))
        agreement = original.replace("B. private", "A. yes")
        self.assertFalse(build.parse(agreement, "Test")["needed"])
        self.assertTrue(build.parse(agreement.replace("needs-human", "exempt must-ask\n- exempt-basis: spend"), "Test")["needed"])
        self.assertIsNone(build.parse(RECORD.replace("needs-human", "exempt requirement-discussion"), "Test")["needed"])
        self.assertEqual(build.parse(RECORD.replace("B. private", "其他：custom"), "Test")["choice"], "OTHER")

    def test_exclusions(self):
        for text in (RECORD.replace("approved", "pending"), RECORD.replace("r2，", "r3，"),
                     RECORD.replace("B. private", "unmapped"), "- kind: help\n" + RECORD,
                     RECORD.replace("approved", "proxy-confirmed"), RECORD + RECORD):
            self.assertIsInstance(build.parse(text, "Test"), str)

    def test_redaction(self):
        for value in ("/home/alice/mail", "alice@machine", "10.0.0.8", "server.corp",
                      "https://internal/abc", "192.168.1.1:123", "帳號：陳先生",
                      "sk-or-v1-123456", "ghp_abcd1234", r"C:\Users\alice", "localhost", "登入王小明", "account: 1234"):
            self.assertEqual(build.redact(value), "□", value)

    def test_time_split(self):
        with tempfile.TemporaryDirectory() as tmp:
            for i in range(5):
                Path(tmp, f"{4-i}.md").write_text(RECORD.replace("11-01", f"11-0{i+1}").replace("要選", f"{i}要選"))
            rows, _ = build.build(Path(tmp))
            self.assertEqual([r["split"] for r in rows], ["dev"] * 4 + ["validation"])
            self.assertTrue(rows[-1]["at"].startswith("2026-11-04"))


class Server(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        self.server.requests.append(json.loads(self.rfile.read(int(self.headers["Content-Length"]))))
        self.send_response(self.server.code)
        if self.server.code == 307:
            self.send_header("Location", "/redirect")
        self.end_headers()
        self.wfile.write(json.dumps(self.server.reply).encode())


class Evaluation(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.path = Path(tmp.name, "data.jsonl")
        self.path.write_text(json.dumps(dict(build.parse(RECORD, "Test"), split="dev")))
        self.digest = hashlib.sha256(self.path.read_bytes()).hexdigest()
        self.server = HTTPServer(("127.0.0.1", 0), Server)
        self.server.requests = []
        self.server.code = 200
        self.server.reply = {"usage": {"cost": 0.01}, "choices": [
            {"finish_reason": "stop", "message": {"content": '{"choice":"B","needed":true}'}}]}
        thread = threading.Thread(target=self.server.serve_forever, args=(0.01,))
        thread.start()
        self.addCleanup(self.server.server_close)
        self.addCleanup(thread.join)
        self.addCleanup(self.server.shutdown)
        self.enterContext(patch.object(ev, "URL", f"http://127.0.0.1:{self.server.server_port}/"))
        self.output = self.enterContext(contextlib.redirect_stdout(io.StringIO()))

    def evaluate(self, cap="1"):
        ev.run(self.path, self.digest, Decimal(cap), "dev", 1, "dummy")

    def test_requests_cost_resume(self):
        self.evaluate("0.07")
        self.assertEqual(len(self.server.requests), 2)
        self.evaluate()
        self.evaluate()
        self.assertEqual(len(self.server.requests), 4)
        for req in self.server.requests:
            self.assertEqual(req["temperature"], 0)
            self.assertTrue(req["provider"]["zdr"])
            self.assertFalse(req["provider"]["allow_fallbacks"])
            self.assertEqual(req["provider"]["data_collection"], "deny")
            self.assertEqual(json.loads(req["messages"][1]["content"]), build.parse(RECORD, "Test")["prompt"])
        self.assertIn("Total USD 0.04", self.output.getvalue())
        self.assertIn("needed 0 / 0", self.output.getvalue())
        self.assertIn("menu override proxy only 1 / 1", self.output.getvalue())
        self.assertNotIn("dummy", self.path.with_name("spend.jsonl").read_text())

    def test_config_change_blocks_resume(self):
        self.evaluate("0.07")
        with patch.object(ev, "SYSTEM", "changed"), self.assertRaises(ValueError):
            self.evaluate()
        self.assertEqual(len(self.server.requests), 2)

    def test_no_send(self):
        self.evaluate("0.0001")
        for cap in ("0", "NaN", "21"):
            with self.assertRaises(ValueError):
                self.evaluate(cap)
        self.path.write_text("changed")
        with self.assertRaises(ValueError):
            self.evaluate()
        self.assertFalse(self.server.requests)

    def test_unpriced_request_blocks_resume(self):
        self.server.reply.pop("usage")
        with self.assertRaises(KeyError):
            self.evaluate()
        with self.assertRaises(ValueError):
            self.evaluate()
        self.assertEqual(len(self.server.requests), 1)

    def test_redirect_blocked(self):
        self.server.code = 307
        with self.assertRaises(ev.request.HTTPError):
            self.evaluate()
        self.assertEqual(len(self.server.requests), 1)

    def test_invalid_answers_still_billed(self):
        self.server.reply["choices"][0]["message"]["content"] = '{"choice":"Z","needed":0}'
        self.evaluate()
        self.assertIn("Total USD 0.04", self.output.getvalue())
        self.assertIn("invalid 1", self.output.getvalue())
        self.assertIn("choice 0 / 1", self.output.getvalue())

    def test_over_reservation_blocks_resume(self):
        self.server.reply["usage"]["cost"] = 0.2
        for _ in range(2):
            with self.assertRaises(ValueError):
                self.evaluate()
        self.assertEqual(len(self.server.requests), 1)
