"""Unit tests for SQLite schema, migrations, retention, and CRUD (Doc 05)."""

from __future__ import annotations

from pathlib import Path

from backend.db import Database


def test_wal_and_migration_idempotency(tmp_path: Path) -> None:
    db_path = tmp_path / "nested" / "companion.sqlite"
    db = Database(db_path)
    db.connect()
    assert db_path.exists()
    assert db.get_journal_mode() == "wal"
    assert db.get_user_version() == 4
    db.close()

    # Reconnect should be idempotent.
    db2 = Database(db_path)
    db2.connect()
    assert db2.get_user_version() == 4
    db2.close()


def test_message_insert_order_and_retention(tmp_path: Path) -> None:
    db_path = tmp_path / "companion.sqlite"
    db = Database(db_path, max_messages_retention=5)
    db.connect()
    for i in range(8):
        db.add_message(
            role="user" if i % 2 == 0 else "assistant",
            content=f"msg {i}",
            session_id="s1",
            turn_id=i,
            mode="text2text",
            status="cancelled" if i == 3 else "completed",
            created_at=1000 + i,
        )
    db.close()

    # Reconnecting triggers retention on startup.
    db2 = Database(db_path, max_messages_retention=5)
    db2.connect()
    assert db2.count_messages() == 5
    recent = db2.get_recent_messages(limit=10)
    assert [m["content"] for m in recent] == ["msg 7", "msg 6", "msg 5", "msg 4", "msg 3"]
    assert recent[-1]["status"] == "cancelled"
    assert db2.clear_messages() == 5
    assert not db2.has_messages()
    db2.close()


def test_facts_crud_and_last_seen(tmp_path: Path) -> None:
    db = Database(tmp_path / "companion.sqlite")
    db.connect()

    f1 = db.add_fact("Lives in Ranchi")
    f2 = db.add_fact("Drinks black coffee")
    assert f1["sort_order"] == 0
    assert f2["sort_order"] == 1

    updated = db.update_fact(f1["id"], "Lives in Ranchi, India", sort_order=5)
    assert updated is not None
    assert updated["fact"] == "Lives in Ranchi, India"
    assert [f["id"] for f in db.list_facts()] == [f2["id"], f1["id"]]

    assert db.delete_fact(f2["id"]) is True
    assert db.delete_fact(9999) is False
    assert db.clear_facts() == 1
    assert db.list_facts() == []

    assert db.get_last_seen_at() is None
    ts = db.set_last_seen_at(1734700000000)
    assert ts == 1734700000000
    assert db.get_last_seen_at() == 1734700000000
    db.close()


def test_companion_state_helpers_and_seeding(tmp_path: Path) -> None:
    db = Database(tmp_path / "companion.sqlite")
    db.connect()

    # Seed an earlier message so first_met_at inherits it.
    db.add_message(
        role="user",
        content="first hello",
        session_id="s1",
        turn_id=1,
        mode="text2text",
        created_at=1_700_000_000_000,
    )
    db.add_message(
        role="assistant",
        content="hi back",
        session_id="s1",
        turn_id=1,
        mode="text2text",
        created_at=1_700_000_001_000,
    )
    db.add_message(
        role="user",
        content="second question",
        session_id="s1",
        turn_id=2,
        mode="text2text",
        created_at=1_700_000_002_000,
    )
    db.add_message(
        role="user",
        content="other session",
        session_id="s2",
        turn_id=1,
        mode="text2text",
        created_at=1_700_000_003_000,
    )

    state = db.get_companion_state()
    assert state == {
        "first_met_at": 1_700_000_000_000,
        "total_sessions": 0,
        "total_turns": 0,
        "last_topics": [],
    }

    assert db.increment_session()["total_sessions"] == 1
    assert db.increment_turn()["total_turns"] == 1
    assert db.increment_turn()["total_turns"] == 2

    # Case-insensitive dedup keeps newest occurrence and caps at 5.
    topics = db.append_topics(["Pasta", "Coffee", "TypeScript"])
    assert topics == ["Pasta", "Coffee", "TypeScript"]
    topics = db.append_topics(["pasta", "Hiking", "Jazz", "Rust"])
    assert topics == ["Coffee", "TypeScript", "pasta", "Hiking", "Jazz", "Rust"][-5:]
    assert "pasta" in topics
    assert "Pasta" not in topics
    assert len(topics) == 5

    # Only user messages for the requested session in chronological order.
    assert db.get_session_user_messages("s1") == ["first hello", "second question"]
    assert db.get_session_user_messages("missing") == []
    assert db.has_session_user_messages("s1") is True
    assert db.has_session_user_messages("missing") is False

    # Proactive log & is_proactive flag
    pm = db.add_message(
        role="assistant",
        content="Just checking in!",
        session_id="s1",
        turn_id=0,
        mode="text2text",
        is_proactive=True,
    )
    assert pm["is_proactive"] == 1
    assert db.get_proactive_types_for_day("2026-12-21") == []
    db.log_proactive("topic_callback", "2026-12-21")
    db.log_proactive("time_comment", "2026-12-21")
    assert db.get_proactive_types_for_day("2026-12-21") == ["topic_callback", "time_comment"]
    assert db.get_proactive_types_for_day("2026-12-22") == []

    # Fact dedup & session summaries
    first, created1 = db.upsert_fact_dedup("Has a presentation on Friday")
    assert created1 is True
    assert first is not None
    dup, created2 = db.upsert_fact_dedup("has a presentation on Friday")
    assert created2 is False
    assert dup is not None
    assert dup["id"] == first["id"]
    near, created3 = db.upsert_fact_dedup("Has presentation on Friday")
    assert created3 is False
    assert near is not None
    assert near["id"] == first["id"]

    db.upsert_session_summary("s1", "Talked about Friday's presentation.")
    assert db.has_session_summary("s1") is True
    assert db.has_session_summary("missing") is False
    summaries = db.get_recent_session_summaries(limit=5)
    assert len(summaries) == 1
    assert summaries[0]["session_id"] == "s1"
    db.close()
