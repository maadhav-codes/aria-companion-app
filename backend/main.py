"""FastAPI single-origin server entry point (Docs 01/02/06/07)."""

from __future__ import annotations

import asyncio
import contextlib
import json
import logging
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any

import uvicorn
from fastapi import FastAPI, WebSocket
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles

from backend.config import AppConfig, load_config
from backend.db import Database
from backend.ollama_client import OllamaClient
from backend.platform_check import assert_arm64
from backend.prompt_builder import PromptBudgetError, PromptBuilder
from backend.routes.api import (
    apply_settings_to_config,
    error_response,
    register_exception_handlers,
)
from backend.routes.api import router as api_router
from backend.workers.stt_worker import SttWorker
from backend.workers.tts_worker import TtsWorker
from backend.ws_handler import WebSocketManager

logger = logging.getLogger(__name__)


def _configure_logging(level_name: str) -> None:
    level = getattr(logging, level_name.upper(), logging.INFO)
    logging.basicConfig(
        level=level,
        format="%(asctime)s %(levelname)s %(name)s: %(message)s",
    )


async def _run_warmup(
    *,
    health: dict[str, Any],
    ollama_client: OllamaClient,
    stt_worker: SttWorker,
    tts_worker: TtsWorker,
    ws_manager: WebSocketManager,
) -> None:
    """Warm Ollama, STT, and TTS in the background without blocking startup."""

    async def warm_ollama() -> None:
        try:
            prompt_eval = await ollama_client.warmup()
            health["ollama"] = "ready"
            health["detail"]["ollama"] = None
            logger.info("Ollama warm-up ready (prompt_eval_count=%s)", prompt_eval)
        except Exception as exc:
            health["ollama"] = "error"
            health["detail"]["ollama"] = str(exc)
            logger.warning("Ollama warm-up failed: %s", exc)
        await ws_manager.broadcast_status()

    async def warm_stt() -> None:
        try:
            await stt_worker.warmup()
            health["stt"] = "ready"
            health["detail"]["stt"] = None
            logger.info("STT warm-up ready")
        except Exception as exc:
            health["stt"] = "error"
            health["detail"]["stt"] = str(exc)
            logger.warning("STT warm-up failed: %s", exc)
        await ws_manager.broadcast_status()

    async def warm_tts() -> None:
        try:
            await tts_worker.warmup()
            health["tts"] = "ready"
            health["detail"]["tts"] = None
            logger.info("TTS warm-up ready")
        except Exception as exc:
            health["tts"] = "error"
            health["detail"]["tts"] = str(exc)
            logger.warning("TTS warm-up failed: %s", exc)
        await ws_manager.broadcast_status()

    await asyncio.gather(warm_ollama(), warm_stt(), warm_tts(), return_exceptions=True)


