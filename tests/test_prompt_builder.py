"""Unit tests for token-budgeted prompt builder (Doc 07)."""

from __future__ import annotations

from datetime import UTC, datetime
from pathlib import Path

import pytest

from backend.config import load_config
from backend.prompt_builder import (
    GREETING_STYLE_BY_TOD,
    PROACTIVE_TYPES,
    SLEEPY_BEHAVIOR_LINE,
    TIME_OF_DAY_MOOD_BASELINE,
    TONE_GUIDANCE_BY_TIER,
    PromptBudgetError,
    PromptBuilder,
    away_bucket_label,
    build_facts_block,
    build_familiarity_line,
    build_greeting_style,
    build_time_of_day_line,
    estimate_tokens,
    familiarity_tier,
    is_sleepy_hour,
    render_template,
    select_next_proactive_type,
    time_of_day_label,
)


def _cfg():
    return load_config(Path("config.example.toml"))


def test_render_template_handles_braces_in_values() -> None:
    out = render_template("Hi {{NAME}}, fact: {{FACT}}", {"NAME": "User", "FACT": "loves {python}"})
    assert out == "Hi User, fact: loves {python}"


def test_startup_budget_within_limit_and_fails_loud_when_over() -> None:
    cfg = _cfg()
    builder = PromptBuilder(cfg)
    assert builder.validate_startup_budget("text2text") <= cfg.prompt_budget.max_system_tokens
    assert builder.validate_startup_budget("speech2speech") <= cfg.prompt_budget.max_system_tokens

    # Force budget overflow
    cfg.prompt_budget.max_system_tokens = 10
    bad_builder = PromptBuilder(cfg)
    with pytest.raises(PromptBudgetError):
        bad_builder.validate_startup_budget("text2text")


def test_facts_overflow_respects_sort_order_and_surfaces_excluded() -> None:
    facts = [
        {"id": 1, "fact": "second " + "b" * 100, "sort_order": 2},
        {"id": 2, "fact": "first " + "a" * 50, "sort_order": 0},
        {"id": 3, "fact": "third " + "c" * 100, "sort_order": 3},
    ]
    res = build_facts_block(facts, max_tokens=40)
    assert "first" in res.block
    assert res.included_count == 1
    assert res.excluded_count == 2
    assert res.token_usage <= 40


def test_pair_truncation_prevents_orphan_assistant_and_keeps_cancelled_partial() -> None:
    cfg = _cfg()
    # Set tight history budget so oldest pair gets dropped
    pair_text = "x" * 90  # ~31 tokens each -> ~62 tokens per pair
    cfg.prompt_budget.max_history_tokens = 100
    builder = PromptBuilder(cfg)

    # Recent messages ordered DESC (newest first):
    # chronological: [orphan_asst, u1, a1, u2, a2(cancelled)]
    recent_desc = [
        {"role": "assistant", "content": f"a2 {pair_text}", "status": "cancelled"},
        {"role": "user", "content": f"u2 {pair_text}", "status": "completed"},
        {"role": "assistant", "content": f"a1 {pair_text}", "status": "completed"},
        {"role": "user", "content": f"u1 {pair_text}", "status": "completed"},
        {"role": "assistant", "content": "orphan assistant reply", "status": "completed"},
    ]

    built = builder.build_messages(
        mode="speech2speech",
        facts=[{"id": 1, "fact": "Lives in Ranchi", "sort_order": 0}],
        recent_messages_desc=recent_desc,
        current_user_text="hello now",
    )

    assert built.messages[0]["role"] == "system"
    assert "Lives in Ranchi" in built.messages[0]["content"]
    assert "speakable text only" in built.messages[0]["content"]
    assert built.messages[-1] == {"role": "user", "content": "hello now"}
    # Only u2+a2 fit (u1+a1 dropped), orphan skipped
    assert built.pairs_included == 1
    assert built.pairs_dropped == 1
    assert built.messages[1]["role"] == "user"
    assert built.messages[1]["content"].startswith("u2 ")
    assert built.messages[2]["role"] == "assistant"
    assert built.messages[2]["content"].startswith("a2 ")
    assert all("orphan" not in m["content"] for m in built.messages)
    # Current user message appears exactly once
    assert sum(1 for m in built.messages if m["content"] == "hello now") == 1


def test_current_user_message_never_dropped_even_if_large() -> None:
    cfg = _cfg()
    cfg.prompt_budget.max_history_tokens = 10
    builder = PromptBuilder(cfg)
    built = builder.build_messages(
        mode="text2text",
        facts=[],
        recent_messages_desc=[
            {"role": "assistant", "content": "old reply"},
            {"role": "user", "content": "old msg"},
        ],
        current_user_text="a" * 120,
    )
    assert len(built.messages) == 2
    assert built.messages[-1]["content"] == "a" * 120
    assert built.pairs_included == 0
    assert built.pairs_dropped == 1


