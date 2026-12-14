"""Host side of a single round's subscription socket. Credentials remain here."""
from contextlib import contextmanager
from http.client import HTTPConnection, HTTPSConnection
from http.server import BaseHTTPRequestHandler
import json
import os
from pathlib import Path
import socketserver
import tempfile
import threading

MODELS = ("gpt-6.2-sol", "gpt-6.3-astra", "gpt-6.1-terra", "gpt-6.1-sol")


CLAUDE = ("claude-sonnet-5-5", "claude-opus-5-5")
MESSAGES = ("/v1/messages", "/v1/messages?beta=true")


def allowed(path, body):
    if path in MESSAGES:
        return json.loads(body).get("model") in CLAUDE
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
        if obj.get("type") in ("message_start", "message_delta"):
            usage = obj.get("message", obj).get("usage") or {}
            keys = (("input_tokens", "cache_read_input_tokens", "cache_creation_input_tokens")
                    if obj["type"] == "message_start" else ("output_tokens",))
            with self.lock:
                self.tokens += sum(usage.get(k, 0) for k in keys)
                if self.tokens > self.limit:
                    self.halt("tokens")
        elif obj.get("type") == "response.completed" or "usage" in obj:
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
        headers = {"Content-Type": "application/json"}
        if self.path in MESSAGES:
            if not self.server.claude:
                return self.send_error(403)
            conn = HTTPSConnection("api.anthropic.com", timeout=600)
            for key in ("anthropic-version", "anthropic-beta", "user-agent", "x-app", "accept"):
                if key in self.headers:
                    headers[key] = self.headers[key]
            headers["Authorization"] = "Bearer " + self.server.claude
        else:
            conn = HTTPConnection("127.0.0.1", 8317, timeout=600)
            headers["Authorization"] = "Bearer " + self.server.cpa
        try:
            conn.request("POST", self.path, body, headers)
            reply = conn.getresponse()
            if reply.status in (401, 403, 429):
                budget.halt("quota" if reply.status == 429 else "authentication")
            if any(reply.getheader(key, "").startswith("allowed_warning") for key in
                   ("anthropic-ratelimit-unified-status", "anthropic-ratelimit-unified-5h-status",
                    "anthropic-ratelimit-unified-7d-status")):
                budget.halt("quota")
            self.send_response(reply.status)
            self.send_header("Content-Type", reply.getheader("Content-Type", "application/json"))
            self.end_headers()
            for line in reply:
                budget.observe(line)
                if budget.stop.is_set():
                    break
                try:
                    self.wfile.write(line)
                except (BrokenPipeError, ConnectionResetError):
                    # A cancelled turn closes the client before the last SSE frame.
                    return
        finally:
            conn.close()


class Server(socketserver.ThreadingUnixStreamServer):
    daemon_threads = True

    def handle_error(self, request, client_address):
        # HTTP exceptions may include upstream data. Never log them.
        self.budget.halt("transport")


@contextmanager
def bridge(budget, binary, gate, claude=None):
    if not os.environ.get("local"):
        raise ValueError("load the CPA local key via host-guard")
    with tempfile.TemporaryDirectory(dir="/tmp") as tmp:
        directory = Path(tmp) / "socket"
        directory.mkdir(mode=0o755)
        path = directory / "relay"
        with Server(str(path), Relay) as server:
            server.budget = budget
            server.cpa = os.environ["local"]
            server.claude = os.environ.get("CLAUDE_CODE_OAUTH_TOKEN") if claude else None
            path.chmod(0o666)
            threading.Thread(target=server.serve_forever, daemon=True).start()
            try:
                mounts = []
                if claude:
                    mounts.extend(["-v", f"{claude}:/usr/local/bin/claude:ro"])
                yield mounts + ["-v", f"{directory}:/run/bench:ro", "-v", f"{binary}:/usr/local/bin/codex:ro",
                       "-v", f"{gate}:/run/suite.lock:ro"]
            finally:
                server.shutdown()
