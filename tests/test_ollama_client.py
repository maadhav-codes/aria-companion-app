"""Unit tests for async Ollama streaming client (Docs 02/07)."""

from __future__ import annotations

import asyncio
import json
from collections.abc import AsyncIterator
from pathlib import Path

import httpx
import pytest

from backend.config import load_config
from backend.ollama_client import (
    OllamaClient,
    OllamaTimeoutError,
    OllamaUnavailableError,
)


class _NDJSONStream(httpx.AsyncByteStream):
    def __init__(self, lines: list[dict], *, delay_s: float = 0.0) -> None:
        self._lines = lines
        self._delay_s = delay_s
        self.closed = False

    async def __aiter__(self) -> AsyncIterator[bytes]:
        for item in self._lines:
            if self._delay_s:
                await asyncio.sleep(self._delay_s)
            yield (json.dumps(item) + "\n").encode("utf-8")

    async def aclose(self) -> None:
        self.closed = True


def _cfg():
    return load_config(Path("config.example.toml")).ollama


async def test_streaming_and_option_enforcement() -> None:
    captured_payload: dict = {}

    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal captured_payload
        captured_payload = json.loads(request.content.decode("utf-8"))
        assert request.url.path == "/api/chat"
        stream = _NDJSONStream(
            [
                {"message": {"role": "assistant", "content": "Hey "}, "done": False},
                {"message": {"role": "assistant", "content": "there!"}, "done": False},
                {"done": True, "prompt_eval_count": 42, "eval_count": 2},
            ]
        )
        return httpx.Response(200, stream=stream)

    cfg = _cfg()
    client = OllamaClient(cfg, transport=httpx.MockTransport(handler))
    try:
        stream = await client.open_chat_stream(
            [{"role": "user", "content": "hi"}],
            "speech2speech",
        )
        tokens = [tok async for tok in stream.iter_deltas()]
        assert tokens == ["Hey ", "there!"]
        assert stream.prompt_eval_count == 42
        assert stream.closed is True

        assert captured_payload["model"] == cfg.model
        assert captured_payload["stream"] is True
        assert captured_payload["keep_alive"] == "30m"
        opts = captured_payload["options"]
        assert opts["num_ctx"] == 4096
        assert opts["num_predict"] == 150
        assert opts["temperature"] == 0.7
        assert opts["top_p"] == 0.9
        assert opts["repeat_penalty"] == 1.1

        # Text mode enforces num_predict = 512 and omits think when None
        text_payload = client.build_payload([{"role": "user", "content": "hi"}], "text2text")
        assert text_payload["options"]["num_predict"] == 512
        assert "think" not in text_payload

        # think=False is forwarded for thinking models (e.g. Qwen3.5)
        think_client = OllamaClient(cfg.model_copy(update={"think": False}))
        try:
            think_payload = think_client.build_payload(
                [{"role": "user", "content": "hi"}], "speech2speech"
            )
            assert think_payload["think"] is False
        finally:
            await think_client.aclose()
    finally:
        await client.aclose()


async def test_stream_abort_closes_underlying_response() -> None:
    underlying = _NDJSONStream(
        [{"message": {"content": f"tok-{i} "}, "done": False} for i in range(50)],
        delay_s=0.01,
    )

    def handler(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, stream=underlying)

    client = OllamaClient(_cfg(), transport=httpx.MockTransport(handler))
    try:
        stream = await client.open_chat_stream([{"role": "user", "content": "go"}], "text2text")
        received: list[str] = []
        async for tok in stream.iter_deltas():
            received.append(tok)
            if len(received) == 2:
                await stream.aclose()
        assert len(received) == 2
        assert stream.closed is True
        assert underlying.closed is True
    finally:
        await client.aclose()


async def test_error_mapping_unavailable_and_timeout() -> None:
    def fail_connect(request: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError("refused", request=request)

    def fail_timeout(request: httpx.Request) -> httpx.Response:
        raise httpx.ReadTimeout("timed out", request=request)

    c1 = OllamaClient(_cfg(), transport=httpx.MockTransport(fail_connect))
    try:
        with pytest.raises(OllamaUnavailableError) as exc1:
            await c1.open_chat_stream([{"role": "user", "content": "hi"}], "text2text")
        assert exc1.value.code == "ollama_unavailable"
    finally:
        await c1.aclose()

    c2 = OllamaClient(_cfg(), transport=httpx.MockTransport(fail_timeout))
    try:
        with pytest.raises(OllamaTimeoutError) as exc2:
            await c2.open_chat_stream([{"role": "user", "content": "hi"}], "text2text")
        assert exc2.value.code == "ollama_timeout"
    finally:
        await c2.aclose()
