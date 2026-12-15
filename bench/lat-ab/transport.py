"""Host side of a single round's subscription socket. Credentials remain here."""
from contextlib import contextmanager
from http.client import HTTPConnection, HTTPSConnection, HTTPException
from http.server import BaseHTTPRequestHandler
import json
import os
from pathlib import Path
import socketserver
import tempfile
import threading
import time

from pool_usage import pool

MODELS = ("gpt-6.2-sol", "gpt-6.3-astra", "gpt-6.1-terra", "gpt-6.1-sol")


CLAUDE = ("claude-sonnet-5-5", "claude-opus-5-5", "claude-fable-5-2")
MESSAGES = ("/v1/messages", "/v1/messages?beta=true")


def allowed(path, body):
    if path in MESSAGES:
        return json.loads(body).get("model") in CLAUDE
    return path in ("/v1/responses", "/v1/responses/compact") and json.loads(body).get("model") in MODELS


class Budget:
    def __init__(self, limit, stop=None, on_transport=None):
        self.on_transport = on_transport
        self.limit = limit
        self.requests = []
        self.tokens = 0
        self.reason = None
        self.trigger = None
        self.lock = threading.RLock()
        self.stop = stop or threading.Event()

    def halt(self, reason):
        with self.lock:
            if reason not in ("tokens", "transport"):
                self.stop.set()
                self.reason = reason
            elif self.reason is None:
                self.reason = reason
                if reason == "transport" and self.on_transport:
                    self.on_transport()

    def stopped(self):
        return self.reason is not None or self.stop.is_set()

    def request(self, model):
        with self.lock:
            req = dict(model=model, weekly_used=None, request=len(self.requests) + 1, input_tokens=None, cached_input_tokens=None,
                       output_tokens=None, total_tokens=0)
            self.requests.append(req)
            return req

    def record(self):
        with self.lock:
            return dict(tokens=self.tokens, limit=self.limit, reason=self.reason, trigger=self.trigger,
                        requests=[r.copy() for r in self.requests])

    def signal(self, req, source, reason="quota"):
        # Never persist upstream text, unknown error codes or arbitrary headers.
        with self.lock:
            if self.trigger is None:
                self.trigger = dict(request=req["request"], status=req.get("status"), source=source)
                self.halt(reason)

    def check_pool(self, req):
        snapshot = pool.sample()
        if snapshot is None:
            self.signal(req, "cpa_pool_unavailable", "quota_unavailable")
        else:
            req.update(snapshot)
            if snapshot["weekly_used"] >= .90:
                self.signal(req, "cpa_weekly_pool")

    def headers(self, reply, req):
        req["status"] = reply.status
        if reply.status in (401, 403, 429):
            self.signal(req, "http", "quota" if reply.status == 429 else "authentication")
        if req["model"] in CLAUDE:
            key = "anthropic-ratelimit-unified-7d-utilization"
            try:
                used = float(reply.getheader(key))
            except (TypeError, ValueError):
                used = None
            if used is not None and 0 <= used <= 1:
                req["weekly_used"] = used
                if used >= .90:
                    self.signal(req, key)
            for window in ("7d-", "5h-", ""):
                key = f"anthropic-ratelimit-unified-{window}status"
                if reply.getheader(key) == "rejected":
                    self.signal(req, key)

    def observe(self, line, req):
        if line.startswith(b"data:"):
            line = line[5:]
        try:
            obj = json.loads(line)
        except ValueError:
            return
        if not isinstance(obj, dict):
            return
        kind = obj.get("type")
        error = obj.get("error")
        if kind == "response.failed" and isinstance(obj.get("response"), dict):
            error = obj["response"].get("error")
        if kind == "error" and not isinstance(error, dict):
            error = obj
        if isinstance(error, dict):
            for code in (error.get("code"), error.get("type")):
                if code in ("usage_limit_reached", "usage_limit_exceeded", "insufficient_quota",
                            "quota_exceeded", "rate_limit_exceeded", "rate_limit_error", "429", 429):
                    self.signal(req, "quota_error")
                if code in ("authentication_error", "invalid_api_key", "unauthorized", "login_required",
                            "verification_required", "invalid_token", "401", "403", 401, 403):
                    self.signal(req, "authentication_error", "authentication")
        response = obj.get("response") or obj.get("message") or obj
        usage = response.get("usage") if isinstance(response, dict) else None
        if not usage:
            return
        with self.lock:
            # Claude deltas report cumulative output. Responses input includes cache hits.
            before = req["total_tokens"]
            if req["model"] in CLAUDE:
                if obj.get("type") != "message_delta" and "input_tokens" in usage:
                    cached = usage.get("cache_read_input_tokens", 0)
                    req["cached_input_tokens"] = cached
                    req["input_tokens"] = usage["input_tokens"] + cached + usage.get("cache_creation_input_tokens", 0)
            elif "input_tokens" in usage:
                req["input_tokens"] = usage["input_tokens"]
                req["cached_input_tokens"] = (usage.get("input_tokens_details") or {}).get("cached_tokens")
            if "output_tokens" in usage:
                req["output_tokens"] = usage["output_tokens"]
            total = usage.get("total_tokens") or (req["input_tokens"] or 0) + (req["output_tokens"] or 0)
            req["total_tokens"] = max(before, total)
            self.tokens += req["total_tokens"] - before
            if self.tokens >= self.limit:
                self.halt("tokens")


class Relay(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        budget = self.server.budget
        size = int(self.headers.get("Content-Length", "0"))
        if not 0 < size <= 64 << 20 or budget.stopped():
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
            # Retry transient failures before streaming only. Once bytes reach the
            # client, it owns stream retries. Never retry an auth or quota signal.
            for attempt in range(3):
                if budget.stopped():
                    return
                req = budget.request(json.loads(body)["model"])
                if req["model"] not in CLAUDE and os.environ.get("CPA_MANAGEMENT_KEY"):
                    budget.check_pool(req)
                    if budget.stopped():
                        return self.send_error(503)
                try:
                    conn.request("POST", self.path, body, headers)
                    reply = conn.getresponse()
                    budget.headers(reply, req)
                    if reply.status < 500 or budget.stopped():
                        break
                except (OSError, HTTPException):
                    req["status"] = "connection failure"
                conn.close()
                if attempt == 2:
                    budget.halt("transport")
                    return self.send_error(502)
                time.sleep(.25 * (attempt + 1))
            self.send_response(reply.status)
            self.send_header("Content-Type", reply.getheader("Content-Type", "application/json"))
            self.end_headers()
            for line in reply:
                budget.observe(line, req)
                if budget.stopped():
                    break
                try:
                    self.wfile.write(line)
                except (BrokenPipeError, ConnectionResetError):
                    # A cancelled turn closes the client before the last SSE frame.
                    return
        except (OSError, HTTPException):
            # Closing the incomplete stream lets the client perform its bounded retry.
            req["stream_incomplete"] = True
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
                    wrapper = Path(__file__).resolve().with_name("claude.sh")
                    mounts.extend(["-v", f"{claude}:/opt/bench-claude:ro",
                                   "-v", f"{wrapper}:/usr/local/bin/claude:ro"])
                yield mounts + ["-v", f"{directory}:/run/bench:ro", "-v", f"{binary}:/usr/local/bin/codex:ro",
                       "-v", f"{gate}:/run/suite.lock:ro"]
            finally:
                server.shutdown()
