"""REST API endpoints and unified error handling (Doc 06)."""

from __future__ import annotations

import io
import wave
from pathlib import Path
from typing import Any

from fastapi import APIRouter, FastAPI, Request, Response, status
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field
from starlette.exceptions import HTTPException as StarletteHTTPException

from backend.config import AppConfig
from backend.db import Database, now_ms
from backend.prompt_builder import (
    PromptBudgetError,
    PromptBuilder,
    current_day_key,
    estimate_tokens,
)
from backend.schemas import ComponentStatus
from backend.workers.tts_worker import TtsError

router = APIRouter(prefix="/api")

KOKORO_VOICES: tuple[dict[str, str], ...] = (
    {"id": "af_heart", "label": "Heart (US · warm)", "accent": "en-us"},
    {"id": "af_bella", "label": "Bella (US · bright)", "accent": "en-us"},
    {"id": "af_sarah", "label": "Sarah (US · calm)", "accent": "en-us"},
    {"id": "af_sky", "label": "Sky (US · airy)", "accent": "en-us"},
    {"id": "af_nicole", "label": "Nicole (US · soft)", "accent": "en-us"},
    {"id": "af_nova", "label": "Nova (US · clear)", "accent": "en-us"},
    {"id": "bf_emma", "label": "Emma (UK · gentle)", "accent": "en-gb"},
    {"id": "bf_isabella", "label": "Isabella (UK · crisp)", "accent": "en-gb"},
)
KOKORO_VOICE_IDS = {v["id"] for v in KOKORO_VOICES}
VALID_SCENE_OVERRIDES = ("auto", "morning", "afternoon", "evening", "night")


def discover_avatar_models(cfg: AppConfig) -> list[dict[str, str]]:
    """Discover installed Live2D .model3.json files under public/live2d (or dist/live2d)."""
    candidates = [
        Path(cfg.paths.vad_assets_dir).parent / "live2d",
        Path(cfg.paths.frontend_dist_dir) / "live2d",
    ]
    models: list[dict[str, str]] = []
    seen_urls: set[str] = set()
    for live2d_dir in candidates:
        if not live2d_dir.is_dir():
            continue
        for entry in sorted(live2d_dir.iterdir()):
            if not entry.is_dir():
                continue
            model_files = sorted(entry.glob("*.model3.json"))
            if not model_files:
                continue
            model_file = model_files[0]
            url = f"/live2d/{entry.name}/{model_file.name}"
            if url in seen_urls:
                continue
            seen_urls.add(url)
            models.append({"id": entry.name, "label": entry.name, "url": url})
    if cfg.avatar.model_url not in seen_urls:
        models.insert(
            0,
            {
                "id": Path(cfg.avatar.model_url).parent.name or "default",
                "label": f"{Path(cfg.avatar.model_url).parent.name or 'Default'} (configured)",
                "url": cfg.avatar.model_url,
            },
        )
    return models


def apply_settings_to_config(cfg: AppConfig, overrides: dict[str, Any]) -> None:
    """Apply persisted settings overrides in-place so workers & builders see them live."""
    companion_name = overrides.get("companion_name")
    if isinstance(companion_name, str) and companion_name.strip():
        cfg.persona.companion_name = companion_name.strip()
    user_name = overrides.get("user_name")
    if isinstance(user_name, str) and user_name.strip():
        cfg.persona.user_name = user_name.strip()
    tts_voice = overrides.get("tts_voice")
    if isinstance(tts_voice, str) and tts_voice.strip():
        cfg.tts.voice = tts_voice.strip()
    avatar_model_url = overrides.get("avatar_model_url")
    if isinstance(avatar_model_url, str) and avatar_model_url.strip():
        cfg.avatar.model_url = avatar_model_url.strip()
    greeting_away_hours = overrides.get("greeting_away_hours")
    if isinstance(greeting_away_hours, (int, float)) and greeting_away_hours > 0:
        cfg.persona.greeting_away_hours = float(greeting_away_hours)
    num_predict_voice = overrides.get("num_predict_voice")
    if isinstance(num_predict_voice, int) and not isinstance(num_predict_voice, bool):
        cfg.ollama.num_predict_voice = max(1, num_predict_voice)
    num_predict_text = overrides.get("num_predict_text")
    if isinstance(num_predict_text, int) and not isinstance(num_predict_text, bool):
        cfg.ollama.num_predict_text = max(1, num_predict_text)
    proactive_enabled = overrides.get("proactive_enabled")
    if isinstance(proactive_enabled, bool):
        cfg.proactive.enabled = proactive_enabled
    proactive_idle_minutes = overrides.get("proactive_idle_minutes")
    if (
        isinstance(proactive_idle_minutes, (int, float))
        and not isinstance(proactive_idle_minutes, bool)
        and proactive_idle_minutes > 0
    ):
        cfg.proactive.idle_timeout_minutes = float(proactive_idle_minutes)


