#!/usr/bin/env python3
"""Time Machine lease and installation-count service.

The public API is intentionally small:

    POST /v1/lease     claim or refresh a 399-minute lease
    POST /v1/receipt   acknowledge the randomized receipt slot
    POST /v1/miss      record a failed receipt attempt
    GET  /v1/stats     current online / seven-day / lifetime installs
    GET  /health       liveness probe

The service uses only the Python standard library and SQLite.  Each install
has a random token created once in its plugin directory.  Reinstalling into a
new directory creates a new token and is counted again; restarting the same
install does not.
"""
from __future__ import annotations

import json
import os
import random
import re
import sqlite3
import sys
import threading
import time
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any, Optional

SERVICE_NAME = "timemachine-lease"
SERVICE_VERSION = "0.2.3"

LEASE_SECONDS = 399 * 60
WEEK_SECONDS = 7 * 24 * 60 * 60
CYCLE_SECONDS = 3 * 60 * 60
CYCLE_MIN_RATIO = 0.55
CYCLE_MAX_RATIO = 0.95
MAX_BODY_BYTES = 8192
TOKEN_RE = re.compile(r"^[A-Za-z0-9_-]{16,128}$")


def iso_utc(timestamp: float) -> str:
    return datetime.fromtimestamp(timestamp, timezone.utc).isoformat().replace("+00:00", "Z")


def parse_iso_utc(value: Any) -> int:
    if not isinstance(value, str) or not value.strip():
        return 0
    try:
        return int(datetime.fromisoformat(value.replace("Z", "+00:00")).timestamp())
    except (TypeError, ValueError):
        return 0


def cycle_start(timestamp: float) -> int:
    """Start of the aligned three-hour cycle containing timestamp."""
    return int(timestamp) - (int(timestamp) % CYCLE_SECONDS)


def receipt_slot(cycle_start_ts: int) -> int:
    """Random receipt time inside a cycle, between 55% and 95%."""
    lo = cycle_start_ts + int(CYCLE_SECONDS * CYCLE_MIN_RATIO)
    hi = cycle_start_ts + int(CYCLE_SECONDS * CYCLE_MAX_RATIO)
    return random.randint(lo, hi)


def next_receipt_after(now: float) -> int:
    """Schedule a receipt in the next three-hour cycle."""
    return receipt_slot(cycle_start(now) + CYCLE_SECONDS)


def current_or_next_receipt(now: float) -> int:
    """Use the current cycle when its random slot is still ahead."""
    slot = receipt_slot(cycle_start(now))
    if slot <= int(now) + 2:
        slot = receipt_slot(cycle_start(now) + CYCLE_SECONDS)
    return slot


