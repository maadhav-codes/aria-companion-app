"""Buffered emotion tag parser, TTS text normalizer, and clause chunker (Doc 04)."""

from __future__ import annotations

import re
import time
from collections.abc import Callable, Iterable
from dataclasses import dataclass

from backend.config import ChunkerConfig

_BOUNDARY_CHARS = {",", ";", "—", ".", "!", "?"}

# Markdown / URL / emoji normalization regexes
_MD_LINK_RE = re.compile(r"\[([^\]]+)\]\([^)]+\)")
_URL_RE = re.compile(r"https?://\S+|www\.\S+")
_HEADING_RE = re.compile(r"^\s{0,3}#{1,6}\s+", re.MULTILINE)
_BULLET_RE = re.compile(r"^\s*[-*•]\s+", re.MULTILINE)
_CODE_FENCE_RE = re.compile(r"```.*?```", re.DOTALL)
_INLINE_CODE_RE = re.compile(r"`([^`]+)`")
_EMPHASIS_RE = re.compile(r"(\*\*|__|\*|_|~~)")
# Covers common Unicode emoji & symbol blocks without stripping normal ASCII/punctuation.
_EMOJI_RE = re.compile(
    "["
    "\U0001f600-\U0001f64f"  # emoticons
    "\U0001f300-\U0001f5ff"  # symbols & pictographs
    "\U0001f680-\U0001f6ff"  # transport & map
    "\U0001f1e0-\U0001f1ff"  # flags
    "\U0001f900-\U0001f9ff"  # supplemental symbols
    "\U0001fa70-\U0001faff"  # extended pictographs
    "\u2600-\u26ff"          # misc symbols
    "\u2700-\u27bf"          # dingbats
    "\ufe0f"                 # variation selector
    "]+",
    flags=re.UNICODE,
)
_WHITESPACE_RE = re.compile(r"\s+")


def normalize_for_tts(text: str) -> str:
    """Normalize clause text for Kokoro TTS while chat UI keeps original text."""
    out = text
    out = _CODE_FENCE_RE.sub(" ", out)
    out = _MD_LINK_RE.sub(r"\1", out)
    out = _URL_RE.sub("", out)
    out = _HEADING_RE.sub("", out)
    out = _BULLET_RE.sub("", out)
    out = _INLINE_CODE_RE.sub(r"\1", out)
    out = _EMPHASIS_RE.sub("", out)
    out = _EMOJI_RE.sub("", out)
    # Normalize dashes, quotes, ellipsis to speakable punctuation
    out = out.replace("—", ", ").replace("–", ", ")
    out = out.replace("“", '"').replace("”", '"')
    out = out.replace("‘", "'").replace("’", "'")
    out = out.replace("…", "...")
    out = _WHITESPACE_RE.sub(" ", out).strip()
    return out


class EmotionTagParser:
    """Buffered stream parser that never leaks partial tags like `[hap`.

    - Buffers `[` until `]`.
    - Flushes buffer as plain text if it exceeds `max_buffer_chars` without `]`.
    - Emits allowlisted tags only, at most 1 tag per reply.
    - Drops unknown (and excess) tags silently.
    """

    def __init__(self, allowed_tags: Iterable[str], max_buffer_chars: int = 20) -> None:
        self.allowed_tags = {tag.strip().lower() for tag in allowed_tags if tag.strip()}
        self.max_buffer_chars = max_buffer_chars
        self._in_bracket = False
        self._bracket_buf = ""
        self._tag_emitted = False

    def feed(self, chunk: str) -> list[tuple[str, str]]:
        """Consume a streamed text chunk and return ('text'|'emotion', value) events."""
        events: list[tuple[str, str]] = []
        plain_out: list[str] = []

        def flush_plain() -> None:
            if plain_out:
                events.append(("text", "".join(plain_out)))
                plain_out.clear()

        for ch in chunk:
            if self._in_bracket:
                if ch == "[":
                    # Nested '[' means previous buffer wasn't a valid tag -> emit as plain text
                    plain_out.append(self._bracket_buf)
                    self._bracket_buf = "["
                    continue

                self._bracket_buf += ch
                if ch == "]":
                    tag = self._bracket_buf[1:-1].strip().lower()
                    self._in_bracket = False
                    self._bracket_buf = ""
                    if tag in self.allowed_tags and not self._tag_emitted:
                        flush_plain()
                        events.append(("emotion", tag))
                        self._tag_emitted = True
                    # Unknown or duplicate tag is dropped silently.
                    continue

                if len(self._bracket_buf) > self.max_buffer_chars:
                    plain_out.append(self._bracket_buf)
                    self._bracket_buf = ""
                    self._in_bracket = False
            else:
                if ch == "[":
                    self._in_bracket = True
                    self._bracket_buf = "["
                else:
                    plain_out.append(ch)

        flush_plain()
        return events

    def flush(self) -> list[tuple[str, str]]:
        """Flush any incomplete bracket buffer at end-of-stream as plain text."""
        if self._in_bracket and self._bracket_buf:
            text = self._bracket_buf
            self._bracket_buf = ""
            self._in_bracket = False
            return [("text", text)]
        return []


@dataclass
class Clause:
    seq: int
    raw_text: str
    tts_text: str
    emotion: str | None = None