def _serialize_settings(cfg: AppConfig, overrides: dict[str, Any]) -> dict[str, Any]:
    raw_scene = overrides.get("scene_override")
    scene_override = raw_scene if raw_scene in VALID_SCENE_OVERRIDES else "auto"
    voices = list(KOKORO_VOICES)
    if cfg.tts.voice not in KOKORO_VOICE_IDS:
        voices.insert(
            0, {"id": cfg.tts.voice, "label": f"{cfg.tts.voice} (custom)", "accent": "custom"}
        )
    return {
        "companion_name": cfg.persona.companion_name,
        "user_name": cfg.persona.user_name,
        "greeting_away_hours": cfg.persona.greeting_away_hours,
        "num_predict_voice": cfg.ollama.num_predict_voice,
        "num_predict_text": cfg.ollama.num_predict_text,
        "proactive_enabled": cfg.proactive.enabled,
        "proactive_idle_minutes": cfg.proactive.idle_timeout_minutes,
        "tts_voice": cfg.tts.voice,
        "scene_override": scene_override,
        "avatar_model_url": cfg.avatar.model_url,
        "available_voices": voices,
        "available_models": discover_avatar_models(cfg),
    }


def estimate_fact_tokens(facts: list[dict[str, Any]]) -> int:
    """Compute total estimated tokens for all facts (may exceed budget for UI warning)."""
    if not facts:
        return 0
    block = "  Known facts:\n" + "\n".join(f"    - {f['fact']}" for f in facts)
    return estimate_tokens(block)


def error_response(status_code: int, code: str, message: str) -> JSONResponse:
    return JSONResponse(
        status_code=status_code,
        content={"error": {"code": code, "message": message}},
    )


def register_exception_handlers(app: FastAPI) -> None:
    """Ensure all REST errors (including validation) use one JSON shape."""

    @app.exception_handler(RequestValidationError)
    async def validation_exception_handler(
        _request: Request, exc: RequestValidationError
    ) -> JSONResponse:
        messages = []
        for err in exc.errors():
            loc = ".".join(str(part) for part in err.get("loc", []))
            msg = err.get("msg", "Invalid value")
            messages.append(f"{loc}: {msg}" if loc else msg)
        return error_response(
            status.HTTP_422_UNPROCESSABLE_CONTENT,
            "validation_error",
            "; ".join(messages) or "Invalid request payload",
        )

    @app.exception_handler(StarletteHTTPException)
    async def http_exception_handler(
        _request: Request, exc: StarletteHTTPException
    ) -> JSONResponse:
        if isinstance(exc.detail, dict) and "code" in exc.detail and "message" in exc.detail:
            code = str(exc.detail["code"])
            message = str(exc.detail["message"])
        else:
            code = "not_found" if exc.status_code == 404 else "http_error"
            message = str(exc.detail)
        return error_response(exc.status_code, code, message)


class FactCreateBody(BaseModel):
    model_config = ConfigDict(extra="forbid")
    fact: str = Field(min_length=1)


class FactUpdateBody(BaseModel):
    model_config = ConfigDict(extra="forbid")
    fact: str = Field(min_length=1)
    sort_order: int = 0


class SettingsUpdateBody(BaseModel):
    model_config = ConfigDict(extra="forbid")
    companion_name: str = Field(min_length=1, max_length=40)
    user_name: str = Field(min_length=1, max_length=40)
    tts_voice: str = Field(min_length=1, max_length=64)
    scene_override: str | None = None
    avatar_model_url: str | None = None
    greeting_away_hours: float | None = Field(default=None, ge=0.5, le=72)
    num_predict_voice: int | None = Field(default=None, ge=32, le=1024)
    num_predict_text: int | None = Field(default=None, ge=64, le=2048)
    proactive_enabled: bool | None = None
    proactive_idle_minutes: float | None = Field(default=None, ge=1, le=120)


class VoicePreviewBody(BaseModel):
    model_config = ConfigDict(extra="forbid")
    voice: str = Field(min_length=1, max_length=64)
    text: str | None = Field(default=None, max_length=160)


def _get_db(request: Request) -> Database:
    return request.app.state.db


def _get_config(request: Request) -> AppConfig:
    return request.app.state.config


def _get_health_state(request: Request) -> dict[str, Any]:
    state = getattr(request.app.state, "health", None)
    if state is None:
        return {
            "ollama": "loading",
            "stt": "loading",
            "tts": "loading",
            "detail": {"ollama": None, "stt": None, "tts": None},
        }
    return state


