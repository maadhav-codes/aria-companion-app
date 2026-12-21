"""SQLite database layer with WAL mode, migrations, and CRUD helpers (Doc 05)."""

from __future__ import annotations

import json
import re
import sqlite3
import threading
import time
from pathlib import Path
from typing import Any

MIGRATIONS_DIR = Path(__file__).parent / "migrations"
_MIGRATION_RE = re.compile(r"^(\d+)_.*\.sql$")
LAST_SEEN_KEY = "last_seen_at"
SETTINGS_KEY = "user_settings"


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
        is_proactive: bool = False,
    ) -> dict[str, Any]:
        ts = now_ms() if created_at is None else created_at
        with self._lock, self.conn:
            cur = self.conn.execute(
                """
                INSERT INTO messages
                    (session_id, turn_id, role, content, mode, status, created_at, is_proactive)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?);
                """,
                (session_id, turn_id, role, content, mode, status, ts, int(is_proactive)),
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

    def get_settings_overrides(self) -> dict[str, Any]:
        raw = self.get_state(SETTINGS_KEY)
        if not raw:
            return {}
        try:
            parsed = json.loads(raw)
        except json.JSONDecodeError:
            return {}
        return parsed if isinstance(parsed, dict) else {}

    def save_settings_overrides(self, data: dict[str, Any]) -> None:
        self.set_state(SETTINGS_KEY, json.dumps(data))

    # --- Companion state (familiarity counters) ---

    @staticmethod
    def _parse_topics(raw: Any) -> list[str]:
        if isinstance(raw, list):
            return [str(t).strip() for t in raw if str(t).strip()]
        if not isinstance(raw, str):
            return []
        try:
            parsed = json.loads(raw)
        except json.JSONDecodeError:
            return []
        if not isinstance(parsed, list):
            return []
        return [str(t).strip() for t in parsed if str(t).strip()]

    def _row_to_companion_state(self, row: sqlite3.Row) -> dict[str, Any]:
        return {
            "first_met_at": int(row["first_met_at"]),
            "total_sessions": int(row["total_sessions"]),
            "total_turns": int(row["total_turns"]),
            "last_topics": self._parse_topics(row["last_topics"]),
        }

    def _ensure_companion_state_unlocked(self, now_ts: int | None = None) -> sqlite3.Row:
        row = self.conn.execute(
            "SELECT id, first_met_at, total_sessions, total_turns, last_topics "
            "FROM companion_state WHERE id = 1;"
        ).fetchone()
        if row is not None:
            return row
        ts = now_ms() if now_ts is None else now_ts
        seed_row = self.conn.execute(
            "SELECT COALESCE(MIN(created_at), ?) FROM messages;", (ts,)
        ).fetchone()
        first_met_at = int(seed_row[0]) if seed_row is not None else ts
        self.conn.execute(
            """
            INSERT OR IGNORE INTO companion_state
                (id, first_met_at, total_sessions, total_turns, last_topics)
            VALUES (1, ?, 0, 0, '[]');
            """,
            (first_met_at,),
        )
        return self.conn.execute(
            "SELECT id, first_met_at, total_sessions, total_turns, last_topics "
            "FROM companion_state WHERE id = 1;"
        ).fetchone()

    def get_companion_state(self) -> dict[str, Any]:
        with self._lock, self.conn:
            row = self._ensure_companion_state_unlocked()
            return self._row_to_companion_state(row)

    def increment_session(self) -> dict[str, Any]:
        with self._lock, self.conn:
            self._ensure_companion_state_unlocked()
            self.conn.execute(
                "UPDATE companion_state SET total_sessions = total_sessions + 1 WHERE id = 1;"
            )
            row = self.conn.execute(
                "SELECT id, first_met_at, total_sessions, total_turns, last_topics "
                "FROM companion_state WHERE id = 1;"
            ).fetchone()
            return self._row_to_companion_state(row)

    def increment_turn(self) -> dict[str, Any]:
        with self._lock, self.conn:
            self._ensure_companion_state_unlocked()
            self.conn.execute(
                "UPDATE companion_state SET total_turns = total_turns + 1 WHERE id = 1;"
            )
            row = self.conn.execute(
                "SELECT id, first_met_at, total_sessions, total_turns, last_topics "
                "FROM companion_state WHERE id = 1;"
            ).fetchone()
            return self._row_to_companion_state(row)

    def append_topics(self, new_topics: list[str], max_topics: int = 5) -> list[str]:
        cleaned_new = [str(t).strip() for t in new_topics if str(t).strip()]
        with self._lock, self.conn:
            row = self._ensure_companion_state_unlocked()
            existing = self._parse_topics(row["last_topics"])
            if not cleaned_new:
                return existing[-max_topics:] if max_topics > 0 else []
            merged: list[str] = []
            seen: set[str] = set()
            for topic in reversed([*existing, *cleaned_new]):
                key = topic.lower()
                if key not in seen:
                    seen.add(key)
                    merged.append(topic)
            merged.reverse()
            merged = merged[-max_topics:] if max_topics > 0 else []
            self.conn.execute(
                "UPDATE companion_state SET last_topics = ? WHERE id = 1;",
                (json.dumps(merged),),
            )
            return merged

    def get_session_user_messages(self, session_id: str) -> list[str]:
        with self._lock:
            rows = self.conn.execute(
                """
                SELECT content FROM messages
                WHERE session_id = ? AND role = 'user'
                ORDER BY created_at ASC, id ASC;
                """,
                (session_id,),
            ).fetchall()
            return [str(r["content"]) for r in rows]

    def has_session_user_messages(self, session_id: str) -> bool:
        with self._lock:
            row = self.conn.execute(
                """
                SELECT 1 FROM messages
                WHERE session_id = ? AND role = 'user'
                LIMIT 1;
                """,
                (session_id,),
            ).fetchone()
            return row is not None

    # --- Proactive initiation log ---

    def get_proactive_types_for_day(self, day_key: str) -> list[str]:
        with self._lock:
            rows = self.conn.execute(
                """
                SELECT proactive_type FROM proactive_log
                WHERE day_key = ?
                ORDER BY created_at ASC, id ASC;
                """,
                (day_key,),
            ).fetchall()
            return [str(r["proactive_type"]) for r in rows]

    def log_proactive(
        self,
        proactive_type: str,
        day_key: str,
        created_at: int | None = None,
    ) -> None:
        ts = now_ms() if created_at is None else created_at
        with self._lock, self.conn:
            self.conn.execute(
                """
                INSERT INTO proactive_log (proactive_type, day_key, created_at)
                VALUES (?, ?, ?);
                """,
                (proactive_type, day_key, ts),
            )

    # --- Automatic fact deduplication & session summaries ---

    @staticmethod
    def _fact_tokens(text: str) -> set[str]:
        return {w for w in re.findall(r"[a-z0-9]+", text.lower()) if len(w) >= 3}

    def upsert_fact_dedup(
        self,
        fact: str,
        *,
        max_facts_count: int = 50,
        max_fact_chars: int = 200,
    ) -> tuple[dict[str, Any] | None, bool]:
        """Insert fact if novel, or update existing near-duplicate.

        Returns (row_or_none, created_new).
        """
        cleaned = " ".join(fact.split()).strip()[:max_fact_chars]
        if not cleaned:
            return None, False
        lowered = cleaned.lower()
        new_tokens = self._fact_tokens(cleaned)

        with self._lock, self.conn:
            rows = self.conn.execute(
                "SELECT id, fact, sort_order, updated_at FROM user_facts "
                "ORDER BY sort_order ASC, id ASC;"
            ).fetchall()
            for r in rows:
                existing_text = str(r["fact"]).strip()
                if existing_text.lower() == lowered:
                    return dict(r), False
                if new_tokens:
                    ex_tokens = self._fact_tokens(existing_text)
                    if ex_tokens:
                        union = len(new_tokens | ex_tokens)
                        inter = len(new_tokens & ex_tokens)
                        if union > 0 and (inter / union) >= 0.72:
                            # Already represented closely; keep concise existing entry.
                            return dict(r), False

            if len(rows) >= max_facts_count:
                return None, False

            order_row = self.conn.execute(
                "SELECT COALESCE(MAX(sort_order), -1) + 1 FROM user_facts;"
            ).fetchone()
            sort_order = int(order_row[0])
            ts = now_ms()
            cur = self.conn.execute(
                "INSERT INTO user_facts (fact, sort_order, updated_at) VALUES (?, ?, ?);",
                (cleaned, sort_order, ts),
            )
            created = self.conn.execute(
                "SELECT id, fact, sort_order, updated_at FROM user_facts WHERE id = ?;",
                (cur.lastrowid,),
            ).fetchone()
            return dict(created), True

    def get_session_messages(self, session_id: str) -> list[dict[str, Any]]:
        with self._lock:
            rows = self.conn.execute(
                """
                SELECT role, content, created_at FROM messages
                WHERE session_id = ?
                ORDER BY created_at ASC, id ASC;
                """,
                (session_id,),
            ).fetchall()
            return [dict(r) for r in rows]

    def upsert_session_summary(
        self,
        session_id: str,
        summary: str,
        updated_at: int | None = None,
    ) -> dict[str, Any]:
        cleaned = " ".join(summary.split()).strip()[:320]
        ts = now_ms() if updated_at is None else updated_at
        with self._lock, self.conn:
            self.conn.execute(
                """
                INSERT INTO session_summaries (session_id, summary, updated_at)
                VALUES (?, ?, ?)
                ON CONFLICT(session_id) DO UPDATE SET
                    summary = excluded.summary,
                    updated_at = excluded.updated_at;
                """,
                (session_id, cleaned, ts),
            )
            row = self.conn.execute(
                "SELECT session_id, summary, updated_at FROM session_summaries "
                "WHERE session_id = ?;",
                (session_id,),
            ).fetchone()
            return dict(row)

    def get_recent_session_summaries(self, limit: int = 5) -> list[dict[str, Any]]:
        with self._lock:
            rows = self.conn.execute(
                """
                SELECT session_id, summary, updated_at FROM session_summaries
                ORDER BY updated_at DESC
                LIMIT ?;
                """,
                (limit,),
            ).fetchall()
            return [dict(r) for r in rows]

    def has_session_summary(self, session_id: str) -> bool:
        with self._lock:
            row = self.conn.execute(
                "SELECT 1 FROM session_summaries WHERE session_id = ? LIMIT 1;",
                (session_id,),
            ).fetchone()
            return row is not None