class ClauseChunker:
    """Streams clean text into TTS-ready clauses per Doc 04 rules.

    - First clause: >= first_min_chars on boundary OR first_timeout_ms wait
    - Later clauses: >= later_min_chars on boundary OR later_timeout_ms wait
    - Hard cap: max_clause_chars (force split at nearest space/boundary)
    - Flush remainder on llm_done regardless of length
    """

    def __init__(
        self,
        *,
        first_min_chars: int = 20,
        first_timeout_ms: int = 600,
        later_min_chars: int = 40,
        later_timeout_ms: int = 1000,
        max_clause_chars: int = 180,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        self.first_min_chars = first_min_chars
        self.first_timeout_ms = first_timeout_ms
        self.later_min_chars = later_min_chars
        self.later_timeout_ms = later_timeout_ms
        self.max_clause_chars = max_clause_chars
        self._clock = clock

        self._buffer = ""
        self._buffer_started_at: float | None = None
        self._emitted_count = 0
        self._pending_emotion: str | None = None

    @classmethod
    def from_config(
        cls,
        cfg: ChunkerConfig,
        clock: Callable[[], float] = time.monotonic,
    ) -> ClauseChunker:
        return cls(
            first_min_chars=cfg.first_clause_min_chars,
            first_timeout_ms=cfg.first_clause_timeout_ms,
            later_min_chars=cfg.later_clause_min_chars,
            later_timeout_ms=cfg.later_clause_timeout_ms,
            max_clause_chars=cfg.max_clause_chars,
            clock=clock,
        )

    def _current_min_chars(self) -> int:
        return self.first_min_chars if self._emitted_count == 0 else self.later_min_chars

    def _current_timeout_ms(self) -> int:
        return self.first_timeout_ms if self._emitted_count == 0 else self.later_timeout_ms

    def set_emotion(self, tag: str) -> None:
        """Attach an allowlisted emotion tag to the next emitted clause."""
        if self._pending_emotion is None:
            self._pending_emotion = tag

    def _make_clause(self, raw_chunk: str) -> Clause | None:
        cleaned_raw = raw_chunk.strip()
        if not cleaned_raw:
            return None
        tts_text = normalize_for_tts(cleaned_raw)
        if not tts_text:
            return None
        emotion = self._pending_emotion
        self._pending_emotion = None
        clause = Clause(
            seq=self._emitted_count,
            raw_text=cleaned_raw,
            tts_text=tts_text,
            emotion=emotion,
        )
        self._emitted_count += 1
        return clause

    def _find_boundary_split(self, min_chars: int) -> int | None:
        """Find first clause-boundary index (exclusive) at >= min_chars within max_clause_chars."""
        limit = min(len(self._buffer), self.max_clause_chars)
        for idx in range(min_chars - 1, limit):
            if idx < 0:
                continue
            if self._buffer[idx] in _BOUNDARY_CHARS:
                return idx + 1
        return None

    def _find_hard_split(self) -> int:
        """Force split at nearest space at or before max_clause_chars."""
        if len(self._buffer) <= self.max_clause_chars:
            return len(self._buffer)
        window = self._buffer[: self.max_clause_chars]
        # Prefer last boundary char inside window if reasonably far in
        for idx in range(len(window) - 1, self._current_min_chars() - 1, -1):
            if window[idx] in _BOUNDARY_CHARS:
                return idx + 1
        space_idx = window.rfind(" ")
        if space_idx > 0:
            return space_idx
        return self.max_clause_chars

    def _drain_ready(self) -> list[Clause]:
        out: list[Clause] = []
        while self._buffer:
            min_chars = self._current_min_chars()
            split_at = self._find_boundary_split(min_chars)
            if split_at is None and len(self._buffer) >= self.max_clause_chars:
                split_at = self._find_hard_split()
            if split_at is None:
                break
            chunk = self._buffer[:split_at]
            self._buffer = self._buffer[split_at:].lstrip()
            self._buffer_started_at = self._clock() if self._buffer else None
            clause = self._make_clause(chunk)
            if clause is not None:
                out.append(clause)
        return out

    def feed_text(self, text: str) -> list[Clause]:
        if not text:
            return []
        was_empty = not self._buffer
        self._buffer += text
        if was_empty and self._buffer.strip():
            self._buffer_started_at = self._clock()
        return self._drain_ready()

    def poll_timeout(self) -> list[Clause]:
        """Emit buffered text if wait timeout has elapsed."""
        if not self._buffer.strip() or self._buffer_started_at is None:
            return []
        elapsed_ms = (self._clock() - self._buffer_started_at) * 1000.0
        if elapsed_ms < self._current_timeout_ms():
            return []
        split_at = self._find_hard_split()
        chunk = self._buffer[:split_at]
        self._buffer = self._buffer[split_at:].lstrip()
        self._buffer_started_at = self._clock() if self._buffer else None
        clause = self._make_clause(chunk)
        return [clause] if clause is not None else []

    def flush(self) -> list[Clause]:
        """Emit all remaining buffered text on llm_done regardless of length."""
        out: list[Clause] = []
        while self._buffer.strip():
            split_at = self._find_hard_split()
            chunk = self._buffer[:split_at]
            self._buffer = self._buffer[split_at:].lstrip()
            clause = self._make_clause(chunk)
            if clause is not None:
                out.append(clause)
        self._buffer = ""
        self._buffer_started_at = None
        return out
