"""SQLite database layer with WAL mode, migrations, and CRUD helpers (Doc 05)."""

from __future__ import annotations

import re
import sqlite3
import threading
import time
from pathlib import Path
from typing import Any

MIGRATIONS_DIR = Path(__file__).parent / "migrations"
_MIGRATION_RE = re.compile(r"^(\d+)_.*\.sql$")
LAST_SEEN_KEY = "last_seen_at"


def now_ms() -> int:
    """Current unix timestamp in milliseconds UTC."""
    return int(time.time() * 1000)


class Database:
    """Thread-safe SQLite wrapper using WAL mode and numbered SQL migrations."""

    def __init__(
        self,
        db_path: str | Path,
        max_messages_retention: int = 5000,
        recent_messages_limit: int = 100,
    ) -> None:
        self.db_path = Path(db_path)
        self.max_messages_retention = max_messages_retention
        self.recent_messages_limit = recent_messages_limit
        self._lock = threading.RLock()
        self._conn: sqlite3.Connection | None = None

    def connect(self) -> None:
        """Open the SQLite connection, enable WAL, apply migrations, enforce retention."""
        with self._lock:
            self.db_path.parent.mkdir(parents=True, exist_ok=True)
            self._conn = sqlite3.connect(str(self.db_path), check_same_thread=False)
            self._conn.row_factory = sqlite3.Row
            self._conn.execute("PRAGMA journal_mode=WAL;")
            self._conn.execute("PRAGMA foreign_keys=ON;")
            self._apply_migrations()
            self._enforce_retention()

    def close(self) -> None:
        with self._lock:
            if self._conn is not None:
                self._conn.close()
                self._conn = None

    @property
    def conn(self) -> sqlite3.Connection:
        if self._conn is None:
            raise RuntimeError("Database is not connected. Call connect() first.")
        return self._conn

    def _apply_migrations(self) -> None:
        current_version = self.conn.execute("PRAGMA user_version;").fetchone()[0]
        migrations: list[tuple[int, Path]] = []
        for path in sorted(MIGRATIONS_DIR.glob("*.sql")):
            match = _MIGRATION_RE.match(path.name)
            if not match:
                continue
            version = int(match.group(1))
            if version > current_version:
                migrations.append((version, path))

        for version, path in migrations:
            sql = path.read_text(encoding="utf-8")
            with self.conn:
                self.conn.executescript(sql)
                self.conn.execute(f"PRAGMA user_version = {version};")

    def _enforce_retention(self) -> int:
        """Delete oldest messages if total count exceeds max_messages_retention."""
        with self.conn:
            row = self.conn.execute("SELECT COUNT(*) FROM messages;").fetchone()
            total = int(row[0])
            excess = total - self.max_messages_retention
            if excess <= 0:
                return 0
            cur = self.conn.execute(
                """
                DELETE FROM messages
                WHERE id IN (
                    SELECT id FROM messages
                    ORDER BY created_at ASC, id ASC
                    LIMIT ?
                );
                """,
                (excess,),
            )
            return cur.rowcount

    def get_journal_mode(self) -> str:
        with self._lock:
            return str(self.conn.execute("PRAGMA journal_mode;").fetchone()[0]).lower()

    def get_user_version(self) -> int:
        with self._lock:
            return int(self.conn.execute("PRAGMA user_version;").fetchone()[0])

    # --- Messages ---

    def add_message(
        self,
        *,
        role: str,
        content: str,
        session_id: str | None = None,
        turn_id: int | None = None,
        mode: str | None = None,
        status: str = "completed",
        created_at: int | None = None,
    ) -> dict[str, Any]:
        ts = now_ms() if created_at is None else created_at
        with self._lock, self.conn:
            cur = self.conn.execute(
                """
                INSERT INTO messages (session_id, turn_id, role, content, mode, status, created_at)
                VALUES (?, ?, ?, ?, ?, ?, ?);
                """,
                (session_id, turn_id, role, content, mode, status, ts),
            )
            row = self.conn.execute(
                "SELECT * FROM messages WHERE id = ?;", (cur.lastrowid,)
            ).fetchone()
            return dict(row)

    def get_recent_messages(
        self,
        limit: int | None = None,
        exclude_id: int | None = None,
    ) -> list[dict[str, Any]]:
        """Fetch recent messages ordered newest-first (DESC LIMIT)."""
        lim = self.recent_messages_limit if limit is None else limit
        with self._lock:
            if exclude_id is not None:
                rows = self.conn.execute(
                    """
                    SELECT * FROM messages
                    WHERE id != ?
                    ORDER BY created_at DESC, id DESC
                    LIMIT ?;
                    """,
                    (exclude_id, lim),
                ).fetchall()
            else:
                rows = self.conn.execute(
                    """
                    SELECT * FROM messages
                    ORDER BY created_at DESC, id DESC
                    LIMIT ?;
                    """,
                    (lim,),
                ).fetchall()
            return [dict(r) for r in rows]

    def has_messages(self) -> bool:
        with self._lock:
            row = self.conn.execute("SELECT 1 FROM messages LIMIT 1;").fetchone()
            return row is not None

    def count_messages(self) -> int:
        with self._lock:
            return int(self.conn.execute("SELECT COUNT(*) FROM messages;").fetchone()[0])

    def get_all_messages(self) -> list[dict[str, Any]]:
        with self._lock:
            rows = self.conn.execute(
                "SELECT * FROM messages ORDER BY created_at ASC, id ASC;"
            ).fetchall()
            return [dict(r) for r in rows]

    def clear_messages(self) -> int:
        with self._lock, self.conn:
            cur = self.conn.execute("DELETE FROM messages;")
            return cur.rowcount

    # --- Facts ---

    def list_facts(self) -> list[dict[str, Any]]:
        with self._lock:
            rows = self.conn.execute(
                "SELECT id, fact, sort_order, updated_at FROM user_facts "
                "ORDER BY sort_order ASC, id ASC;"
            ).fetchall()
            return [dict(r) for r in rows]

    def count_facts(self) -> int:
        with self._lock:
            return int(self.conn.execute("SELECT COUNT(*) FROM user_facts;").fetchone()[0])

    def get_fact(self, fact_id: int) -> dict[str, Any] | None:
        with self._lock:
            row = self.conn.execute(
                "SELECT id, fact, sort_order, updated_at FROM user_facts WHERE id = ?;",
                (fact_id,),
            ).fetchone()
            return dict(row) if row is not None else None

    def add_fact(self, fact: str, sort_order: int | None = None) -> dict[str, Any]:
        ts = now_ms()
        with self._lock, self.conn:
            if sort_order is None:
                row = self.conn.execute(
                    "SELECT COALESCE(MAX(sort_order), -1) + 1 FROM user_facts;"
                ).fetchone()
                sort_order = int(row[0])
            cur = self.conn.execute(
                "INSERT INTO user_facts (fact, sort_order, updated_at) VALUES (?, ?, ?);",
                (fact, sort_order, ts),
            )
            created = self.conn.execute(
                "SELECT id, fact, sort_order, updated_at FROM user_facts WHERE id = ?;",
                (cur.lastrowid,),
            ).fetchone()
            return dict(created)

    def update_fact(
        self, fact_id: int, fact: str, sort_order: int | None = None
    ) -> dict[str, Any] | None:
        ts = now_ms()
        with self._lock, self.conn:
            existing = self.conn.execute(
                "SELECT id, sort_order FROM user_facts WHERE id = ?;", (fact_id,)
            ).fetchone()
            if existing is None:
                return None
            new_order = existing["sort_order"] if sort_order is None else sort_order
            self.conn.execute(
                "UPDATE user_facts SET fact = ?, sort_order = ?, updated_at = ? WHERE id = ?;",
                (fact, new_order, ts, fact_id),
            )
            updated = self.conn.execute(
                "SELECT id, fact, sort_order, updated_at FROM user_facts WHERE id = ?;",
                (fact_id,),
            ).fetchone()
            return dict(updated)

    def delete_fact(self, fact_id: int) -> bool:
        with self._lock, self.conn:
            cur = self.conn.execute("DELETE FROM user_facts WHERE id = ?;", (fact_id,))
            return cur.rowcount > 0

    def clear_facts(self) -> int:
        with self._lock, self.conn:
            cur = self.conn.execute("DELETE FROM user_facts;")
            return cur.rowcount

    # --- App state ---

    def get_state(self, key: str) -> str | None:
        with self._lock:
            row = self.conn.execute("SELECT value FROM app_state WHERE key = ?;", (key,)).fetchone()
            return str(row[0]) if row is not None else None

    def set_state(self, key: str, value: str) -> None:
        with self._lock, self.conn:
            self.conn.execute(
                """
                INSERT INTO app_state (key, value) VALUES (?, ?)
                ON CONFLICT(key) DO UPDATE SET value = excluded.value;
                """,
                (key, value),
            )

    def get_last_seen_at(self) -> int | None:
        raw = self.get_state(LAST_SEEN_KEY)
        if raw is None:
            return None
        try:
            return int(raw)
        except ValueError:
            return None

    def set_last_seen_at(self, ts_ms: int | None = None) -> int:
        ts = now_ms() if ts_ms is None else ts_ms
        self.set_state(LAST_SEEN_KEY, str(ts))
        return ts
