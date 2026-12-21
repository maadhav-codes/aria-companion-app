"""Pre-generate short Kokoro af_heart voice backchannel WAV clips."""

from __future__ import annotations

import json
import sys
import wave
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

import espeakng_loader
import numpy as np
from kokoro_onnx import Kokoro
from kokoro_onnx.config import EspeakConfig

from backend.config import load_config
from backend.workers.tts_worker import float32_to_pcm16_bytes, normalize_kokoro_lang

CLIPS: dict[str, tuple[str, float]] = {
    "mm": ("mmhm", 0.95),
    "hmm": ("hmm...", 0.92),
    "soft_laugh": ("heh", 1.04),
    "sigh": ("oh?", 0.92),
}


def main() -> None:
    cfg = load_config(Path("config.toml"))
    out_dir = Path("frontend/public/audio/backchannel")
    out_dir.mkdir(parents=True, exist_ok=True)

    espeak_path = espeakng_loader.get_data_path()
    kokoro = Kokoro(
        cfg.tts.model_path,
        cfg.tts.voices_path,
        espeak_config=EspeakConfig(data_path=str(espeak_path)),
    )
    lang = normalize_kokoro_lang(cfg.tts.language)

    for name, (phrase, speed) in CLIPS.items():
        samples, sample_rate = kokoro.create(
            phrase,
            voice=cfg.tts.voice,
            speed=speed,
            lang=lang,
        )
        arr = np.asarray(samples, dtype=np.float32).reshape(-1)
        # Trim leading/trailing near-silence gently
        peak = float(np.max(np.abs(arr))) if arr.size else 0.0
        if peak > 0.01:
            idx = np.where(np.abs(arr) > peak * 0.03)[0]
            if idx.size:
                pad = int(sample_rate * 0.03)
                start = max(0, int(idx[0]) - pad)
                end = min(arr.size, int(idx[-1]) + pad)
                arr = arr[start:end]
        pcm = float32_to_pcm16_bytes(arr)
        out_path = out_dir / f"{name}.wav"
        with wave.open(str(out_path), "wb") as wf:
            wf.setnchannels(1)
            wf.setsampwidth(2)
            wf.setframerate(int(sample_rate))
            wf.writeframes(pcm)
        dur = arr.size / float(sample_rate) if sample_rate else 0.0
        print(f"Generated {out_path} ({phrase!r}, speed={speed}, {dur:.2f}s, {len(pcm)} bytes)")

    manifest_path = out_dir / "manifest.json"
    manifest_path.write_text(
        json.dumps({"voice": cfg.tts.voice, "clips": list(CLIPS.keys())}, indent=2) + "\n",
        encoding="utf-8",
    )
    print(f"Wrote {manifest_path} (voice={cfg.tts.voice})")


if __name__ == "__main__":
    main()
