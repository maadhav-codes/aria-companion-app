"""Unit tests for automatic episodic fact & session summary extraction."""

from __future__ import annotations

import json
from pathlib import Path

import httpx
import pytest

from backend.config import load_config
from backend.memory_extractor import (
    extract_facts_and_summary_llm,
    extract_facts_deterministic,
    summarize_session_deterministic,
)
from backend.ollama_client import OllamaClient


def test_deterministic_fact_extraction() -> None:
    facts = extract_facts_deterministic(
        "I have a presentation on Friday. I live in Ranchi and my dog's name is Milo."
    )
    assert any("presentation on Friday" in f for f in facts)
    assert "Lives in Ranchi" in facts
    assert "Has a dog named Milo" in facts


def test_deterministic_session_summary() -> None:
    summary = summarize_session_deterministic(
        [
            "I'm baking sourdough bread with rosemary tonight",
            "What hydration ratio works best for sourdough?",
        ]
    )
    assert summary is not None
    assert "sourdough" in summary.lower()


@pytest.mark.asyncio
async def test_llm_extraction_json_and_fallback() -> None:
    cfg = load_config(Path("config.example.toml"))

    def ok_handler(_req: httpx.Request) -> httpx.Response:
        payload = {
            "message": {
                "content": json.dumps(
                    {
                        "facts": ["Has a presentation on Friday"],
                        "summary": "Planned preparation for Friday's presentation.",
                    }
                )
            }
        }
        return httpx.Response(200, json=payload)

    client = OllamaClient(cfg.ollama, transport=httpx.MockTransport(ok_handler))
    try:
        facts, summary = await extract_facts_and_summary_llm(
            client,
            user_text="I have a presentation on Friday.",
            assistant_text="Good luck!",
            recent_session_messages=[
                {"role": "user", "content": "I have a presentation on Friday."}
            ],
            existing_facts=[],
        )
        assert facts == ["Has a presentation on Friday"]
        assert summary == "Planned preparation for Friday's presentation."
    finally:
        await client.aclose()

    def fail_handler(_req: httpx.Request) -> httpx.Response:
        return httpx.Response(500, json={"error": "offline"})

    fail_client = OllamaClient(cfg.ollama, transport=httpx.MockTransport(fail_handler))
    try:
        facts2, summary2 = await extract_facts_and_summary_llm(
            fail_client,
            user_text="I live in Ranchi and have a presentation on Friday.",
            assistant_text="",
            recent_session_messages=[],
            existing_facts=[],
        )
        assert "Lives in Ranchi" in facts2
        assert summary2 is not None
    finally:
        await fail_client.aclose()
