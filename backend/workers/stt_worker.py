"""Off-loop mlx-whisper STT worker running in a dedicated ThreadPoolExecutor (Docs 01/04)."""

from __future__ import annotations

import asyncio
import logging
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor
from typing import Any, Literal

import numpy as np

from backend.config import SttConfig

logger = logging.getLogger(__name__)

UTTERANCE_SAMPLE_RATE = 16000


class SttError(RuntimeError):
    def __init__(self, code: Literal["stt_empty", "stt_failed"], message: str) -> None:
        super().__init__(message)
        self.code = code
        self.message = message


class SttEmptyError(SttError):
    def __init__(self, message: str = "Empty or filtered transcript") -> None:
        super().__init__("stt_empty", message)


class SttFailedError(SttError):
    def __init__(self, message: str) -> None:
        super().__init__("stt_failed", message)


def pcm16_bytes_to_float32(pcm_bytes: bytes) -> np.ndarray:
    """Convert s16le mono PCM bytes to normalized Float32 [-1.0, 1.0]. Run in worker only."""
    if not pcm_bytes:
        return np.zeros(0, dtype=np.float32)
    # Trim trailing odd byte if malformed so frombuffer never crashes.
    usable = len(pcm_bytes) - (len(pcm_bytes) % 2)
    if usable == 0:
        return np.zeros(0, dtype=np.float32)
    samples = np.frombuffer(pcm_bytes[:usable], dtype="<i2").astype(np.float32)
    samples /= 32768.0
    return samples


class SttWorker:
    """Serializes mlx-whisper transcription off the FastAPI asyncio event loop."""

    def __init__(
        self,
        config: SttConfig,
        *,
        transcribe_fn: Callable[[np.ndarray, SttConfig], dict[str, Any]] | None = None,
    ) -> None:
        self.config = config
        self._executor = ThreadPoolExecutor(max_workers=1, thread_name_prefix="stt-worker")
        self._transcribe_fn = transcribe_fn
        self._hallucinations = {
            p.strip().lower() for p in config.hallucination_patterns if p.strip()
        }
        self._mlx_whisper: Any = None
        self._closed = False

    def _default_transcribe(self, audio: np.ndarray, cfg: SttConfig) -> dict[str, Any]:
        if self._mlx_whisper is None:
            import mlx_whisper  # Lazy import so unit tests/CPU env don't require Metal on import

            self._mlx_whisper = mlx_whisper
        kwargs: dict[str, Any] = {
            "path_or_hf_repo": cfg.model_repo,
            "language": cfg.language,
            "temperature": cfg.temperature,
            "fp16": True,
        }
        if cfg.initial_prompt.strip():
            kwargs["initial_prompt"] = cfg.initial_prompt.strip()
        return self._mlx_whisper.transcribe(audio, **kwargs)

    def _is_hallucination_or_empty(self, result: dict[str, Any]) -> str:
        raw_text = str(result.get("text", "")).strip()
        if not raw_text:
            raise SttEmptyError("Transcript was empty")
        if raw_text.lower() in self._hallucinations:
            raise SttEmptyError(f"Filtered hallucination pattern: {raw_text!r}")

        segments = result.get("segments")
        if isinstance(segments, list) and segments:
            high_no_speech = all(
                float(seg.get("no_speech_prob", 0.0)) > 0.85
                for seg in segments
                if isinstance(seg, dict)
            )
            if high_no_speech:
                raise SttEmptyError("Filtered high no_speech_prob transcript")
            high_compression = any(
                float(seg.get("compression_ratio", 0.0)) > 2.4
                for seg in segments
                if isinstance(seg, dict)
            )
            if high_compression:
                raise SttEmptyError("Filtered high compression_ratio transcript")
        return raw_text

    def _run_job(
        self,
        pcm_bytes: bytes,
        turn_id: int,
        is_active: Callable[[int], bool] | None,
    ) -> str | None:
        if is_active is not None and not is_active(turn_id):
            return None
        audio = pcm16_bytes_to_float32(pcm_bytes)
        if audio.size == 0:
            raise SttEmptyError("Empty audio buffer")
        fn = self._transcribe_fn or self._default_transcribe
        try:
            result = fn(audio, self.config)
        except SttError:
            raise
        except Exception as exc:
            raise SttFailedError(f"STT failed: {exc}") from exc

        if is_active is not None and not is_active(turn_id):
            return None
        return self._is_hallucination_or_empty(result)

    async def transcribe(
        self,
        pcm_bytes: bytes,
        *,
        turn_id: int,
        is_active: Callable[[int], bool] | None = None,
    ) -> str | None:
        """Transcribe 16kHz s16le mono PCM off the event loop; returns None if turn went stale."""
        loop = asyncio.get_running_loop()
        text = await loop.run_in_executor(
            self._executor, self._run_job, pcm_bytes, turn_id, is_active
        )
        if is_active is not None and not is_active(turn_id):
            return None
        return text

    def _run_warmup(self) -> None:
        silence = np.zeros(UTTERANCE_SAMPLE_RATE, dtype=np.float32)
        fn = self._transcribe_fn or self._default_transcribe
        fn(silence, self.config)

    async def warmup(self) -> None:
        """Transcribe 1 second of silent 16kHz audio to warm model weights."""
        loop = asyncio.get_running_loop()
        await loop.run_in_executor(self._executor, self._run_warmup)

    def shutdown(self) -> None:
        if not self._closed:
            self._closed = True
            self._executor.shutdown(wait=False, cancel_futures=True)
