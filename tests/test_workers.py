"""Unit tests for off-loop STT and TTS workers (Docs 01/02/04)."""

from __future__ import annotations

import threading
from pathlib import Path

import numpy as np
import pytest

from backend.config import load_config
from backend.workers.stt_worker import SttEmptyError, SttFailedError, SttWorker
from backend.workers.tts_worker import (
    TtsInitError,
    TtsWorker,
    check_phonemizer_data,
    float32_to_pcm16_bytes,
    normalize_kokoro_lang,
    resolve_tts_speed,
)


def _cfg():
    return load_config(Path("config.example.toml"))


async def test_stt_worker_off_loop_and_stale_guard() -> None:
    main_thread_id = threading.get_ident()
    worker_thread_ids: list[int] = []

    def fake_transcribe(_audio: np.ndarray, _cfg) -> dict:
        worker_thread_ids.append(threading.get_ident())
        return {"text": "Hello Aria", "segments": [{"no_speech_prob": 0.05}]}

    worker = SttWorker(_cfg().stt, transcribe_fn=fake_transcribe)
    try:
        pcm = (np.ones(1600, dtype="<i2") * 1000).tobytes()
        text = await worker.transcribe(pcm, turn_id=1, is_active=lambda tid: tid == 1)
        assert text == "Hello Aria"
        assert worker_thread_ids
        assert worker_thread_ids[0] != main_thread_id

        # Stale turn discarded before running
        before = len(worker_thread_ids)
        stale = await worker.transcribe(pcm, turn_id=1, is_active=lambda tid: tid == 2)
        assert stale is None
        assert len(worker_thread_ids) == before

        # Stale turn discarded after running
        calls = 0

        def flip_active(tid: int) -> bool:
            nonlocal calls
            calls += 1
            return calls == 1 and tid == 3

        stale_after = await worker.transcribe(pcm, turn_id=3, is_active=flip_active)
        assert stale_after is None
    finally:
        worker.shutdown()


async def test_stt_hallucination_and_error_guards() -> None:
    pcm = (np.ones(800, dtype="<i2") * 500).tobytes()

    w_hall = SttWorker(_cfg().stt, transcribe_fn=lambda _a, _c: {"text": "[Music]"})
    try:
        with pytest.raises(SttEmptyError):
            await w_hall.transcribe(pcm, turn_id=1)
    finally:
        w_hall.shutdown()

    w_nospeech = SttWorker(
        _cfg().stt,
        transcribe_fn=lambda _a, _c: {
            "text": "something quiet",
            "segments": [{"no_speech_prob": 0.95}],
        },
    )
    try:
        with pytest.raises(SttEmptyError):
            await w_nospeech.transcribe(pcm, turn_id=1)
    finally:
        w_nospeech.shutdown()

    def boom(_a, _c):
        raise RuntimeError("metal fault")

    w_err = SttWorker(_cfg().stt, transcribe_fn=boom)
    try:
        with pytest.raises(SttFailedError):
            await w_err.transcribe(pcm, turn_id=1)
    finally:
        w_err.shutdown()


async def test_tts_worker_off_loop_pcm_conversion_and_stale_guard() -> None:
    main_thread_id = threading.get_ident()
    seen_threads: list[int] = []

    def fake_synth(_text: str, _cfg) -> tuple[np.ndarray, int]:
        seen_threads.append(threading.get_ident())
        return np.array([0.0, 0.5, -0.5, 1.0, -1.0], dtype=np.float32), 24000

    worker = TtsWorker(_cfg().tts, synth_fn=fake_synth)
    try:
        result = await worker.synthesize("Hello!", turn_id=2, is_active=lambda tid: tid == 2)
        assert result is not None
        pcm_bytes, sr = result
        assert sr == 24000
        assert len(pcm_bytes) == 5 * 2
        assert seen_threads
        assert seen_threads[0] != main_thread_id

        # Stale turn discarded
        assert await worker.synthesize("Old", turn_id=2, is_active=lambda tid: tid == 3) is None
    finally:
        worker.shutdown()


def test_tts_missing_phonemizer_raises_init_error(tmp_path: Path) -> None:
    empty_dir = tmp_path / "empty_espeak"
    empty_dir.mkdir()
    with pytest.raises(TtsInitError, match="phonemizer data missing"):
        check_phonemizer_data(lambda: str(empty_dir))

    with pytest.raises(TtsInitError, match="phonemizer data missing"):
        check_phonemizer_data(lambda: str(tmp_path / "missing"))

    assert normalize_kokoro_lang("en") == "en-us"
    assert normalize_kokoro_lang("en-gb") == "en-gb"


async def test_tts_emotion_and_sleepy_prosody() -> None:
    assert resolve_tts_speed(1.0, emotion="happy") == 1.05
    assert resolve_tts_speed(1.0, emotion="surprised") == 1.06
    assert resolve_tts_speed(1.0, emotion="shy") == 0.96
    assert resolve_tts_speed(1.0, emotion="thoughtful") == 0.95
    assert resolve_tts_speed(1.0, emotion="sad") == 0.92
    assert resolve_tts_speed(1.0, emotion="sad", sleepy=True) == 0.87
    assert resolve_tts_speed(1.0, emotion="neutral") == 1.0
    # Clamping bounds
    assert resolve_tts_speed(0.5, emotion="sad", sleepy=True) == 0.82
    assert resolve_tts_speed(1.5, emotion="surprised") == 1.15

    seen_speeds: list[float] = []

    def fake_synth(_text: str, cfg) -> tuple[np.ndarray, int]:
        seen_speeds.append(cfg.speed)
        return np.zeros(120, dtype=np.float32), 24000

    worker = TtsWorker(_cfg().tts, synth_fn=fake_synth)
    try:
        await worker.synthesize("Yay!", turn_id=1, speed=1.05)
        await worker.synthesize("Aww...", turn_id=2, speed=0.87)
        assert seen_speeds == [1.05, 0.87]
        assert worker.config.speed == 1.0  # Original config untouched
    finally:
        worker.shutdown()
    assert len(float32_to_pcm16_bytes(np.array([0.0, 1.0], dtype=np.float32))) == 4


async def test_tts_warmup_missing_phonemizer_reports_init_error(tmp_path: Path) -> None:
    def missing_phonemizer() -> Path:
        raise TtsInitError("phonemizer data missing")

    worker = TtsWorker(
        _cfg().tts,
        synth_fn=lambda _t, _c: (np.zeros(10, dtype=np.float32), 24000),
        phonemizer_check_fn=missing_phonemizer,
    )
    try:
        with pytest.raises(TtsInitError, match="phonemizer data missing"):
            await worker.warmup()
    finally:
        worker.shutdown()