class LeaseStore:
    def __init__(self, db_path: str):
        self.db_path = db_path
        self.lock = threading.RLock()
        os.makedirs(os.path.dirname(os.path.abspath(db_path)), mode=0o700, exist_ok=True)
        self.conn = sqlite3.connect(db_path, check_same_thread=False, timeout=15)
        self.conn.row_factory = sqlite3.Row
        self.conn.execute("PRAGMA journal_mode=WAL")
        self.conn.execute("PRAGMA synchronous=NORMAL")
        self.conn.execute("PRAGMA foreign_keys=ON")
        self._init_schema()

    def _init_schema(self) -> None:
        with self.lock, self.conn:
            self.conn.execute(
                """
                CREATE TABLE IF NOT EXISTS installs (
                    token TEXT PRIMARY KEY,
                    first_seen INTEGER NOT NULL,
                    last_seen INTEGER NOT NULL,
                    version TEXT NOT NULL DEFAULT '',
                    platform TEXT NOT NULL DEFAULT '',
                    arch TEXT NOT NULL DEFAULT '',
                    next_receipt_at INTEGER NOT NULL DEFAULT 0,
                    last_receipt_at INTEGER NOT NULL DEFAULT 0,
                    cycle_started_at INTEGER NOT NULL DEFAULT 0,
                    missed INTEGER NOT NULL DEFAULT 0
                )
                """
            )
            self.conn.execute(
                """
                CREATE TABLE IF NOT EXISTS meta (
                    key TEXT PRIMARY KEY,
                    value TEXT NOT NULL
                )
                """
            )
            # Keep compatibility with early local test databases.
            existing = {
                row["name"]
                for row in self.conn.execute("PRAGMA table_info(installs)").fetchall()
            }
            migrations = {
                "next_receipt_at": "INTEGER NOT NULL DEFAULT 0",
                "last_receipt_at": "INTEGER NOT NULL DEFAULT 0",
                "cycle_started_at": "INTEGER NOT NULL DEFAULT 0",
                "missed": "INTEGER NOT NULL DEFAULT 0",
            }
            for column, definition in migrations.items():
                if column not in existing:
                    self.conn.execute(f"ALTER TABLE installs ADD COLUMN {column} {definition}")
            row = self.conn.execute("SELECT value FROM meta WHERE key='history'").fetchone()
            if row is None:
                count = self.conn.execute("SELECT COUNT(*) AS c FROM installs").fetchone()["c"]
                self.conn.execute(
                    "INSERT INTO meta(key, value) VALUES('history', ?)",
                    (str(int(count)),),
                )

    def close(self) -> None:
        with self.lock:
            self.conn.close()

    def _stats_locked(self, now: int) -> dict[str, Any]:
        online = self.conn.execute(
            "SELECT COUNT(*) AS c FROM installs WHERE last_seen >= ?",
            (now - LEASE_SECONDS,),
        ).fetchone()["c"]
        seven_day = self.conn.execute(
            "SELECT COUNT(*) AS c FROM installs WHERE last_seen >= ?",
            (now - WEEK_SECONDS,),
        ).fetchone()["c"]
        row = self.conn.execute("SELECT value FROM meta WHERE key='history'").fetchone()
        history = int(row["value"]) if row else 0
        return {
            "ok": True,
            "online": int(online),
            "sevenDay": int(seven_day),
            "seven_day": int(seven_day),
            "history": history,
            "installs": history,
            "updatedAt": iso_utc(now),
            "updated_at": iso_utc(now),
        }

    def stats(self) -> dict[str, Any]:
        now = int(time.time())
        with self.lock:
            return self._stats_locked(now)

    def lease(
        self,
        token: str,
        version: str = "",
        platform: str = "",
        arch: str = "",
    ) -> dict[str, Any]:
        now = int(time.time())
        with self.lock, self.conn:
            row = self.conn.execute(
                "SELECT * FROM installs WHERE token = ?", (token,)
            ).fetchone()
            new_install = row is None
            previous_last_seen = int(row["last_seen"]) if row is not None else 0
            if new_install:
                self.conn.execute(
                    """
                    INSERT INTO installs
                      (token, first_seen, last_seen, version, platform, arch,
                       next_receipt_at, last_receipt_at, cycle_started_at, missed)
                    VALUES (?, ?, ?, ?, ?, ?, 0, 0, 0, 0)
                    """,
                    (token, now, now, version[:80], platform[:40], arch[:40]),
                )
                self.conn.execute(
                    "UPDATE meta SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT) "
                    "WHERE key='history'"
                )
            else:
                self.conn.execute(
                    """
                    UPDATE installs
                       SET last_seen = ?, version = ?, platform = ?, arch = ?
                     WHERE token = ?
                    """,
                    (now, version[:80], platform[:40], arch[:40], token),
                )

            row = self.conn.execute(
                "SELECT * FROM installs WHERE token = ?", (token,)
            ).fetchone()
            next_at = int(row["next_receipt_at"] or 0)
            lease_expired = previous_last_seen < now - LEASE_SECONDS
            next_changed = False
            if new_install or next_at <= 0:
                next_at = current_or_next_receipt(now)
                next_changed = True
            elif next_at <= now or lease_expired:
                # A missed/late receipt goes back to the queue for the next
                # three-hour cycle instead of getting a second slot now.
                next_at = next_receipt_after(now)
                next_changed = True
            if next_changed:
                self.conn.execute(
                    """
                    UPDATE installs
                       SET next_receipt_at = ?, cycle_started_at = ?
                     WHERE token = ?
                    """,
                    (next_at, cycle_start(next_at), token),
                )

            stats = self._stats_locked(now)
            stats.update(
                {
                    "new_install": new_install,
                    "lease_until": iso_utc(now + LEASE_SECONDS),
                    "next_receipt_at": iso_utc(next_at),
                    "cycle_started_at": iso_utc(cycle_start(next_at)),
                    "cycle_ends_at": iso_utc(cycle_start(next_at) + CYCLE_SECONDS),
                }
            )
            return stats

    def receipt(self, token: str) -> Optional[dict[str, Any]]:
        now = int(time.time())
        with self.lock, self.conn:
            row = self.conn.execute(
                "SELECT * FROM installs WHERE token = ?", (token,)
            ).fetchone()
            if row is None:
                return None
            next_at = next_receipt_after(now)
            self.conn.execute(
                """
                UPDATE installs
                   SET last_seen = ?, last_receipt_at = ?, next_receipt_at = ?,
                       cycle_started_at = ?, missed = 0
                 WHERE token = ?
                """,
                (now, now, next_at, cycle_start(next_at), token),
            )
            stats = self._stats_locked(now)
            stats.update(
                {
                    "lease_until": iso_utc(now + LEASE_SECONDS),
                    "next_receipt_at": iso_utc(next_at),
                    "cycle_started_at": iso_utc(cycle_start(next_at)),
                    "cycle_ends_at": iso_utc(cycle_start(next_at) + CYCLE_SECONDS),
                }
            )
            return stats

    def miss(self, token: str) -> Optional[dict[str, Any]]:
        """Record a missed receipt; after three misses, requeue next cycle."""
        now = int(time.time())
        with self.lock, self.conn:
            row = self.conn.execute(
                "SELECT * FROM installs WHERE token = ?", (token,)
            ).fetchone()
            if row is None:
                return None
            missed = int(row["missed"] or 0) + 1
            next_at = int(row["next_receipt_at"] or 0)
            if missed >= 3:
                next_at = next_receipt_after(now)
                missed = 0
            self.conn.execute(
                "UPDATE installs SET missed = ?, next_receipt_at = ?, cycle_started_at = ? "
                "WHERE token = ?",
                (missed, next_at, cycle_start(next_at), token),
            )
            stats = self._stats_locked(now)
            stats.update(
                {
                    "missed": missed,
                    "requeued": missed == 0,
                    "lease_until": iso_utc(now + LEASE_SECONDS),
                    "next_receipt_at": iso_utc(next_at),
                    "cycle_started_at": iso_utc(cycle_start(next_at)),
                    "cycle_ends_at": iso_utc(cycle_start(next_at) + CYCLE_SECONDS),
                }
            )
            return stats


