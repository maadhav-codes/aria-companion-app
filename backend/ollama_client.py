"""Async Ollama streaming client with enforced options and immediate abort (Docs 02/07)."""

from __future__ import annotations

import asyncio
import json
import logging
from collections.abc import AsyncIterator
from typing import Any, Literal

import httpx

from backend.config import OllamaConfig

logger = logging.getLogger(__name__)

InteractionMode = Literal["text2text", "text2speech", "speech2speech"]


class OllamaError(RuntimeError):
    """Typed Ollama client error mapping cleanly to Doc 06 ErrorCode."""

    def __init__(self, code: Literal["ollama_unavailable", "ollama_timeout"], message: str) -> None:
        super().__init__(message)
        self.code = code
        self.message = message


class OllamaUnavailableError(OllamaError):
    def __init__(self, message: str) -> None:
        super().__init__("ollama_unavailable", message)


class OllamaTimeoutError(OllamaError):
    def __init__(self, message: str) -> None:
        super().__init__("ollama_timeout", message)


class OllamaStream:
    """Abortable handle around an active Ollama streaming HTTP response."""

    def __init__(self, response: httpx.Response) -> None:
        self._response = response
        self._closed = False
        self.prompt_eval_count: int | None = None
        self.eval_count: int | None = None

    @property
    def closed(self) -> bool:
        return self._closed

    async def aclose(self) -> None:
        if not self._closed:
            self._closed = True
            await self._response.aclose()

    async def iter_deltas(self, cancel_event: asyncio.Event | None = None) -> AsyncIterator[str]:
        """Yield streamed assistant content tokens from Ollama NDJSON lines."""
        try:
            async for line in self._response.aiter_lines():
                if self._closed or (cancel_event is not None and cancel_event.is_set()):
                    break
                if not line.strip():
                    continue
                try:
                    data = json.loads(line)
                except json.JSONDecodeError:
                    logger.warning("Skipping invalid JSON line from Ollama: %s", line[:120])
                    continue

                if "error" in data and data["error"]:
                    raise OllamaUnavailableError(f"Ollama error: {data['error']}")

                message = data.get("message") or {}
                content = message.get("content")
                if isinstance(content, str) and content:
                    yield content

                if data.get("done"):
                    if isinstance(data.get("prompt_eval_count"), int):
                        self.prompt_eval_count = data["prompt_eval_count"]
                    if isinstance(data.get("eval_count"), int):
                        self.eval_count = data["eval_count"]
                    break
        except httpx.ReadTimeout as exc:
            if not self._closed and (cancel_event is None or not cancel_event.is_set()):
                raise OllamaTimeoutError(f"Ollama stream read timed out: {exc}") from exc
        except (httpx.ConnectError, httpx.RemoteProtocolError, httpx.NetworkError) as exc:
            if not self._closed and (cancel_event is None or not cancel_event.is_set()):
                raise OllamaUnavailableError(f"Ollama connection failed: {exc}") from exc
        finally:
            await self.aclose()


