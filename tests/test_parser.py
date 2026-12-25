"""Unit tests for buffered emotion tag parser, TTS normalizer, and clause chunker."""

from __future__ import annotations

from backend.parser import ClauseChunker, EmotionTagParser, normalize_for_tts


class FakeClock:
    def __init__(self) -> None:
        self.t = 0.0

    def __call__(self) -> float:
        return self.t

    def advance_ms(self, ms: float) -> None:
        self.t += ms / 1000.0


def test_split_tag_across_tokens_never_leaks_partial() -> None:
    parser = EmotionTagParser(["happy", "sad", "thoughtful"])
    events = []
    for tok in ["[ha", "pp", "y] ", "Hello there!"]:
        events.extend(parser.feed(tok))
    events.extend(parser.flush())

    assert events[0] == ("emotion", "happy")
    text = "".join(val for kind, val in events if kind == "text")
    assert text == " Hello there!"
    assert "[ha" not in text
    assert "]" not in text


def test_unknown_tag_and_second_tag_dropped_silently() -> None:
    parser = EmotionTagParser(["happy", "shy"])
    events = parser.feed("[excited] Hi! [happy] Great to see you. [shy] Really!")
    events.extend(parser.flush())

    emotions = [val for kind, val in events if kind == "emotion"]
    text = "".join(val for kind, val in events if kind == "text")
    assert emotions == ["happy"]
    assert "[excited]" not in text
    assert "[happy]" not in text
    assert "[shy]" not in text
    assert "Great to see you." in text


def test_unclosed_bracket_over_20_chars_flushes_as_plain_text() -> None:
    parser = EmotionTagParser(["happy"], max_buffer_chars=20)
    events = parser.feed("[this is way longer than twenty chars")
    text = "".join(val for kind, val in events if kind == "text")
    assert text.startswith("[this is way longer")
    assert not any(kind == "emotion" for kind, _ in events)


def test_unclosed_short_bracket_flushes_on_end_of_stream() -> None:
    parser = EmotionTagParser(["happy"])
    assert parser.feed("Hi [hap") == [("text", "Hi ")]
    assert parser.flush() == [("text", "[hap")]


def test_tts_normalization_strips_markdown_urls_and_emoji() -> None:
    raw = "Check **this** [link](https://example.com) out — it’s `cool`… 😊 https://foo.bar"  # noqa: RUF001
    normalized = normalize_for_tts(raw)
    assert "**" not in normalized
    assert "https://" not in normalized
    assert "😊" not in normalized
    assert "link" in normalized
    assert "it's" in normalized
    assert "cool..." in normalized
    assert "," in normalized


def test_chunker_first_and_later_thresholds_and_emotion_sync() -> None:
    clock = FakeClock()
    chunker = ClauseChunker(
        first_min_chars=20,
        first_timeout_ms=600,
        later_min_chars=40,
        later_timeout_ms=1000,
        max_clause_chars=180,
        clock=clock,
    )
    chunker.set_emotion("happy")

    # Too short (<20 chars) even with punctuation -> holds
    assert chunker.feed_text("Oh hi, ") == []
    # Now >= 20 chars with boundary -> emits first clause with emotion attached to seq=0
    c1 = chunker.feed_text("that is really nice to hear.")
    assert len(c1) == 1
    assert c1[0].seq == 0
    assert c1[0].emotion == "happy"

    # Second clause needs >= 40 chars
    assert chunker.feed_text("Short second bit. ") == []
    c2 = chunker.feed_text("And then a bit more text to push it past forty chars.")
    assert len(c2) == 1
    assert c2[0].seq == 1
    assert c2[0].emotion is None


def test_chunker_timeouts_and_flush() -> None:
    clock = FakeClock()
    chunker = ClauseChunker(
        first_min_chars=20,
        first_timeout_ms=600,
        later_min_chars=40,
        later_timeout_ms=1000,
        max_clause_chars=180,
        clock=clock,
    )
    assert chunker.feed_text("Hey there") == []
    clock.advance_ms(500)
    assert chunker.poll_timeout() == []
    clock.advance_ms(150)
    timed = chunker.poll_timeout()
    assert len(timed) == 1
    assert timed[0].raw_text == "Hey there"

    # Remainder flushed regardless of length on llm_done
    assert chunker.feed_text("Bye!") == []
    flushed = chunker.flush()
    assert len(flushed) == 1
    assert flushed[0].raw_text == "Bye!"


def test_chunker_hard_cap_180_chars() -> None:
    chunker = ClauseChunker(max_clause_chars=180)
    long_text = "word " * 50  # 250 chars, no punctuation
    clauses = chunker.feed_text(long_text)
    clauses.extend(chunker.flush())
    assert len(clauses) >= 2
    assert all(len(c.raw_text) <= 180 for c in clauses)
    rebuilt = " ".join(c.raw_text for c in clauses)
    assert rebuilt == long_text.strip()