@router.get("/health")
async def get_health(request: Request) -> dict[str, Any]:
    health = _get_health_state(request)
    ollama: ComponentStatus = health["ollama"]
    stt: ComponentStatus = health["stt"]
    tts: ComponentStatus = health["tts"]
    return {
        "ollama": ollama,
        "stt": stt,
        "tts": tts,
        "detail": {
            "ollama": health["detail"].get("ollama"),
            "stt": health["detail"].get("stt"),
            "tts": health["detail"].get("tts"),
        },
    }


@router.get("/facts")
async def list_facts(request: Request) -> dict[str, Any]:
    db = _get_db(request)
    cfg = _get_config(request)
    facts = db.list_facts()
    return {
        "facts": facts,
        "token_usage": estimate_fact_tokens(facts),
        "token_budget": cfg.prompt_budget.max_facts_tokens,
    }


@router.post("/facts", status_code=status.HTTP_201_CREATED)
async def create_fact(body: FactCreateBody, request: Request) -> Any:
    db = _get_db(request)
    cfg = _get_config(request)
    text = body.fact.strip()
    if not text:
        return error_response(
            status.HTTP_422_UNPROCESSABLE_CONTENT,
            "validation_error",
            "Fact must not be empty.",
        )
    if len(text) > cfg.prompt_budget.max_fact_chars:
        return error_response(
            status.HTTP_422_UNPROCESSABLE_CONTENT,
            "validation_error",
            f"Fact exceeds maximum length of {cfg.prompt_budget.max_fact_chars} characters.",
        )
    if db.count_facts() >= cfg.prompt_budget.max_facts_count:
        return error_response(
            status.HTTP_409_CONFLICT,
            "limit_reached",
            f"Maximum of {cfg.prompt_budget.max_facts_count} facts reached.",
        )
    return db.add_fact(text)


@router.put("/facts/{fact_id}")
async def update_fact(fact_id: int, body: FactUpdateBody, request: Request) -> Any:
    db = _get_db(request)
    cfg = _get_config(request)
    text = body.fact.strip()
    if not text:
        return error_response(
            status.HTTP_422_UNPROCESSABLE_CONTENT,
            "validation_error",
            "Fact must not be empty.",
        )
    if len(text) > cfg.prompt_budget.max_fact_chars:
        return error_response(
            status.HTTP_422_UNPROCESSABLE_CONTENT,
            "validation_error",
            f"Fact exceeds maximum length of {cfg.prompt_budget.max_fact_chars} characters.",
        )
    updated = db.update_fact(fact_id, text, sort_order=body.sort_order)
    if updated is None:
        return error_response(
            status.HTTP_404_NOT_FOUND,
            "not_found",
            f"Fact {fact_id} not found.",
        )
    return updated