class OllamaClient:
    """Async httpx proxy to local Ollama /api/chat with server-enforced options."""

    def __init__(
        self,
        config: OllamaConfig,
        transport: httpx.AsyncBaseTransport | None = None,
    ) -> None:
        self.config = config
        self._timeout = httpx.Timeout(
            connect=config.connect_timeout_s,
            read=config.read_timeout_s,
            write=config.connect_timeout_s,
            pool=config.connect_timeout_s,
        )
        self._client = httpx.AsyncClient(
            base_url=config.base_url.rstrip("/"),
            timeout=self._timeout,
            transport=transport,
        )

    def build_payload(
        self,
        messages: list[dict[str, str]],
        mode: InteractionMode,
        *,
        num_predict_override: int | None = None,
    ) -> dict[str, Any]:
        """Build /api/chat payload enforcing server-side options from config.toml."""
        num_predict = (
            num_predict_override
            if num_predict_override is not None
            else (
                self.config.num_predict_text
                if mode == "text2text"
                else self.config.num_predict_voice
            )
        )
        options: dict[str, Any] = {
            "num_ctx": self.config.num_ctx,
            "num_predict": num_predict,
            "temperature": self.config.temperature,
            "top_p": self.config.top_p,
            "repeat_penalty": self.config.repeat_penalty,
        }
        if self.config.stop:
            options["stop"] = list(self.config.stop)

        payload: dict[str, Any] = {
            "model": self.config.model,
            "messages": messages,
            "stream": True,
            "keep_alive": self.config.keep_alive,
            "options": options,
        }
        if self.config.think is not None:
            payload["think"] = self.config.think
        return payload

    async def chat_json(
        self,
        messages: list[dict[str, str]],
        *,
        num_predict: int = 160,
        timeout_s: float = 15.0,
    ) -> dict[str, Any]:
        """Non-streaming JSON chat helper for low-priority background extraction."""
        payload: dict[str, Any] = {
            "model": self.config.model,
            "messages": messages,
            "stream": False,
            "format": "json",
            "keep_alive": self.config.keep_alive,
            "options": {
                "num_ctx": self.config.num_ctx,
                "num_predict": num_predict,
                "temperature": 0.0,
                "top_p": 0.9,
            },
        }
        if self.config.think is not None:
            payload["think"] = self.config.think
        try:
            resp = await self._client.post("/api/chat", json=payload, timeout=timeout_s)
        except httpx.TimeoutException as exc:
            raise OllamaTimeoutError(f"Ollama JSON request timed out: {exc}") from exc
        except (httpx.ConnectError, httpx.NetworkError) as exc:
            raise OllamaUnavailableError(f"Ollama JSON connection failed: {exc}") from exc
        if resp.status_code >= 400:
            raise OllamaUnavailableError(f"Ollama returned HTTP {resp.status_code}: {resp.text}")
        body = resp.json()
        content = (body.get("message") or {}).get("content", "")
        if not isinstance(content, str) or not content.strip():
            return {}
        parsed = json.loads(content)
        return parsed if isinstance(parsed, dict) else {}

    async def open_chat_stream(
        self,
        messages: list[dict[str, str]],
        mode: InteractionMode,
        *,
        num_predict_override: int | None = None,
    ) -> OllamaStream:
        """Open a streaming /api/chat request and return an abortable OllamaStream handle."""
        payload = self.build_payload(
            messages,
            mode,
            num_predict_override=num_predict_override,
        )
        request = self._client.build_request("POST", "/api/chat", json=payload)
        try:
            response = await self._client.send(request, stream=True)
        except httpx.ConnectTimeout as exc:
            raise OllamaUnavailableError(f"Ollama connect timeout: {exc}") from exc
        except httpx.ConnectError as exc:
            raise OllamaUnavailableError(f"Ollama unavailable: {exc}") from exc
        except httpx.ReadTimeout as exc:
            raise OllamaTimeoutError(f"Ollama timed out waiting for response: {exc}") from exc
        except httpx.HTTPError as exc:
            raise OllamaUnavailableError(f"Ollama request error: {exc}") from exc

        if response.status_code >= 400:
            body = await response.aread()
            await response.aclose()
            detail = body.decode("utf-8", errors="replace").strip()
            raise OllamaUnavailableError(
                f"Ollama returned HTTP {response.status_code}: {detail[:300]}"
            )
        return OllamaStream(response)

    async def warmup(self) -> int | None:
        """Send a 1-token dummy request to keep model resident in RAM."""
        stream = await self.open_chat_stream(
            [{"role": "user", "content": "hi"}],
            "text2speech",
            num_predict_override=1,
        )
        try:
            async for _ in stream.iter_deltas():
                pass
            return stream.prompt_eval_count
        finally:
            await stream.aclose()

    async def aclose(self) -> None:
        await self._client.aclose()
