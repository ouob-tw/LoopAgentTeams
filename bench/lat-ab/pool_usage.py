"""Read only the enabled CPA pool's weekly usage. Never export account data."""
from http.client import HTTPConnection
import json
import math
import os
import threading
import time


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
            raise ValueError("CPA management read failed")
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
        if result["status_code"] != 200:
            raise ValueError("CPA account usage unavailable")
        limit = json.loads(result["body"])["rate_limit"]
        value, = [w["used_percent"] for w in (limit["primary_window"], limit.get("secondary_window"))
                  if w and w["limit_window_seconds"] == 604800]
        if type(value) not in (float, int) or not 0 <= value <= 100:
            raise ValueError("invalid weekly reading")
        used.append(value)
    return math.fsum(used) / (100 * len(used)), len(used)


class Pool:
    def __init__(self):
        self.lock = threading.Lock()
        self.next_read = 0
        self.snapshot = None

    def sample(self):
        with self.lock:
            if time.monotonic() >= self.next_read:
                try:
                    used, count = read_pool()
                    self.snapshot = dict(weekly_used=used, accounts=count, sampled_at=int(time.time()))
                except Exception:
                    # Never include provider payloads or partial averages in reports.
                    self.snapshot = None
                self.next_read = time.monotonic() + 300
            return self.snapshot


pool = Pool()
