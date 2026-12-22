"""When confirming a controller's pane writes bindings.json, which the board rereads on every change."""
from datetime import datetime, timedelta, timezone
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest import mock

import agent_writes  # noqa: F401  Puts the panel modules on the path.
import bindings

NOW = datetime(2026, 12, 23, 4, 0, tzinfo=timezone.utc)
PANE = {"workspace_id": "w1", "tab_id": "w1:t1", "pane_id": "w1:p1", "agent": "codex",
        "agent_session": {"value": "sid"}}
MOVED = {**PANE, "workspace_id": "w2", "tab_id": "w2:t5", "pane_id": "w2:p5"}


class ConfirmPaneTest(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.config = Path(folder.name)
        self.path = self.config / "bindings.json"
        self.panes = [PANE]
        for target, name, fake in (
                (bindings.time, "time", lambda: self.now.timestamp()),
                (bindings, "_run_herdr", lambda arguments, **_: (
                    True, json.dumps({"result": {"panes": self.panes}})))):
            patch = mock.patch.object(target, name, fake)
            patch.start()
            self.addCleanup(patch.stop)
        self.now = NOW

    def store(self, confirmed="2026-12-23T04:00:00Z", **changes):
        entry = {"client": "codex", "session_id": "sid", "herdr_workspace": "w1", "herdr_tab": "w1:t1",
                 "herdr_pane": "w1:p1", "launch_pane": "w1:p1", "pane_confirmed_at": confirmed, **changes}
        self.path.write_text(json.dumps(
            {"version": 2, "bindings": {"sid": {k: v for k, v in entry.items() if v is not None}}}))
        os.utime(self.path, ns=(1, 1))  # Any write gives the file another time.

    def file(self):
        return self.path.read_bytes(), self.path.stat().st_mtime_ns

    def bound(self):
        return json.loads(self.path.read_text())["bindings"]["sid"]

    def follow(self):
        return bindings.follow_pane("sid", config_dir=self.config)

    def test_repeated_confirmation_within_ten_minutes_leaves_the_file_alone(self):
        self.store()
        before = self.file()
        for seconds in (0, 60, 599):
            with self.subTest(seconds=seconds):
                self.now = NOW + timedelta(seconds=seconds)
                self.assertTrue(self.follow())
                self.assertEqual(bindings.record_pane(
                    "sid", PANE, expected=self.bound(), config_dir=self.config), "recorded")
                self.assertEqual(self.file(), before)

    def test_ten_minute_old_confirmation_is_refreshed(self):
        self.store()
        self.now = NOW + timedelta(minutes=10)
        self.assertTrue(self.follow())
        self.assertEqual(self.bound()["pane_confirmed_at"], "2026-12-23T04:10:00Z")

    def test_moved_pane_is_written_at_once(self):
        self.store()
        self.panes = [MOVED]
        self.now = NOW + timedelta(seconds=60)
        self.assertTrue(self.follow())
        self.assertEqual(self.bound(), {
            "client": "codex", "session_id": "sid", "herdr_workspace": "w2", "herdr_tab": "w2:t5",
            "herdr_pane": "w2:p5", "launch_pane": "w1:p1", "pane_confirmed_at": "2026-12-23T04:01:00Z"})

    def test_changed_launch_pane_is_written_at_once(self):
        for launch, source, expected in ((None, None, "w1:p1"), ("w0:p9", "w1:p1", "w1:p1")):
            with self.subTest(launch=launch):
                self.store(launch_pane=launch)
                self.assertEqual(bindings.record_pane(
                    "sid", PANE, expected=self.bound(), source=source, config_dir=self.config), "recorded")
                self.assertEqual(self.bound()["launch_pane"], expected)

    def test_missing_broken_or_future_confirmation_is_replaced(self):
        for confirmed in (None, "", "yesterday", 5, ["x"], "2026-12-23T04:00:00", "2026-12-23T04:00:01Z"):
            with self.subTest(confirmed=confirmed):
                self.store(confirmed)
                self.assertTrue(self.follow())
                self.assertEqual(self.bound()["pane_confirmed_at"], "2026-12-23T04:00:00Z")

    def test_newer_or_missing_binding_is_still_left_alone(self):
        self.store()
        before = self.file()
        older = {**self.bound(), "herdr_pane": "w0:p1"}
        self.assertEqual(bindings.record_pane("sid", PANE, expected=older, config_dir=self.config), "kept")
        self.assertEqual(bindings.record_pane("gone", PANE, expected=None, config_dir=self.config), "missing")
        self.assertEqual(self.file(), before)


if __name__ == "__main__":
    unittest.main()
