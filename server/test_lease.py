#!/usr/bin/env python3
import os
import sys
import tempfile
import time
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from timemachine_lease import (  # noqa: E402
    CYCLE_SECONDS,
    LEASE_SECONDS,
    LeaseStore,
    cycle_start,
    parse_iso_utc,
)


class LeaseStoreTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.store = LeaseStore(os.path.join(self.tmp.name, "lease.sqlite3"))

    def tearDown(self):
        self.store.close()
        self.tmp.cleanup()

    def test_install_count_is_monotonic_per_token(self):
        first = self.store.lease("a" * 32, "0.2.3", "win32", "x64")
        self.assertTrue(first["new_install"])
        self.assertEqual(first["installs"], 1)
        self.assertEqual(first["online"], 1)

        again = self.store.lease("a" * 32, "0.2.3", "win32", "x64")
        self.assertFalse(again["new_install"])
        self.assertEqual(again["installs"], 1)

        second = self.store.lease("b" * 32, "0.2.3", "linux", "arm64")
        self.assertEqual(second["installs"], 2)
        self.assertEqual(second["online"], 2)

    def test_receipt_schedules_next_cycle(self):
        self.store.lease("c" * 32)
        before = int(time.time())
        result = self.store.receipt("c" * 32)
        self.assertIsNotNone(result)
        next_at = parse_iso_utc(result["next_receipt_at"])
        due_cycle = cycle_start(before) + CYCLE_SECONDS
        self.assertEqual(cycle_start(next_at), due_cycle)
        self.assertGreaterEqual(next_at, due_cycle + int(CYCLE_SECONDS * 0.55))
        self.assertLessEqual(next_at, due_cycle + int(CYCLE_SECONDS * 0.95))
        self.assertGreater(parse_iso_utc(result["lease_until"]), before + LEASE_SECONDS - 5)

    def test_three_misses_requeue(self):
        self.store.lease("d" * 32)
        first = self.store.miss("d" * 32)
        second = self.store.miss("d" * 32)
        self.assertFalse(first["requeued"])
        self.assertFalse(second["requeued"])
        third = self.store.miss("d" * 32)
        self.assertTrue(third["requeued"])
        self.assertEqual(third["missed"], 0)

    def test_late_claim_goes_to_next_cycle_not_a_second_slot(self):
        self.store.lease("f" * 32)
        now = int(time.time())
        with self.store.conn:
            self.store.conn.execute(
                "UPDATE installs SET next_receipt_at=? WHERE token=?",
                (now - 1, "f" * 32),
            )
        result = self.store.lease("f" * 32)
        next_at = parse_iso_utc(result["next_receipt_at"])
        self.assertEqual(cycle_start(next_at), cycle_start(now) + CYCLE_SECONDS)

    def test_unknown_receipt(self):
        self.assertIsNone(self.store.receipt("e" * 32))
        self.assertIsNone(self.store.miss("e" * 32))


if __name__ == "__main__":
    unittest.main()
