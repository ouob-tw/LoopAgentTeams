"""Host side of a single round's Responses-only socket. No client headers cross it."""
from contextlib import contextmanager
from http.client import HTTPConnection
from http.server import BaseHTTPRequestHandler
import json
import os
from pathlib import Path
import socketserver
import tempfile
import threading

MODELS = ("gpt-6.2-sol", "gpt-6.3-astra", "gpt-6.1-terra", "gpt-6.1-sol")


def allowed(path, body):
    return path in ("/v1/responses", "/v1/responses/compact") and json.loads(body).get("model") in MODELS


class Budget:
    def __init__(self, expected, stop=None):
        self.limit = 2 * expected
        self.tokens = 0
        self.reason = None
        self.lock = threading.Lock()
        self.stop = stop or threading.Event()

    def halt(self, reason):
        self.reason = self.reason or reason
        self.stop.set()

    def observe(self, line):
        if line.startswith(b"data:"):
            line = line[5:]
        try:
            obj = json.loads(line)
        except ValueError:
            return
        if not isinstance(obj, dict):
            return
        if obj.get("type") in ("error", "response.failed", "rate_limits.updated") or "error" in obj:
            error = str(obj).lower()
            if any(k in error for k in ("usage_limit", "quota", "rate_limit_exceeded", "429")):
                self.halt("quota")
            if any(k in error for k in ("authentication", "unauthorized", "login", "verification")):
                self.halt("authentication")
        if obj.get("type") == "response.completed" or "usage" in obj:
            usage = obj.get("response", obj).get("usage") or {}
            with self.lock:
                self.tokens += usage.get("total_tokens", 0)
                if self.tokens > self.limit:
                    self.halt("tokens")


class Relay(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        budget = self.server.budget
        size = int(self.headers.get("Content-Length", "0"))
        if not 0 < size <= 64 << 20 or budget.stop.is_set():
            return self.send_error(403)
        body = self.rfile.read(size)
        if not allowed(self.path, body):
            return self.send_error(403)
        conn = HTTPConnection("127.0.0.1", 8317, timeout=600)
        try:
            conn.request("POST", self.path, body, {
                "Content-Type": "application/json", "Authorization": "Bearer " + os.environ["local"]})
            reply = conn.getresponse()
            if reply.status in (401, 403, 429):
                budget.halt("quota" if reply.status == 429 else "authentication")
            self.send_response(reply.status)
            self.send_header("Content-Type", reply.getheader("Content-Type", "application/json"))
            self.end_headers()
            for line in reply:
                budget.observe(line)
                if budget.stop.is_set():
                    break
                self.wfile.write(line)
        finally:
            conn.close()


class Server(socketserver.ThreadingUnixStreamServer):
    daemon_threads = True

    def handle_error(self, request, client_address):
        # HTTP exceptions may include upstream data. Never log them.
        self.budget.halt("transport")


@contextmanager
def bridge(budget, binary, gate):
    if not os.environ.get("local"):
        raise ValueError("load the CPA local key via host-guard")
    with tempfile.TemporaryDirectory(dir="/tmp") as tmp:
        directory = Path(tmp) / "socket"
        directory.mkdir(mode=0o755)
        path = directory / "relay"
        with Server(str(path), Relay) as server:
            server.budget = budget
            path.chmod(0o666)
            threading.Thread(target=server.serve_forever, daemon=True).start()
            try:
                yield ["-v", f"{directory}:/run/bench:ro", "-v", f"{binary}:/usr/local/bin/codex:ro",
                       "-v", f"{gate}:/run/suite.lock:ro"]
            finally:
                server.shutdown()