def create_app(
    config: AppConfig | None = None,
    *,
    enable_warmup: bool = True,
    ollama_client: OllamaClient | None = None,
    stt_worker: SttWorker | None = None,
    tts_worker: TtsWorker | None = None,
) -> FastAPI:
    """Create the FastAPI app with Doc 01 mount order: /ws, /api/*, /vad/*, /*."""
    cfg = config if config is not None else load_config()
    _configure_logging(cfg.server.log_level)

    db = Database(
        cfg.paths.db_path,
        max_messages_retention=cfg.database.max_messages_retention,
        recent_messages_limit=cfg.database.recent_messages_limit,
    )
    prompt_builder = PromptBuilder(cfg)
    ollama = ollama_client or OllamaClient(cfg.ollama)
    stt = stt_worker or SttWorker(cfg.stt)
    tts = tts_worker or TtsWorker(cfg.tts)
    health: dict[str, Any] = {
        "ollama": "loading",
        "stt": "loading",
        "tts": "loading",
        "detail": {"ollama": None, "stt": None, "tts": None},
    }
    ws_manager = WebSocketManager(
        config=cfg,
        db=db,
        prompt_builder=prompt_builder,
        ollama_client=ollama,
        stt_worker=stt,
        tts_worker=tts,
        health=health,
    )

    @asynccontextmanager
    async def lifespan(_app: FastAPI) -> AsyncIterator[None]:
        assert_arm64()
        await asyncio.to_thread(Path(cfg.paths.data_dir).mkdir, parents=True, exist_ok=True)
        db.connect()
        saved_settings = db.get_settings_overrides()
        if saved_settings:
            apply_settings_to_config(cfg, saved_settings)
            logger.info(
                "Applied persisted settings (companion=%r, voice=%r)",
                cfg.persona.companion_name,
                cfg.tts.voice,
            )
        try:
            base_tokens = prompt_builder.validate_startup_budget("text2text")
            logger.info(
                "Prompt startup budget OK (base_system=%d/%d tokens)",
                base_tokens,
                cfg.prompt_budget.max_system_tokens,
            )
        except PromptBudgetError as exc:
            health["ollama"] = "error"
            health["detail"]["ollama"] = str(exc)
            logger.error("Prompt startup budget FAILED: %s", exc)

        # Warn if pre-generated backchannel clips don't match configured TTS voice.
        bc_manifest = Path(cfg.paths.frontend_dist_dir) / "audio" / "backchannel" / "manifest.json"
        if bc_manifest.is_file():
            try:
                bc_voice = json.loads(bc_manifest.read_text(encoding="utf-8")).get("voice")
                if bc_voice and bc_voice != cfg.tts.voice:
                    logger.warning(
                        "Backchannel clips were generated for voice=%r, but config tts.voice=%r. "
                        "Re-run: uv run python scripts/generate_backchannels.py",
                        bc_voice,
                        cfg.tts.voice,
                    )
            except Exception:
                pass

        warmup_task: asyncio.Task[None] | None = None
        if enable_warmup:
            warmup_task = asyncio.create_task(
                _run_warmup(
                    health=health,
                    ollama_client=ollama,
                    stt_worker=stt,
                    tts_worker=tts,
                    ws_manager=ws_manager,
                )
            )
        try:
            yield
        finally:
            if warmup_task is not None:
                warmup_task.cancel()
                with contextlib.suppress(asyncio.CancelledError, Exception):
                    await warmup_task
            await ws_manager.shutdown()
            await ollama.aclose()
            stt.shutdown()
            tts.shutdown()
            db.close()

    app = FastAPI(title="Aria Companion App", lifespan=lifespan)
    app.state.config = cfg
    app.state.db = db
    app.state.health = health
    app.state.ws_manager = ws_manager
    app.state.tts_worker = tts

    register_exception_handlers(app)

    # Mount order per Doc 01: 1. /ws, 2. /api/*, 3. /vad/*, 4. /* (SPA fallback)
    @app.websocket("/ws")
    async def websocket_endpoint(ws: WebSocket) -> None:
        await ws_manager.handle_connection(ws)

    app.include_router(api_router)

    vad_dir = Path(cfg.paths.vad_assets_dir)
    if vad_dir.exists():
        app.mount("/vad", StaticFiles(directory=str(vad_dir)), name="vad")

    dist_dir = Path(cfg.paths.frontend_dist_dir)
    if dist_dir.exists():
        resolved_dist_dir = dist_dir.resolve()
        index_file = dist_dir / "index.html"

        @app.get("/{full_path:path}")
        async def spa_fallback(full_path: str) -> Any:
            if full_path.startswith(("api/", "vad/")) or full_path in ("api", "vad", "ws"):
                return error_response(404, "not_found", f"Path '/{full_path}' not found.")
            candidate = (resolved_dist_dir / full_path).resolve()
            if full_path and candidate.is_file() and resolved_dist_dir in candidate.parents:
                return FileResponse(candidate)
            if index_file.is_file():
                return FileResponse(index_file)
            return error_response(404, "not_found", "Frontend build not found.")

    return app


def run() -> None:
    """Start Uvicorn bound to 127.0.0.1 only with workers=1 mandatory."""
    assert_arm64()
    cfg = load_config()
    uvicorn.run(
        "backend.main:create_app",
        factory=True,
        host=cfg.server.host,
        port=cfg.server.port,
        workers=1,
        log_level=cfg.server.log_level.lower(),
    )


if __name__ == "__main__":
    run()