def test_greeting_prompt_is_ephemeral_and_bucketed() -> None:
    cfg = _cfg()
    builder = PromptBuilder(cfg)
    now_dt = datetime(2026, 12, 21, 9, 30, tzinfo=UTC)
    assert time_of_day_label(now_dt) == "morning"
    assert away_bucket_label(7 * 3600 * 1000, now_dt) == "since earlier today"
    assert away_bucket_label(14 * 3600 * 1000, now_dt) == "since yesterday"
    assert away_bucket_label(40 * 3600 * 1000, now_dt) == "for over a day"

    built = builder.build_greeting_messages(
        mode="text2text",
        facts=[],
        away_ms=14 * 3600 * 1000,
        now_dt=now_dt,
    )
    assert len(built.messages) == 2
    assert built.messages[0]["role"] == "system"
    assert built.messages[1] == {"role": "user", "content": "(opened app)"}
    content = built.messages[0]["content"]
    assert "[Ephemeral instruction for this turn only]" in content
    assert "since yesterday" in content
    assert "morning" in content
    assert "Do not mention exact hours away" in content
    assert "14" not in content
    assert estimate_tokens("abc") == 1
    assert estimate_tokens("abcd") == 2


def test_familiarity_line_and_worst_case_budget() -> None:
    now_dt = datetime(2026, 12, 21, 9, 30, tzinfo=UTC)
    now_ms = int(now_dt.timestamp() * 1000)

    assert build_familiarity_line(None, now_dt=now_dt) == ""

    no_topics = {
        "first_met_at": now_ms - 5 * 86_400_000,
        "total_sessions": 3,
        "total_turns": 12,
        "last_topics": [],
    }
    line_no_topics = build_familiarity_line(no_topics, now_dt=now_dt)
    assert "known each other 5 days, talked 3 times." in line_no_topics
    assert "recent topics:" not in line_no_topics
    assert "never recite" in line_no_topics

    with_topics = {
        "first_met_at": now_ms - 12 * 86_400_000,
        "total_sessions": 7,
        "total_turns": 42,
        "last_topics": [
            "typescript-generics",
            "sourdough-starter",
            "landscape-photography",
            "mechanical-keyboards",
            "embedded-systems",
        ],
    }
    line_with_topics = build_familiarity_line(with_topics, now_dt=now_dt)
    assert (
        "known each other 12 days, talked 7 times, recent topics: "
        "typescript-generics, sourdough-starter, landscape-photography, "
        "mechanical-keyboards, embedded-systems."
    ) in line_with_topics

    cfg = _cfg()
    builder = PromptBuilder(cfg)
    built = builder.build_messages(
        mode="text2text",
        facts=[],
        recent_messages_desc=[],
        current_user_text="Hey!",
        companion_state=with_topics,
        now_dt=now_dt,
    )
    assert built.system_tokens <= cfg.prompt_budget.max_system_tokens
    assert line_with_topics in built.messages[0]["content"]


def test_familiarity_tiers_and_tone_progression_budget() -> None:
    assert familiarity_tier(0) == "new"
    assert familiarity_tier(2) == "new"
    assert familiarity_tier(3) == "familiar"
    assert familiarity_tier(13) == "familiar"
    assert familiarity_tier(14) == "close"
    assert familiarity_tier(90) == "close"

    now_dt = datetime(2026, 12, 21, 9, 30, tzinfo=UTC)
    now_ms = int(now_dt.timestamp() * 1000)
    long_topics = [
        "typescript-generics",
        "sourdough-starter",
        "landscape-photography",
        "mechanical-keyboards",
        "embedded-systems",
    ]
    cfg = _cfg()
    builder = PromptBuilder(cfg)

    for days, expected_tier in [(1, "new"), (7, "familiar"), (30, "close")]:
        state = {
            "first_met_at": now_ms - days * 86_400_000,
            "total_sessions": 5,
            "total_turns": 25,
            "last_topics": long_topics,
        }
        built = builder.build_messages(
            mode="text2text",
            facts=[],
            recent_messages_desc=[],
            current_user_text="Should I grab another coffee or go to sleep?",
            companion_state=state,
            now_dt=now_dt,
        )
        system_content = built.messages[0]["content"]
        assert TONE_GUIDANCE_BY_TIER[expected_tier] in system_content
        assert built.system_tokens <= cfg.prompt_budget.max_system_tokens


def test_startup_budget_includes_worst_case_familiarity_block() -> None:
    cfg = _cfg()
    builder = PromptBuilder(cfg)
    _, bare_tokens, _ = builder.render_system_prompt(mode="text2text", facts=[])
    worst_tokens = builder.validate_startup_budget("text2text")
    assert worst_tokens > bare_tokens
    assert worst_tokens <= cfg.prompt_budget.max_system_tokens

    # Budget big enough for bare prompt but too small for worst-case familiarity must fail loud
    cfg.prompt_budget.max_system_tokens = bare_tokens + 10
    tight_builder = PromptBuilder(cfg)
    with pytest.raises(PromptBudgetError):
        tight_builder.validate_startup_budget("text2text")