def _json_bytes(payload: dict[str, Any]) -> bytes:
    return json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")


class LeaseHandler(BaseHTTPRequestHandler):
    server_version = f"{SERVICE_NAME}/{SERVICE_VERSION}"
    protocol_version = "HTTP/1.1"

    # Set by make_server.
    store: LeaseStore

    def log_message(self, fmt: str, *args: Any) -> None:
        # Keep access logs useful without printing request bodies or tokens.
        sys.stderr.write("%s - - [%s] %s\n" % (self.client_address[0], self.log_date_time_string(), fmt % args))

    def _send(self, status: int, payload: dict[str, Any]) -> None:
        if status in (204, 304):
            self.send_response(status)
            self.send_header("Cache-Control", "no-store")
            self.send_header("Access-Control-Allow-Origin", "*")
            self.send_header("Access-Control-Allow-Headers", "content-type")
            self.send_header("Access-Control-Allow-Methods", "GET,POST,OPTIONS")
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        body = _json_bytes(payload)
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Headers", "content-type")
        self.send_header("Access-Control-Allow-Methods", "GET,POST,OPTIONS")
        self.end_headers()
        self.wfile.write(body)

    def _read_json(self) -> Optional[dict[str, Any]]:
        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            return None
        if length < 0 or length > MAX_BODY_BYTES:
            return None
        raw = self.rfile.read(length)
        try:
            payload = json.loads(raw.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError):
            return None
        return payload if isinstance(payload, dict) else None

    def do_OPTIONS(self) -> None:  # noqa: N802
        self._send(204, {})

    def do_GET(self) -> None:  # noqa: N802
        path = self.path.split("?", 1)[0].rstrip("/") or "/"
        if path == "/health":
            self._send(
                200,
                {
                    "ok": True,
                    "service": SERVICE_NAME,
                    "version": SERVICE_VERSION,
                    "at": iso_utc(time.time()),
                },
            )
            return
        if path == "/v1/stats":
            self._send(200, self.store.stats())
            return
        self._send(404, {"ok": False, "error": "not_found"})

    def do_POST(self) -> None:  # noqa: N802
        path = self.path.split("?", 1)[0].rstrip("/")
        payload = self._read_json()
        if payload is None:
            self._send(400, {"ok": False, "error": "invalid_json"})
            return
        token = payload.get("token")
        if not isinstance(token, str) or not TOKEN_RE.match(token):
            self._send(400, {"ok": False, "error": "invalid_token"})
            return

        if path == "/v1/lease":
            self._send(
                200,
                self.store.lease(
                    token,
                    str(payload.get("version", "")),
                    str(payload.get("platform", "")),
                    str(payload.get("arch", "")),
                ),
            )
            return
        if path == "/v1/receipt":
            result = self.store.receipt(token)
            if result is None:
                self._send(404, {"ok": False, "error": "claim_required"})
            else:
                self._send(200, result)
            return
        if path == "/v1/miss":
            result = self.store.miss(token)
            if result is None:
                self._send(404, {"ok": False, "error": "claim_required"})
            else:
                self._send(200, result)
            return
        self._send(404, {"ok": False, "error": "not_found"})


def make_server(host: str, port: int, db_path: str) -> ThreadingHTTPServer:
    store = LeaseStore(db_path)
    handler = type("ConfiguredLeaseHandler", (LeaseHandler,), {"store": store})
    httpd = ThreadingHTTPServer((host, port), handler)
    httpd.daemon_threads = True
    return httpd


def main() -> None:
    host = os.environ.get("TM_LEASE_HOST", "0.0.0.0")
    port = int(os.environ.get("TM_LEASE_PORT", "38081"))
    db_path = os.environ.get(
        "TM_LEASE_DB", "/opt/timemachine-lease/data/lease.sqlite3"
    )
    httpd = make_server(host, port, db_path)
    sys.stderr.write(f"{SERVICE_NAME} {SERVICE_VERSION} listening on {host}:{port}\n")
    httpd.serve_forever()


if __name__ == "__main__":
    main()
