"""Automatic episodic fact & session summary extraction (zero-latency background)."""

from __future__ import annotations

import logging
import re
from typing import Any

from backend.ollama_client import OllamaClient, OllamaError
from backend.topic_extractor import extract_topics_from_messages

logger = logging.getLogger(__name__)

# High-confidence deterministic patterns for fallback or zero-LLM extraction.
_FACT_PATTERNS: tuple[tuple[re.Pattern[str], str], ...] = (
    (
        re.compile(r"\b(?:i|i'm|i am)\s+(?:have|got)\s+(?:a|an|my)\s+([^.!?\n]{4,70})", re.I),
        "Has a {}",
    ),
    (re.compile(r"\bi\s+live\s+in\s+([^.,!?\n]{2,50})", re.I), "Lives in {}"),
    (re.compile(r"\bi\s+work\s+(?:as|at)\s+([^.,!?\n]{2,60})", re.I), "Works as/at {}"),
    (re.compile(r"\bmy\s+name\s+is\s+([A-Za-z][A-Za-z\s'-]{1,35})", re.I), "Name is {}"),
    (re.compile(r"\bi(?:'m| am)\s+moving\s+to\s+([^.,!?\n]{2,50})", re.I), "Moving to {}"),
    (
        re.compile(
            r"\bmy\s+(dog|cat|pet)(?:'s)?\s+name\s+is\s+([A-Za-z][A-Za-z'-]{1,25})", re.I
        ),
        "Has a {0} named {1}",
    ),
    (
        re.compile(
            r"\bi\s+(?:really\s+)?(?:love|prefer|enjoy|hate|dislike)\s+([^.,!?\n]{3,60})", re.I
        ),
        "{}",
    ),
)

_TRAILING_NOISE_RE = re.compile(r"\s+(?:too|really|honestly|though|actually|now|right now)$", re.I)
_CONJUNCTION_SPLIT_RE = re.compile(r"\s+(?:and|but|so|because)\s+", re.I)

_EXTRACTION_SYSTEM = (
    "Extract concise, durable personal facts or upcoming events about the user "
    "from the conversation below. Only include explicit facts the user stated—never guess.\n"
    "Also write a 1-sentence summary of what the session covered.\n"
    'Respond ONLY with valid JSON: {"facts": ["..."], "summary": "..."}.\n'
    "If there are no new facts, return an empty list for facts. Max 3 short facts."
)


def extract_facts_deterministic(user_text: str, max_facts: int = 3) -> list[str]:
    """Extract concise candidate facts using conservative regex patterns."""
    text = user_text.strip()
    if not text or len(text) < 6:
        return []
    found: list[str] = []
    for pattern, template in _FACT_PATTERNS:
        for match in pattern.finditer(text):
            groups = [
                _CONJUNCTION_SPLIT_RE.split(g.strip(), maxsplit=1)[0].strip()
                for g in match.groups()
                if g and g.strip()
            ]
            if not groups:
                continue
            if template == "{}":
                # Keep verb context from the matched clause for love/prefer/hate
                snippet = match.group(0).strip()
                snippet = re.sub(r"^i\s+(?:really\s+)?", "", snippet, flags=re.I)
                fact = snippet[0].upper() + snippet[1:] if snippet else ""
            else:
                fact = template.format(*groups)
            fact = _TRAILING_NOISE_RE.sub("", fact).strip(" .,;:")
            if 5 <= len(fact) <= 140 and fact.lower() not in {f.lower() for f in found}:
                found.append(fact)
            if len(found) >= max_facts:
                return found
    return found


def summarize_session_deterministic(user_messages: list[str]) -> str | None:
    """Fallback 1-sentence session summary from extracted topic keywords."""
    if not user_messages:
        return None
    topics = extract_topics_from_messages(user_messages, max_topics=4)
    if not topics:
        snippet = " ".join(user_messages[-1].split())[:100]
        return f"Chatted briefly about: {snippet}" if snippet else None
    return f"Discussed {', '.join(topics)}."


async def extract_facts_and_summary_llm(
    ollama_client: OllamaClient,
    *,
    user_text: str,
    assistant_text: str,
    recent_session_messages: list[dict[str, Any]],
    existing_facts: list[dict[str, Any]],
) -> tuple[list[str], str | None]:
    """Extract facts and a short session summary via Ollama JSON mode.

    Falls back cleanly to deterministic extraction on any error or invalid JSON.
    """
    convo_lines: list[str] = []
    for msg in recent_session_messages[-8:]:
        role = "User" if msg.get("role") == "user" else "Aria"
        convo_lines.append(f"{role}: {str(msg.get('content', '')).strip()}")
    if not convo_lines:
        convo_lines.append(f"User: {user_text.strip()}")
        if assistant_text.strip():
            convo_lines.append(f"Aria: {assistant_text.strip()}")

    existing_list = "\n".join(f"- {f['fact']}" for f in existing_facts[:20]) or "(none)"
    user_prompt = (
        f"Existing known facts (do not repeat these):\n{existing_list}\n\n"
        "Conversation:\n" + "\n".join(convo_lines)
    )

    try:
        data = await ollama_client.chat_json(
            [
                {"role": "system", "content": _EXTRACTION_SYSTEM},
                {"role": "user", "content": user_prompt},
            ],
            num_predict=160,
            timeout_s=12.0,
        )
    except (OllamaError, ValueError, TypeError) as exc:
        logger.debug("Background memory LLM extraction skipped (%s); using fallback", exc)
        det_facts = extract_facts_deterministic(user_text)
        user_msgs = [str(m["content"]) for m in recent_session_messages if m.get("role") == "user"]
        if not user_msgs:
            user_msgs = [user_text]
        return det_facts, summarize_session_deterministic(user_msgs)

    raw_facts = data.get("facts")
    facts: list[str] = []
    if isinstance(raw_facts, list):
        for item in raw_facts[:3]:
            if isinstance(item, str):
                cleaned = " ".join(item.split()).strip(" -•.")
                if 5 <= len(cleaned) <= 140:
                    facts.append(cleaned)

    raw_summary = data.get("summary")
    summary: str | None = None
    if isinstance(raw_summary, str):
        cleaned_summary = " ".join(raw_summary.split()).strip()
        if 8 <= len(cleaned_summary) <= 280:
            summary = cleaned_summary

    return facts, summary
