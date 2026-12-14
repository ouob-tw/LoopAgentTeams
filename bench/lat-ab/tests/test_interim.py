"""Interim statistics and safety checks, no live client access."""
import sys
from pathlib import Path
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from interim import signed_rank, discordance, comparison
from transport import Budget
from threading import Event


class Interim(unittest.TestCase):
    def test_tied_absolute_differences_and_zeros(self):
        self.assertEqual(signed_rank([0, 2, 2, 2, 2, 2]), 1 / 32)
        self.assertEqual(signed_rank([1, -1, 0]), .75)
        self.assertEqual(signed_rank([0, 0]), 1)
        self.assertEqual(signed_rank([-1, -2]), 1)
        self.assertFalse(comparison([(0, 0)] * 5)["improved"])
        self.assertTrue(comparison([(10, 8)] * 5)["improved"])
        self.assertFalse(comparison([(10, 9)] * 5)["improved"])

    def test_exact_two_sided_mcnemar(self):
        self.assertEqual(discordance(5, 0), .0625)
        self.assertEqual(discordance(0, 0), 1)

    def test_round_cap_and_transport_are_local_but_auth_stops_all(self):
        for reason in ("tokens", "transport", "authentication", "quota"):
            shared = Event()
            budget = Budget(40, shared)
            budget.halt(reason)
            self.assertTrue(budget.stopped())
            self.assertEqual(shared.is_set(), reason in ("authentication", "quota"))

    def test_transport_fault_callback_fires_once_before_cleanup(self):
        shared = Event()
        faults = []

        def fault():
            faults.append(1)
            if len(faults) > 2:
                shared.set()

        for i in range(3):
            budget = Budget(40, shared, fault)
            budget.halt("transport")
            budget.halt("transport")
            self.assertEqual(shared.is_set(), i == 2)
        self.assertEqual(len(faults), 3)