def test_time_of_day_routine_and_sleepy_behavior() -> None:
    morning = datetime(2026, 12, 21, 9, 0, tzinfo=UTC)
    afternoon = datetime(2026, 12, 21, 14, 0, tzinfo=UTC)
    evening = datetime(2026, 12, 21, 19, 0, tzinfo=UTC)
    early_night = datetime(2026, 12, 21, 22, 30, tzinfo=UTC)
    late_night = datetime(2026, 12, 21, 23, 30, tzinfo=UTC)
    after_midnight = datetime(2026, 12, 22, 2, 15, tzinfo=UTC)

    assert time_of_day_label(morning) == "morning"
    assert time_of_day_label(afternoon) == "afternoon"
    assert time_of_day_label(evening) == "evening"
    assert time_of_day_label(early_night) == "night"
    assert time_of_day_label(late_night) == "night"
    assert time_of_day_label(after_midnight) == "night"

    assert is_sleepy_hour(morning) is False
    assert is_sleepy_hour(early_night) is False
    assert is_sleepy_hour(late_night) is True
    assert is_sleepy_hour(after_midnight) is True

    assert build_time_of_day_line(morning) == TIME_OF_DAY_MOOD_BASELINE["morning"]
    assert SLEEPY_BEHAVIOR_LINE not in build_time_of_day_line(early_night)
    assert SLEEPY_BEHAVIOR_LINE in build_time_of_day_line(late_night)
    assert SLEEPY_BEHAVIOR_LINE in build_time_of_day_line(after_midnight)

    assert GREETING_STYLE_BY_TOD["morning"] in build_greeting_style(morning)
    assert "sleepy" not in build_greeting_style(morning)
    assert "sleepy" in build_greeting_style(late_night)

    cfg = _cfg()
    builder = PromptBuilder(cfg)
    greet_morning = builder.build_greeting_messages(
        mode="text2text", facts=[], away_ms=10 * 3600 * 1000, now_dt=morning
    )
    greet_late = builder.build_greeting_messages(
        mode="text2text", facts=[], away_ms=10 * 3600 * 1000, now_dt=late_night
    )
    assert TIME_OF_DAY_MOOD_BASELINE["morning"] in greet_morning.messages[0]["content"]
    assert GREETING_STYLE_BY_TOD["morning"] in greet_morning.messages[0]["content"]
    assert SLEEPY_BEHAVIOR_LINE not in greet_morning.messages[0]["content"]

    assert TIME_OF_DAY_MOOD_BASELINE["night"] in greet_late.messages[0]["content"]
    assert SLEEPY_BEHAVIOR_LINE in greet_late.messages[0]["content"]
    assert "sleepy" in greet_late.messages[0]["content"]


def test_proactive_rotation_and_prompt_builder() -> None:
    topics = ["sourdough"]
    facts = [{"id": 1, "fact": "Lives in Ranchi", "sort_order": 0}]
    used: list[str] = []
    for expected in PROACTIVE_TYPES:
        nxt = select_next_proactive_type(used, topics=topics, facts=facts)
        assert nxt == expected
        used.append(nxt)
    # No repeats in the same day
    assert select_next_proactive_type(used, topics=topics, facts=facts) is None

    # Without topics or facts, skips ungrounded types first
    assert select_next_proactive_type([], topics=[], facts=[]) == "time_comment"

    cfg = _cfg()
    builder = PromptBuilder(cfg)
    now_dt = datetime(2026, 12, 21, 15, 0, tzinfo=UTC)
    built = builder.build_proactive_messages(
        mode="text2text",
        proactive_type="topic_callback",
        facts=facts,
        companion_state={"first_met_at": int(now_dt.timestamp() * 1000), "last_topics": topics},
        now_dt=now_dt,
    )
    assert len(built.messages) == 2
    assert built.messages[1] == {"role": "user", "content": "(quiet moment)"}
    assert "sourdough" in built.messages[0]["content"]
    assert "Do not guess or hallucinate" in built.messages[0]["content"]


def test_last_session_summary_in_facts_block() -> None:
    res = build_facts_block(
        [{"id": 1, "fact": "Lives in Ranchi", "sort_order": 0}],
        max_tokens=100,
        last_summary="Discussed preparing for Friday's presentation.",
    )
    assert "Last session summary: Discussed preparing for Friday's presentation." in res.block
    assert "Lives in Ranchi" in res.block
    assert res.included_count == 1
    assert res.token_usage <= 100
