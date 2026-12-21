"""Unit tests for deterministic pure-Python topic extractor."""

from __future__ import annotations

from backend.topic_extractor import extract_topics_from_messages


def test_empty_and_filler_only_messages() -> None:
    assert extract_topics_from_messages([]) == []
    assert extract_topics_from_messages(["Hey Aria, yeah just really like ok thanks!"]) == []


def test_extracts_meaningful_topics_and_caps_at_five() -> None:
    messages = [
        "Hey Aria, I was cooking pasta with roasted garlic tonight",
        "Pasta sauce needs basil and parmesan honestly",
        "Later I need to debug TypeScript generics and React hooks",
        "Also planning a weekend hiking trip with my camera",
    ]
    topics = extract_topics_from_messages(messages, max_topics=5)
    assert 1 <= len(topics) <= 5
    # High-frequency / recent terms are included, fillers/stopwords excluded
    assert "aria" not in topics
    assert "hey" not in topics
    assert "pasta" in topics
    assert any(t in topics for t in ("typescript", "hiking", "camera", "generics"))


def test_respects_max_topics_and_hyphenated_terms() -> None:
    messages = [
        "Working on full-stack web apps with python fastapi sqlite uvicorn pytest",
        "Deploying a single-page frontend tomorrow",
    ]
    topics = extract_topics_from_messages(messages, max_topics=3)
    assert len(topics) == 3
    all_topics = extract_topics_from_messages(messages, max_topics=10)
    assert "full-stack" in all_topics or "single-page" in all_topics


def test_filters_generic_live_chat_noise_words() -> None:
    messages = [
        "TypeScript inference keeps passing earlier callbacks, remember?",
    ]
    topics = extract_topics_from_messages(messages, max_topics=5)
    for noisy in ("keeps", "passing", "earlier", "remember"):
        assert noisy not in topics
    assert "typescript" in topics
    assert "inference" in topics
    assert "callbacks" in topics
