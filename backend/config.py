"""Typed TOML configuration loader for Aria Companion App."""

from __future__ import annotations

import tomllib
from pathlib import Path

from pydantic import BaseModel, ConfigDict, Field

DEFAULT_CONFIG_PATH = Path("config.toml")
EXAMPLE_CONFIG_PATH = Path("config.example.toml")


class _StrictModel(BaseModel):
    model_config = ConfigDict(extra="forbid")


class ServerConfig(_StrictModel):
    host: str
    port: int = Field(ge=1, le=65535)
    allowed_origins: list[str]
    log_level: str
    heartbeat_interval_s: int = Field(ge=1)
    heartbeat_timeout_s: int = Field(ge=1)
    max_unacked_audio_chunks: int = Field(ge=1)
    max_utterance_seconds: int = Field(ge=1)
    max_utterance_bytes: int = Field(ge=1)


class PathsConfig(_StrictModel):
    data_dir: str
    db_path: str
    model_cache_dir: str
    frontend_dist_dir: str
    vad_assets_dir: str


class DatabaseConfig(_StrictModel):
    max_messages_retention: int = Field(ge=1)
    recent_messages_limit: int = Field(ge=1)


class PersonaConfig(_StrictModel):
    companion_name: str
    user_name: str
    personality_traits: str
    allowed_emotions: list[str]
    greeting_away_hours: float = Field(gt=0)


class OllamaConfig(_StrictModel):
    base_url: str
    model: str
    keep_alive: str
    num_ctx: int = Field(ge=256)
    num_predict_voice: int = Field(ge=1)
    num_predict_text: int = Field(ge=1)
    temperature: float = Field(ge=0.0, le=2.0)
    top_p: float = Field(gt=0.0, le=1.0)
    repeat_penalty: float = Field(ge=0.0)
    stop: list[str]
    think: bool | None = None
    connect_timeout_s: float = Field(gt=0)
    read_timeout_s: float = Field(gt=0)


class PromptBudgetConfig(_StrictModel):
    max_system_tokens: int = Field(ge=1)
    max_facts_tokens: int = Field(ge=1)
    max_history_tokens: int = Field(ge=1)
    template_overhead_reserve: int = Field(ge=0)
    max_fact_chars: int = Field(ge=1)
    max_facts_count: int = Field(ge=1)


class SttConfig(_StrictModel):
    model_repo: str
    language: str
    temperature: float = Field(ge=0.0, le=2.0)
    initial_prompt: str
    hallucination_patterns: list[str]


class TtsConfig(_StrictModel):
    engine: str
    model_path: str
    voices_path: str
    voice: str
    speed: float = Field(gt=0.0)
    language: str
    sample_rate: int = Field(ge=8000)
    queue_cap: int = Field(ge=1)


class ChunkerConfig(_StrictModel):
    first_clause_min_chars: int = Field(ge=1)
    first_clause_timeout_ms: int = Field(ge=1)
    later_clause_min_chars: int = Field(ge=1)
    later_clause_timeout_ms: int = Field(ge=1)
    max_clause_chars: int = Field(ge=1)
    max_tag_buffer_chars: int = Field(ge=1)


class VadConfig(_StrictModel):
    idle_threshold: float = Field(ge=0.0, le=1.0)
    speaking_threshold: float = Field(ge=0.0, le=1.0)
    negative_threshold: float = Field(ge=0.0, le=1.0)
    timestamp_speech_prob: float = Field(ge=0.0, le=1.0)
    redemption_ms: int = Field(ge=0)
    min_speech_ms: int = Field(ge=0)
    pre_speech_pad_ms: int = Field(ge=0)
    echo_cancellation: bool
    noise_suppression: bool
    auto_gain_control: bool


class AvatarConfig(_StrictModel):
    model_url: str
    max_dpr: float = Field(gt=0.0)
    delta_clamp_ms: int = Field(ge=1)
    thinking_feedback_ms: int = Field(ge=0)
    emotion_min_hold_ms: int = Field(ge=0)
    neutral_reset_ms: int = Field(ge=0)
    rms_noise_floor: float = Field(ge=0.0)
    rms_gain: float = Field(gt=0.0)
    rms_attack: float = Field(gt=0.0, le=1.0)
    rms_release: float = Field(gt=0.0, le=1.0)


class ProactiveConfig(_StrictModel):
    enabled: bool = True
    idle_timeout_minutes: float = Field(default=10.0, gt=0)


class AppConfig(_StrictModel):
    server: ServerConfig
    paths: PathsConfig
    database: DatabaseConfig
    persona: PersonaConfig
    ollama: OllamaConfig
    prompt_budget: PromptBudgetConfig
    stt: SttConfig
    tts: TtsConfig
    chunker: ChunkerConfig
    vad: VadConfig
    avatar: AvatarConfig
    proactive: ProactiveConfig = Field(default_factory=ProactiveConfig)


def load_config(path: str | Path | None = None) -> AppConfig:
    """Load and validate TOML configuration from disk."""
    cfg_path = Path(path) if path is not None else DEFAULT_CONFIG_PATH
    if not cfg_path.exists():
        raise FileNotFoundError(
            f"Config file not found: {cfg_path}. Copy {EXAMPLE_CONFIG_PATH} to {cfg_path}."
        )
    with cfg_path.open("rb") as f:
        raw = tomllib.load(f)
    return AppConfig.model_validate(raw)
