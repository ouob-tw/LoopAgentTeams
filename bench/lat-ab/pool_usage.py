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
        if type(status) is int and 100 <= status <= 599:
            self.reason += f"_{status}"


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


def account_usage(row):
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
    return value


def failure(error):
    if isinstance(error, ReadingError):
        return error.reason
    return "connection" if isinstance(error, OSError) else "invalid_pool_response"


def read_pool(errors):
    used = []
    for index, row in enumerate(management("/v8/management/credentials")["files"], 1):
        if not isinstance(row, dict):
            errors.append(dict(slot=index, reason="invalid_account"))
            continue
        if "codex" not in (row.get("provider"), row.get("type")):
            continue
        if row.get("disabled") or row.get("status") == "disabled":
            continue
        try:
            used.append(account_usage(row))
        except Exception as error:
            # The ordinal identifies this slot only within the returned list.
            errors.append(dict(slot=index, reason=failure(error)))
    if not used:
        raise ReadingError("empty_pool")
    return math.fsum(used) / (100 * len(used)), len(used)


class Pool:
    def __init__(self):
        self.lock = threading.Lock()
        self.next_read = 0
        self.snapshot = None
        self.last_reading = None
        self.fallback = False
        self.errors = []

    def refresh(self):
        self.errors = []
        self.fallback = True
        for delay in (0, 1, 2):
            if delay:
                time.sleep(delay)
            try:
                used, count = read_pool(self.errors)
            except Exception as error:
                self.errors.append(dict(reason=failure(error)))
            else:
                now = time.monotonic()
                if now - self.last_reading >= 900:
                    self.errors.append(dict(reason="reading_after_deadline"))
                    return
                self.last_reading = now
                self.snapshot = dict(weekly_used=used, accounts=count, sampled_at=int(time.time()))
                self.fallback = False
                return

    def begin_batch(self):
        with self.lock:
            now = time.monotonic()
            # No failed poll during a gap between batches. Discard stale data
            # and refresh before dispatch instead of treating silence as an outage.
            if self.last_reading is None or (not self.fallback and now >= self.next_read):
                self.last_reading = now
                self.snapshot = None

    def sample(self):
        with self.lock:
            if self.last_reading is None:
                self.last_reading = time.monotonic()
            if self.next_read <= time.monotonic() < self.last_reading + 900:
                self.refresh()
                self.next_read = time.monotonic() + 300
            evidence = dict(pool_errors=self.errors) if self.errors else {}
            if time.monotonic() - self.last_reading >= 900:
                return dict(weekly_used=None, pool_stop="quota_unavailable", **evidence)
            if self.snapshot is None:
                return dict(weekly_used=None, accounts=0, **evidence)
            return dict(self.snapshot, pool_fallback=self.fallback, **evidence)


pool = Pool()
