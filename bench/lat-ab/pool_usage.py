"""Read only the enabled CPA pool's weekly usage. Never export account data."""
from http.client import HTTPConnection
import json
import math
import os
import threading
import time


class ReadingError(Exception):
    """Only fixed categories and numeric HTTP statuses may enter the record."""

    def __init__(self, stage, status=None):
        self.reason = stage
        self.stop = None
        if type(status) is int and 100 <= status <= 599:
            self.reason += f"_{status}"
            if status in (401, 403, 429):
                self.stop = "quota" if status == 429 else "authentication"


def management(path, payload=None):
    conn = HTTPConnection("127.0.0.1", 8317, timeout=15)
    try:
        headers = {"Authorization": "Bearer " + os.environ["CPA_MANAGEMENT_KEY"]}
        if payload is None:
            conn.request("GET", path, headers=headers)
        else:
            headers["Content-Type"] = "application/json"
            conn.request("POST", path, json.dumps(payload), headers)
        response = conn.getresponse()
        if response.status != 200:
            raise ReadingError("management_http", response.status)
        return json.loads(response.read())
    finally:
        conn.close()


def read_pool():
    used = []
    for row in management("/v8/management/credentials")["files"]:
        if "codex" not in (row.get("provider"), row.get("type")):
            continue
        if row.get("disabled") or row.get("status") == "disabled":
            continue
        headers = {"Authorization": "Bearer $TOKEN$", "Accept": "application/json"}
        account = (row.get("id_token") or {}).get("chatgpt_account_id")
        if account:
            headers["Chatgpt-Account-Id"] = account
        result = management("/v8/management/requests/api-call", dict(
            auth_index=row["auth_index"], method="GET", header=headers,
            url="https://chatgpt.com/backend-api/wham/usage"))
        if result.get("status_code") != 200:
            raise ReadingError("usage_http", result.get("status_code"))
        try:
            limit = json.loads(result["body"])["rate_limit"]
        except (KeyError, ValueError, TypeError):
            raise ReadingError("invalid_usage_body") from None
        windows = [w for w in (limit.get("primary_window"), limit.get("secondary_window"))
                   if isinstance(w, dict) and w.get("limit_window_seconds") == 604800]
        if len(windows) != 1:
            raise ReadingError("missing_or_ambiguous_week")
        value = windows[0].get("used_percent")
        if type(value) not in (float, int) or not 0 <= value <= 100:
            raise ReadingError("invalid_weekly_percent")
        used.append(value)
    if not used:
        raise ReadingError("empty_pool")
    return math.fsum(used) / (100 * len(used)), len(used)


class Pool:
    def __init__(self):
        self.lock = threading.Lock()
        self.next_read = 0
        self.snapshot = None
        self.good_at = None
        self.errors = []
        self.stop = None

    def refresh(self):
        self.errors = []
        self.stop = None
        for delay in (0, 1, 2):
            if delay:
                time.sleep(delay)
            try:
                used, count = read_pool()
            except ReadingError as error:
                self.errors.append(error.reason)
                if error.stop:
                    self.stop = error.stop
                    return
            except Exception as error:
                # Never persist exception messages, provider bodies or account identifiers.
                self.errors.append("connection" if isinstance(error, OSError) else "invalid_pool_response")
            else:
                self.good_at = time.monotonic()
                self.snapshot = dict(weekly_used=used, accounts=count, sampled_at=int(time.time()))
                return

    def sample(self):
        with self.lock:
            if time.monotonic() >= self.next_read:
                self.refresh()
                self.next_read = time.monotonic() + 300
            evidence = dict(pool_errors=self.errors) if self.errors else {}
            if self.stop or self.good_at is None or time.monotonic() - self.good_at >= 900:
                return dict(weekly_used=None, pool_stop=self.stop or "quota_unavailable", **evidence)
            return dict(self.snapshot, pool_fallback=len(self.errors) == 3, **evidence)


pool = Pool()