@router.delete("/facts/{fact_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_fact(fact_id: int, request: Request) -> Response:
    db = _get_db(request)
    if not db.delete_fact(fact_id):
        return error_response(
            status.HTTP_404_NOT_FOUND,
            "not_found",
            f"Fact {fact_id} not found.",
        )
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.delete("/facts", status_code=status.HTTP_204_NO_CONTENT)
async def clear_facts(request: Request) -> Response:
    _get_db(request).clear_facts()
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.delete("/messages", status_code=status.HTTP_204_NO_CONTENT)
async def clear_messages(request: Request) -> Response:
    _get_db(request).clear_messages()
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.get("/proactive")
async def get_proactive_settings(request: Request) -> dict[str, Any]:
    db = _get_db(request)
    cfg = _get_config(request)
    day_key = current_day_key()
    return {
        "enabled": cfg.proactive.enabled,
        "idle_timeout_minutes": cfg.proactive.idle_timeout_minutes,
        "used_today": db.get_proactive_types_for_day(day_key),
        "day_key": day_key,
    }


@router.get("/settings")
async def get_settings(request: Request) -> dict[str, Any]:
    db = _get_db(request)
    cfg = _get_config(request)
    return _serialize_settings(cfg, db.get_settings_overrides())


@router.put("/settings")
async def update_settings(body: SettingsUpdateBody, request: Request) -> Any:
    db = _get_db(request)
    cfg = _get_config(request)

    companion_name = body.companion_name.strip()
    user_name = body.user_name.strip()
    tts_voice = body.tts_voice.strip()
    existing = db.get_settings_overrides()
    if not companion_name or not user_name or not tts_voice:
        return error_response(
            status.HTTP_422_UNPROCESSABLE_CONTENT,
            "validation_error",
            "Name and voice fields must not be empty.",
        )

    if tts_voice not in KOKORO_VOICE_IDS and tts_voice != cfg.tts.voice:
        return error_response(
            status.HTTP_422_UNPROCESSABLE_CONTENT,
            "validation_error",
            f"Unsupported Kokoro voice: '{tts_voice}'.",
        )

    scene_override = existing.get("scene_override", "auto")
    if body.scene_override is not None:
        if body.scene_override not in VALID_SCENE_OVERRIDES:
            return error_response(
                status.HTTP_422_UNPROCESSABLE_CONTENT,
                "validation_error",
                f"Invalid scene override: '{body.scene_override}'.",
            )
        scene_override = body.scene_override

    available_model_urls = {m["url"] for m in discover_avatar_models(cfg)}
    avatar_model_url = existing.get("avatar_model_url", cfg.avatar.model_url)
    if body.avatar_model_url is not None:
        candidate_url = body.avatar_model_url.strip()
        if candidate_url not in available_model_urls and candidate_url != cfg.avatar.model_url:
            return error_response(
                status.HTTP_422_UNPROCESSABLE_CONTENT,
                "validation_error",
                f"Unknown Live2D model URL: '{candidate_url}'.",
            )
        avatar_model_url = candidate_url

    candidate_cfg = cfg.model_copy(deep=True)
    new_overrides: dict[str, Any] = {
        "companion_name": companion_name,
        "user_name": user_name,
        "tts_voice": tts_voice,
        "scene_override": scene_override,
        "avatar_model_url": avatar_model_url,
        "greeting_away_hours": (
            body.greeting_away_hours
            if body.greeting_away_hours is not None
            else existing.get("greeting_away_hours", cfg.persona.greeting_away_hours)
        ),
        "num_predict_voice": (
            body.num_predict_voice
            if body.num_predict_voice is not None
            else existing.get("num_predict_voice", cfg.ollama.num_predict_voice)
        ),
        "num_predict_text": (
            body.num_predict_text
            if body.num_predict_text is not None
            else existing.get("num_predict_text", cfg.ollama.num_predict_text)
        ),
        "proactive_enabled": (
            body.proactive_enabled
            if body.proactive_enabled is not None
            else existing.get("proactive_enabled", cfg.proactive.enabled)
        ),
        "proactive_idle_minutes": (
            body.proactive_idle_minutes
            if body.proactive_idle_minutes is not None
            else existing.get("proactive_idle_minutes", cfg.proactive.idle_timeout_minutes)
        ),
    }
    apply_settings_to_config(candidate_cfg, new_overrides)
    try:
        PromptBuilder(candidate_cfg).validate_startup_budget("text2text")
    except PromptBudgetError as exc:
        return error_response(
            status.HTTP_422_UNPROCESSABLE_CONTENT,
            "validation_error",
            str(exc),
        )

    db.save_settings_overrides(new_overrides)
    apply_settings_to_config(cfg, new_overrides)
    return _serialize_settings(cfg, new_overrides)


def _pcm16_to_wav_bytes(pcm_bytes: bytes, sample_rate: int) -> bytes:
    buf = io.BytesIO()
    with wave.open(buf, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(sample_rate)
        wf.writeframes(pcm_bytes)
    return buf.getvalue()


@router.post("/voice-preview")
async def preview_voice(body: VoicePreviewBody, request: Request) -> Response:
    cfg = _get_config(request)
    voice = body.voice.strip()
    if voice not in KOKORO_VOICE_IDS and voice != cfg.tts.voice:
        return error_response(
            status.HTTP_422_UNPROCESSABLE_CONTENT,
            "validation_error",
            f"Unsupported Kokoro voice: '{voice}'.",
        )
    tts_worker = getattr(request.app.state, "tts_worker", None)
    if tts_worker is None:
        return error_response(
            status.HTTP_503_SERVICE_UNAVAILABLE,
            "tts_unavailable",
            "Voice preview is unavailable right now.",
        )
    sample_text = (body.text or "").strip() or (
        f"Hey {cfg.persona.user_name}, I'm {cfg.persona.companion_name}. Nice to hear your voice!"
    )
    try:
        result = await tts_worker.synthesize(sample_text, turn_id=0, voice=voice)
    except TtsError as exc:
        return error_response(
            status.HTTP_503_SERVICE_UNAVAILABLE,
            "tts_failed",
            exc.message,
        )
    if result is None:
        return error_response(
            status.HTTP_503_SERVICE_UNAVAILABLE,
            "tts_failed",
            "Voice preview synthesis returned no audio.",
        )
    pcm_bytes, sample_rate = result
    wav_bytes = _pcm16_to_wav_bytes(pcm_bytes, sample_rate)
    return Response(content=wav_bytes, media_type="audio/wav")


@router.get("/summaries")
async def list_summaries(request: Request) -> dict[str, Any]:
    db = _get_db(request)
    return {"summaries": db.get_recent_session_summaries(limit=10)}


@router.get("/export")
async def export_data(request: Request) -> dict[str, Any]:
    db = _get_db(request)
    return {
        "messages": db.get_all_messages(),
        "facts": db.list_facts(),
        "companion_state": db.get_companion_state(),
        "session_summaries": db.get_recent_session_summaries(limit=50),
        "exported_at": now_ms(),
    }
