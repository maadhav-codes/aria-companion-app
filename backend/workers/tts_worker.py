"""Off-loop Kokoro ONNX TTS worker running in a dedicated ThreadPoolExecutor (Docs 01/02/04)."""

from __future__ import annotations

import asyncio
import logging
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Any

import numpy as np

from backend.config import TtsConfig

logger = logging.getLogger(__name__)

EMOTION_SPEED_OFFSETS: dict[str, float] = {
    "happy": 0.05,
    "surprised": 0.06,
    "thoughtful": -0.05,
    "shy": -0.04,
    "sad": -0.08,
    "neutral": 0.0,
}
SLEEPY_SPEED_OFFSET = -0.05
MIN_TTS_SPEED = 0.82
MAX_TTS_SPEED = 1.15


def resolve_tts_speed(
    base_speed: float,
    *,
    emotion: str | None = None,
    sleepy: bool = False,
) -> float:
    """Compute subtle Kokoro speed variation from active emotion and sleepy hours."""
    delta = 0.0
    if emotion:
        delta += EMOTION_SPEED_OFFSETS.get(emotion.strip().lower(), 0.0)
    if sleepy:
        delta += SLEEPY_SPEED_OFFSET
    return round(max(MIN_TTS_SPEED, min(MAX_TTS_SPEED, base_speed + delta)), 3)


class TtsError(RuntimeError):
    code = "tts_failed"

    def __init__(self, message: str) -> None:
        super().__init__(message)
        self.message = message


class TtsInitError(TtsError):
    """Raised during startup/warm-up when phonemizer or model assets are missing."""


def float32_to_pcm16_bytes(samples: np.ndarray) -> bytes:
    """Convert Float32 [-1.0, 1.0] mono audio to s16le Int16 PCM bytes. Run in worker only."""
    arr = np.asarray(samples, dtype=np.float32).reshape(-1)
    if arr.size == 0:
        return b""
    clipped = np.clip(arr, -1.0, 1.0)
    int16 = (clipped * 32767.0).astype("<i2")
    return int16.tobytes()


def normalize_kokoro_lang(lang: str) -> str:
    """Map config short code ('en') to Kokoro ONNX expected locale ('en-us')."""
    lowered = lang.strip().lower()
    if lowered == "en":
        return "en-us"
    return lowered


def check_phonemizer_data(data_path_fn: Callable[[], str] | None = None) -> Path:
    """Verify espeak-ng phonemizer data exists so startup reports tts='error' gracefully."""
    try:
        if data_path_fn is None:
            import espeakng_loader

            raw_path = espeakng_loader.get_data_path()
        else:
            raw_path = data_path_fn()
    except Exception as exc:
        raise TtsInitError(f"phonemizer data missing: {exc}") from exc

    path = Path(raw_path)
    if not path.exists() or not path.is_dir() or not any(path.iterdir()):
        raise TtsInitError(f"phonemizer data missing at {path}")
    return path


class TtsWorker:
    """Serializes Kokoro ONNX synthesis and PCM conversion off the asyncio event loop."""

    def __init__(
        self,
        config: TtsConfig,
        *,
        synth_fn: Callable[[str, TtsConfig], tuple[np.ndarray, int]] | None = None,
        phonemizer_check_fn: Callable[[], Path] | None = None,
    ) -> None:
        self.config = config
        self._executor = ThreadPoolExecutor(max_workers=1, thread_name_prefix="tts-worker")
        self._synth_fn = synth_fn
        self._phonemizer_check_fn = phonemizer_check_fn or check_phonemizer_data
        self._kokoro: Any = None
        self._espeak_data_path: Path | None = None
        self._closed = False

    def _ensure_initialized(self) -> None:
        if self._synth_fn is not None:
            return
        if self._kokoro is not None:
            return
        espeak_path = self._phonemizer_check_fn()
        self._espeak_data_path = espeak_path

        model_path = Path(self.config.model_path)
        voices_path = Path(self.config.voices_path)
        if not model_path.exists() or not voices_path.exists():
            missing = [str(p) for p in (model_path, voices_path) if not p.exists()]
            raise TtsInitError(f"Kokoro model files missing: {', '.join(missing)}")

        try:
            from kokoro_onnx import Kokoro
            from kokoro_onnx.config import EspeakConfig

            self._kokoro = Kokoro(
                str(model_path),
                str(voices_path),
                espeak_config=EspeakConfig(data_path=str(espeak_path)),
            )
        except Exception as exc:
            raise TtsInitError(f"Failed to initialize Kokoro ONNX: {exc}") from exc

    def _default_synth(self, text: str, cfg: TtsConfig) -> tuple[np.ndarray, int]:
        self._ensure_initialized()
        samples, sample_rate = self._kokoro.create(
            text,
            voice=cfg.voice,
            speed=cfg.speed,
            lang=normalize_kokoro_lang(cfg.language),
        )
        return samples, int(sample_rate)

    def _run_job(
        self,
        text: str,
        turn_id: int,
        is_active: Callable[[int], bool] | None,
        speed: float | None = None,
        voice: str | None = None,
    ) -> tuple[bytes, int] | None:
        if is_active is not None and not is_active(turn_id):
            return None
        fn = self._synth_fn or self._default_synth
        updates: dict[str, Any] = {}
        if speed is not None and speed != self.config.speed:
            updates["speed"] = speed
        if voice is not None and voice != self.config.voice:
            updates["voice"] = voice
        effective_cfg = self.config.model_copy(update=updates) if updates else self.config
        try:
            samples, sample_rate = fn(text, effective_cfg)
            pcm_bytes = float32_to_pcm16_bytes(samples)
        except TtsError:
            raise
        except Exception as exc:
            raise TtsError(f"TTS synthesis failed: {exc}") from exc

        if is_active is not None and not is_active(turn_id):
            return None
        return pcm_bytes, sample_rate

    async def synthesize(
        self,
        text: str,
        *,
        turn_id: int,
        is_active: Callable[[int], bool] | None = None,
        speed: float | None = None,
        voice: str | None = None,
    ) -> tuple[bytes, int] | None:
        """Synthesize text into (s16le PCM bytes, sample_rate) off the event loop.

        Returns None if the turn became stale before or during synthesis.
        """
        loop = asyncio.get_running_loop()
        result = await loop.run_in_executor(
            self._executor, self._run_job, text, turn_id, is_active, speed, voice
        )
        if is_active is not None and not is_active(turn_id):
            return None
        return result

    def _run_warmup(self) -> None:
        # Always verify phonemizer data even when synth_fn is overridden? Only check default path
        # unless a custom phonemizer_check_fn was explicitly provided.
        if self._synth_fn is None:
            self._ensure_initialized()
            self._default_synth("Hi there.", self.config)
        else:
            self._phonemizer_check_fn()
            samples, _ = self._synth_fn("Hi there.", self.config)
            float32_to_pcm16_bytes(samples)

    async def warmup(self) -> None:
        """Verify phonemizer data and synthesize a short 2-word dummy phrase."""
        loop = asyncio.get_running_loop()
        await loop.run_in_executor(self._executor, self._run_warmup)

    def shutdown(self) -> None:
        if not self._closed:
            self._closed = True
            self._executor.shutdown(wait=False, cancel_futures=True)
