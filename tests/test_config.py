"""Unit tests for backend.config."""

from pathlib import Path

import pytest

from backend.config import load_config


def test_load_example_config() -> None:
    cfg = load_config(Path("config.example.toml"))
    assert cfg.server.host == "127.0.0.1"
    assert cfg.server.port == 3000
    assert cfg.ollama.model == "qwen2.5:3b"
    assert cfg.ollama.num_ctx == 4096
    assert cfg.persona.companion_name == "Aria"
    assert cfg.prompt_budget.max_system_tokens == 450
    assert cfg.prompt_budget.max_facts_tokens == 350
    assert cfg.prompt_budget.max_history_tokens == 2200
    assert cfg.prompt_budget.template_overhead_reserve == 200
    assert cfg.tts.sample_rate == 24000
    assert cfg.vad.idle_threshold == 0.55
    assert cfg.vad.speaking_threshold == 0.85
    assert cfg.avatar.model_url.endswith("hiyori_free_t08.model3.json")


def test_missing_config_raises(tmp_path: Path) -> None:
    with pytest.raises(FileNotFoundError):
        load_config(tmp_path / "does_not_exist.toml")
