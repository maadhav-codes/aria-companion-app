"""REST API endpoints and unified error handling (Doc 06)."""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter, FastAPI, Request, Response, status
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field
from starlette.exceptions import HTTPException as StarletteHTTPException

from backend.config import AppConfig
from backend.db import Database, now_ms
from backend.prompt_builder import current_day_key, estimate_tokens
from backend.schemas import ComponentStatus

router = APIRouter(prefix="/api")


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
