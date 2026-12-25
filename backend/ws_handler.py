"""Single-session WebSocket handler and turn state machine (Docs 01/04/05/06/07)."""

from __future__ import annotations

import asyncio
import contextlib
import json
import logging
import time
from dataclasses import dataclass, field
from typing import Any, Literal

from fastapi import WebSocket, WebSocketDisconnect
from pydantic import TypeAdapter, ValidationError

from backend.config import AppConfig
from backend.db import Database, now_ms
from backend.memory_extractor import (
    extract_facts_and_summary_llm,
    summarize_session_deterministic,
)
from backend.ollama_client import OllamaClient, OllamaError, OllamaStream
from backend.parser import Clause, ClauseChunker, EmotionTagParser
from backend.prompt_builder import (
    ProactiveType,
    PromptBudgetError,
    PromptBuilder,
    current_day_key,
    is_sleepy_hour,
    select_next_proactive_type,
)
from backend.schemas import (
    MAGIC_TTS_AUDIO,
    MAGIC_UTTERANCE,
    PROTOCOL_VERSION,
    AudioAckMsg,
    AudioDoneMsg,
    CancelMsg,
    ClientMessage,
    DoneMsg,
    EmotionMsg,
    ErrorCode,
    ErrorMsg,
    HelloMsg,
    LlmDoneMsg,
    PingMsg,
    PongMsg,
    ProactiveRequestMsg,
    StatusMsg,
    TextDeltaMsg,
    TextInputMsg,
    TranscriptMsg,
    UtteranceStartMsg,
    decode_audio_frame,
    encode_audio_frame,
)
from backend.topic_extractor import extract_topics_from_messages
from backend.workers.stt_worker import SttEmptyError, SttFailedError, SttWorker
from backend.workers.tts_worker import TtsError, TtsWorker, resolve_tts_speed

logger = logging.getLogger(__name__)

_client_msg_adapter: TypeAdapter[ClientMessage] = TypeAdapter(ClientMessage)

TurnState = Literal["idle", "stt", "llm", "tts"]
InteractionMode = Literal["text2text", "text2speech", "speech2speech"]


@dataclass
class ActiveTurn:
    session_id: str
    turn_id: int
    mode: InteractionMode
    is_greeting: bool = False
    is_proactive: bool = False
    proactive_type: ProactiveType | None = None
    state: TurnState = "idle"
    user_text: str = ""
    user_saved: bool = False
    shown_text_parts: list[str] = field(default_factory=list)
    clauses_sent: int = 0
    cancel_event: asyncio.Event = field(default_factory=asyncio.Event)
    ollama_stream: OllamaStream | None = None
    unacked_seqs: set[int] = field(default_factory=set)
    ack_event: asyncio.Event = field(default_factory=asyncio.Event)
    task: asyncio.Task[None] | None = None
    finalized: bool = False
    tts_failed: bool = False

    def has_partial_output(self) -> bool:
        if self.mode == "text2text":
            return bool("".join(self.shown_text_parts).strip())
        return self.clauses_sent > 0 or bool("".join(self.shown_text_parts).strip())


class ClientSession:
    """Represents the single active WebSocket session."""

    def __init__(self, ws: WebSocket, manager: WebSocketManager) -> None:
        self.ws = ws
        self.manager = manager
        self.session_id: str | None = None
        self.active_turn: ActiveTurn | None = None
        self.pending_utterance_turn_id: int | None = None
        self._send_lock = asyncio.Lock()
        self._last_pong = time.monotonic()
        self._heartbeat_task: asyncio.Task[None] | None = None
        self._bg_extract_task: asyncio.Task[None] | None = None
        self._closed = False
        self._greeted = False

    def _log(self, level: int, msg: str, *args: Any, turn_id: int | None = None) -> None:
        tid = (
            turn_id
            if turn_id is not None
            else (self.active_turn.turn_id if self.active_turn else None)
        )
        prefix = f"[session={self.session_id or '-'} turn={tid if tid is not None else '-'}] "
        logger.log(level, prefix + msg, *args)

    async def send_json(self, model: Any) -> bool:
        if self._closed:
            return False
        payload = model.model_dump() if hasattr(model, "model_dump") else model
        try:
            async with self._send_lock:
                await self.ws.send_json(payload)
            return True
        except Exception:
            return False

    async def send_bytes(self, data: bytes) -> bool:
        if self._closed:
            return False
        try:
            async with self._send_lock:
                await self.ws.send_bytes(data)
            return True
        except Exception:
            return False

    async def send_status(self) -> None:
        health = self.manager.health
        await self.send_json(
            StatusMsg(
                protocolVersion=PROTOCOL_VERSION,
                ollama=health["ollama"],
                stt=health["stt"],
                tts=health["tts"],
            )
        )

    async def send_error(
        self,
        code: ErrorCode,
        message: str,
        *,
        turn_id: int | None = None,
    ) -> None:
        await self.send_json(
            ErrorMsg(
                sessionId=self.session_id,
                turnId=turn_id,
                code=code,
                message=message,
            )
        )

    async def close(self, code: int = 1000, reason: str = "") -> None:
        if self._closed:
            return
        self._closed = True
        if self._heartbeat_task is not None:
            self._heartbeat_task.cancel()
        if self._bg_extract_task is not None:
            self._bg_extract_task.cancel()
            self._bg_extract_task = None
        await self.cancel_active_turn(reason="session_closed", send_done=False)
        with contextlib.suppress(Exception):
            await self.ws.close(code=code, reason=reason)

    def _is_turn_active(self, turn_id: int) -> bool:
        turn = self.active_turn
        return (
            not self._closed
            and turn is not None
            and turn.turn_id == turn_id
            and not turn.cancel_event.is_set()
        )

    async def _heartbeat_loop(self) -> None:
        interval = self.manager.config.server.heartbeat_interval_s
        timeout = self.manager.config.server.heartbeat_timeout_s
        try:
            while not self._closed:
                await asyncio.sleep(interval)
                if self._closed:
                    break
                if time.monotonic() - self._last_pong > timeout:
                    self._log(logging.WARNING, "Heartbeat timeout (>%ss), closing session", timeout)
                    await self.close(code=1001, reason="heartbeat_timeout")
                    break
                await self.send_json(PingMsg())
        except asyncio.CancelledError:
            pass

    async def run(self) -> None:
        await self.send_status()
        self._heartbeat_task = asyncio.create_task(self._heartbeat_loop())
        try:
            while not self._closed:
                raw = await self.ws.receive()
                msg_type = raw.get("type")
                if msg_type == "websocket.disconnect":
                    break
                if "text" in raw and raw["text"] is not None:
                    await self._handle_text_frame(raw["text"])
                elif "bytes" in raw and raw["bytes"] is not None:
                    await self._handle_binary_frame(raw["bytes"])
        except WebSocketDisconnect:
            pass
        except Exception:
            self._log(logging.ERROR, "WebSocket loop error")
            logger.exception("Unhandled WebSocket loop error for session=%s", self.session_id)
        finally:
            await self.close()
            if self.session_id is not None:
                self.manager.db.set_last_seen_at()
                user_msgs = self.manager.db.get_session_user_messages(self.session_id)
                if user_msgs:
                    topics = extract_topics_from_messages(user_msgs)
                    if topics:
                        self.manager.db.append_topics(topics)
                    if not self.manager.db.has_session_summary(self.session_id):
                        fallback_summary = summarize_session_deterministic(user_msgs)
                        if fallback_summary:
                            self.manager.db.upsert_session_summary(
                                self.session_id, fallback_summary
                            )

    async def _handle_text_frame(self, text: str) -> None:
        try:
            data = json.loads(text)
        except json.JSONDecodeError:
            self._log(logging.WARNING, "Invalid JSON frame received")
            await self.send_error("invalid_message", "Invalid JSON payload")
            return

        if not isinstance(data, dict) or "type" not in data:
            self._log(logging.WARNING, "Message missing 'type' field")
            await self.send_error("invalid_message", "Message missing 'type' field")
            return

        try:
            msg = _client_msg_adapter.validate_python(data)
        except ValidationError as exc:
            # Unknown message types are logged and ignored per Doc 06.
            raw_type = data.get("type")
            known_types = {
                "hello",
                "utterance_start",
                "text_input",
                "cancel",
                "audio_ack",
                "pong",
                "proactive_request",
            }
            if raw_type not in known_types:
                self._log(logging.WARNING, "Ignoring unknown message type: %r", raw_type)
                return
            self._log(logging.WARNING, "Invalid message schema for %r: %s", raw_type, exc)
            await self.send_error("invalid_message", f"Invalid {raw_type} message")
            return

        if isinstance(msg, PongMsg):
            self._last_pong = time.monotonic()
            return

        if isinstance(msg, HelloMsg):
            await self._handle_hello(msg)
            return

        if self.session_id is None:
            self._log(logging.WARNING, "Ignoring %s before hello handshake", msg.type)
            await self.send_error("invalid_message", "Send hello before turn messages")
            return

        if msg.sessionId != self.session_id:
            self._log(
                logging.WARNING,
                "Ignoring %s with mismatched sessionId=%s",
                msg.type,
                msg.sessionId,
            )
            return

        if isinstance(msg, CancelMsg):
            await self._handle_cancel(msg)
        elif isinstance(msg, AudioAckMsg):
            self._handle_audio_ack(msg)
        elif isinstance(msg, TextInputMsg):
            await self._handle_text_input(msg)
        elif isinstance(msg, UtteranceStartMsg):
            await self._handle_utterance_start(msg)
        elif isinstance(msg, ProactiveRequestMsg):
            await self._handle_proactive_request(msg)

    async def _handle_hello(self, msg: HelloMsg) -> None:
        self.session_id = msg.sessionId
        self._last_pong = time.monotonic()
        self._log(logging.INFO, "Hello received")

        # Read-before-write >6h greeting check per Doc 05
        db = self.manager.db
        last_seen = db.get_last_seen_at()
        now = now_ms()
        away_ms = (now - last_seen) if last_seen is not None else 0
        db.set_last_seen_at(now)

        threshold_ms = int(self.manager.config.persona.greeting_away_hours * 3600 * 1000)
        already_greeted = self.session_id in self.manager.greeted_sessions
        if (
            not self._greeted
            and not already_greeted
            and last_seen is not None
            and away_ms > threshold_ms
            and db.has_messages()
            and self.active_turn is None
        ):
            self._greeted = True
            self.manager.greeted_sessions.add(self.session_id)
            await self._start_greeting_turn(away_ms)

    def _handle_audio_ack(self, msg: AudioAckMsg) -> None:
        turn = self.active_turn
        if turn is None or turn.turn_id != msg.turnId:
            return
        turn.unacked_seqs.discard(msg.seq)
        turn.ack_event.set()

    async def _handle_cancel(self, msg: CancelMsg) -> None:
        turn = self.active_turn
        if turn is None:
            # Stale cancel in idle state -> ignore silently per Doc 01
            return
        if msg.turnId != turn.turn_id:
            self._log(
                logging.INFO,
                "Ignoring stale cancel for turn=%d (active=%d)",
                msg.turnId,
                turn.turn_id,
            )
            return
        self._log(logging.INFO, "Cancel requested", turn_id=msg.turnId)
        await self.cancel_active_turn(reason="client_cancel", send_done=True)

    async def _handle_text_input(self, msg: TextInputMsg) -> None:
        if self.active_turn is not None:
            self._log(
                logging.WARNING,
                "Ignoring text_input while turn %d is in state=%s",
                self.active_turn.turn_id,
                self.active_turn.state,
                turn_id=msg.turnId,
            )
            return

        self._cancel_bg_extraction()
        self.manager.db.set_last_seen_at()
        turn = ActiveTurn(
            session_id=msg.sessionId,
            turn_id=msg.turnId,
            mode=msg.mode,
            state="llm",
            user_text=msg.text,
        )
        self.active_turn = turn
        turn.task = asyncio.create_task(self._run_llm_turn(turn))

    async def _handle_utterance_start(self, msg: UtteranceStartMsg) -> None:
        if self.active_turn is not None:
            self._log(
                logging.WARNING,
                "Ignoring utterance_start while turn %d is in state=%s",
                self.active_turn.turn_id,
                self.active_turn.state,
                turn_id=msg.turnId,
            )
            return
        self._cancel_bg_extraction()
        self.pending_utterance_turn_id = msg.turnId
        turn = ActiveTurn(
            session_id=msg.sessionId,
            turn_id=msg.turnId,
            mode="speech2speech",
            state="stt",
        )
        self.active_turn = turn

    async def _handle_binary_frame(self, data: bytes) -> None:
        try:
            magic, turn_id, _seq, _sr, pcm_bytes = decode_audio_frame(data)
        except ValueError as exc:
            self._log(logging.WARNING, "Invalid binary frame: %s", exc)
            await self.send_error("invalid_message", str(exc))
            return

        if magic != MAGIC_UTTERANCE:
            self._log(logging.WARNING, "Ignoring unexpected binary magic 0x%02x", magic)
            return

        turn = self.active_turn
        if (
            turn is None
            or turn.state != "stt"
            or turn.turn_id != turn_id
            or self.pending_utterance_turn_id != turn_id
        ):
            self._log(logging.INFO, "Dropping stale binary utterance frame turn=%d", turn_id)
            return

        self.pending_utterance_turn_id = None
        max_bytes = self.manager.config.server.max_utterance_bytes
        if len(pcm_bytes) > max_bytes:
            self._log(
                logging.WARNING,
                "Utterance exceeds max bytes (%d > %d)",
                len(pcm_bytes),
                max_bytes,
                turn_id=turn_id,
            )
            self._clear_turn(turn)
            await self.send_error(
                "utterance_too_long",
                "Utterance exceeded maximum length (30s).",
                turn_id=turn_id,
            )
            return

        turn.task = asyncio.create_task(self._run_stt_then_llm(turn, pcm_bytes))

    async def _handle_proactive_request(self, msg: ProactiveRequestMsg) -> None:
        cfg = self.manager.config
        if not cfg.proactive.enabled or self.active_turn is not None:
            return
        self._cancel_bg_extraction()
        db = self.manager.db
        day_key = current_day_key()
        used_today = db.get_proactive_types_for_day(day_key)
        companion_state = db.get_companion_state()
        facts = db.list_facts()
        ptype = select_next_proactive_type(
            used_today,
            topics=companion_state.get("last_topics") or [],
            facts=facts,
        )
        if ptype is None:
            self._log(logging.INFO, "All proactive types already used for %s", day_key)
            return

        turn = ActiveTurn(
            session_id=msg.sessionId,
            turn_id=0,
            mode=msg.mode,
            is_proactive=True,
            proactive_type=ptype,
            state="llm",
        )
        self.active_turn = turn
        turn.task = asyncio.create_task(self._run_llm_turn(turn))

    async def _start_greeting_turn(self, away_ms: int) -> None:
        assert self.session_id is not None
        turn = ActiveTurn(
            session_id=self.session_id,
            turn_id=0,
            mode="text2text",
            is_greeting=True,
            state="llm",
        )
        self.active_turn = turn
        turn.task = asyncio.create_task(self._run_llm_turn(turn, away_ms=away_ms))

    def _clear_turn(self, turn: ActiveTurn) -> None:
        if self.active_turn is turn:
            self.active_turn = None
        if self.pending_utterance_turn_id == turn.turn_id:
            self.pending_utterance_turn_id = None

    def _save_user_message_and_count(self, turn: ActiveTurn) -> None:
        if turn.is_greeting or turn.is_proactive or not turn.user_text or turn.user_saved:
            return
        db = self.manager.db
        already_counted = (
            turn.session_id in self.manager.counted_sessions
            or db.has_session_user_messages(turn.session_id)
        )
        db.add_message(
            role="user",
            content=turn.user_text,
            session_id=turn.session_id,
            turn_id=turn.turn_id,
            mode=turn.mode,
            status="completed",
        )
        turn.user_saved = True
        db.increment_turn()
        if not already_counted:
            self.manager.counted_sessions.add(turn.session_id)
            db.increment_session()

    def _cancel_bg_extraction(self) -> None:
        if self._bg_extract_task is not None and not self._bg_extract_task.done():
            self._bg_extract_task.cancel()
        self._bg_extract_task = None

    def _schedule_bg_extraction(
        self,
        session_id: str,
        user_text: str,
        assistant_text: str,
    ) -> None:
        if self._closed or not user_text.strip():
            return
        self._cancel_bg_extraction()

        async def _worker() -> None:
            try:
                # Brief yield so response frame finishes flushing & Ollama is idle.
                await asyncio.sleep(0.25)
                if self._closed or self.active_turn is not None:
                    return
                db = self.manager.db
                cfg = self.manager.config
                existing_facts = db.list_facts()
                recent_msgs = db.get_session_messages(session_id)
                facts, summary = await extract_facts_and_summary_llm(
                    self.manager.ollama_client,
                    user_text=user_text,
                    assistant_text=assistant_text,
                    recent_session_messages=recent_msgs,
                    existing_facts=existing_facts,
                )
                if self._closed:
                    return
                for fact_text in facts:
                    db.upsert_fact_dedup(
                        fact_text,
                        max_facts_count=cfg.prompt_budget.max_facts_count,
                        max_fact_chars=cfg.prompt_budget.max_fact_chars,
                    )
                if summary:
                    db.upsert_session_summary(session_id, summary)
            except asyncio.CancelledError:
                pass
            except Exception:
                logger.debug("Background memory extraction failed", exc_info=True)

        self._bg_extract_task = asyncio.create_task(_worker())

    def _persist_turn(self, turn: ActiveTurn, status: Literal["completed", "cancelled"]) -> None:
        if turn.finalized:
            return
        turn.finalized = True
        db = self.manager.db
        if turn.is_greeting:
            full_text = "".join(turn.shown_text_parts).strip()
            if status == "completed" and full_text:
                db.add_message(
                    role="assistant",
                    content=full_text,
                    session_id=turn.session_id,
                    turn_id=0,
                    mode=turn.mode,
                    status="completed",
                )
            return

        if turn.is_proactive:
            full_text = "".join(turn.shown_text_parts).strip()
            if status == "completed" and full_text:
                db.add_message(
                    role="assistant",
                    content=full_text,
                    session_id=turn.session_id,
                    turn_id=0,
                    mode=turn.mode,
                    status="completed",
                    is_proactive=True,
                )
                if turn.proactive_type is not None:
                    db.log_proactive(turn.proactive_type, current_day_key())
            return

        self._save_user_message_and_count(turn)

        full_reply = "".join(turn.shown_text_parts).strip()
        if status == "completed" and full_reply:
            db.add_message(
                role="assistant",
                content=full_reply,
                session_id=turn.session_id,
                turn_id=turn.turn_id,
                mode=turn.mode,
                status="completed",
            )
            self._schedule_bg_extraction(turn.session_id, turn.user_text, full_reply)
        elif status == "cancelled" and turn.has_partial_output() and full_reply:
            db.add_message(
                role="assistant",
                content=full_reply,
                session_id=turn.session_id,
                turn_id=turn.turn_id,
                mode=turn.mode,
                status="cancelled",
            )

    async def cancel_active_turn(self, *, reason: str, send_done: bool) -> None:
        turn = self.active_turn
        if turn is None:
            return
        self._log(logging.INFO, "Cancelling turn (%s)", reason, turn_id=turn.turn_id)
        turn.cancel_event.set()
        turn.ack_event.set()  # Wake any flow-control waiter immediately

        if turn.ollama_stream is not None:
            with contextlib.suppress(Exception):
                await turn.ollama_stream.aclose()

        current_task = asyncio.current_task()
        if turn.task is not None and turn.task is not current_task:
            turn.task.cancel()
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await turn.task

        self._persist_turn(turn, "cancelled")
        self._clear_turn(turn)
        if send_done:
            await self.send_json(
                DoneMsg(
                    sessionId=turn.session_id,
                    turnId=turn.turn_id,
                    status="cancelled",
                )
            )

    async def _run_stt_then_llm(self, turn: ActiveTurn, pcm_bytes: bytes) -> None:
        try:
            text = await self.manager.stt_worker.transcribe(
                pcm_bytes,
                turn_id=turn.turn_id,
                is_active=self._is_turn_active,
            )
            if text is None or turn.cancel_event.is_set():
                return
        except SttEmptyError as exc:
            if turn.cancel_event.is_set():
                return
            self._clear_turn(turn)
            await self.send_error("stt_empty", exc.message, turn_id=turn.turn_id)
            return
        except SttFailedError as exc:
            if turn.cancel_event.is_set():
                return
            self._clear_turn(turn)
            await self.send_error("stt_failed", exc.message, turn_id=turn.turn_id)
            return
        except asyncio.CancelledError:
            return

        turn.user_text = text
        self.manager.db.set_last_seen_at()
        await self.send_json(
            TranscriptMsg(sessionId=turn.session_id, turnId=turn.turn_id, text=text)
        )
        turn.state = "llm"
        await self._run_llm_turn(turn)

    async def _wait_for_audio_window(self, turn: ActiveTurn) -> bool:
        """Enforce max unacked 0xA2 frames in flight; returns False if cancelled."""
        max_unacked = self.manager.config.server.max_unacked_audio_chunks
        while len(turn.unacked_seqs) >= max_unacked:
            if turn.cancel_event.is_set() or self._closed:
                return False
            turn.ack_event.clear()
            # Re-check after clearing to avoid missed wakeup
            if len(turn.unacked_seqs) < max_unacked or turn.cancel_event.is_set():
                continue
            await turn.ack_event.wait()
        return not turn.cancel_event.is_set() and not self._closed

    async def _tts_consumer(
        self,
        turn: ActiveTurn,
        queue: asyncio.Queue[Clause | None],
    ) -> None:
        active_emotion: str | None = None
        base_speed = self.manager.config.tts.speed
        sleepy = is_sleepy_hour()
        while True:
            clause = await queue.get()
            if clause is None:
                return
            if turn.cancel_event.is_set() or self._closed:
                return
            if turn.tts_failed:
                continue

            if not await self._wait_for_audio_window(turn):
                return

            if clause.emotion is not None:
                active_emotion = clause.emotion
            speed = resolve_tts_speed(base_speed, emotion=active_emotion, sleepy=sleepy)

            turn.state = "tts"
            try:
                result = await self.manager.tts_worker.synthesize(
                    clause.tts_text,
                    turn_id=turn.turn_id,
                    is_active=self._is_turn_active,
                    speed=speed,
                )
            except TtsError as exc:
                self._log(logging.ERROR, "TTS failed on turn: %s", exc, turn_id=turn.turn_id)
                turn.tts_failed = True
                await self.send_error("tts_failed", exc.message, turn_id=turn.turn_id)
                continue

            if result is None or turn.cancel_event.is_set() or self._closed:
                return

            pcm_bytes, sample_rate = result
            if clause.emotion is not None:
                await self.send_json(
                    EmotionMsg(
                        sessionId=turn.session_id,
                        turnId=turn.turn_id,
                        tag=clause.emotion,
                        seq=clause.seq,
                    )
                )
            frame = encode_audio_frame(
                MAGIC_TTS_AUDIO,
                turn.turn_id,
                clause.seq,
                sample_rate,
                pcm_bytes,
            )
            turn.unacked_seqs.add(clause.seq)
            sent = await self.send_bytes(frame)
            if not sent:
                turn.unacked_seqs.discard(clause.seq)
                return
            turn.clauses_sent += 1

    async def _run_llm_turn(self, turn: ActiveTurn, *, away_ms: int | None = None) -> None:
        use_tts = turn.mode != "text2text"
        cfg = self.manager.config
        db = self.manager.db
        facts = db.list_facts()
        companion_state = db.get_companion_state()
        summaries = db.get_recent_session_summaries(limit=2)
        prior_summary = next(
            (s["summary"] for s in summaries if s["session_id"] != turn.session_id),
            None,
        )

        try:
            if turn.is_greeting:
                built = self.manager.prompt_builder.build_greeting_messages(
                    mode=turn.mode,
                    facts=facts,
                    away_ms=away_ms or 0,
                    companion_state=companion_state,
                    last_summary=prior_summary,
                )
            elif turn.is_proactive and turn.proactive_type is not None:
                built = self.manager.prompt_builder.build_proactive_messages(
                    mode=turn.mode,
                    proactive_type=turn.proactive_type,
                    facts=facts,
                    companion_state=companion_state,
                )
            else:
                recent = db.get_recent_messages(limit=cfg.database.recent_messages_limit)
                built = self.manager.prompt_builder.build_messages(
                    mode=turn.mode,
                    facts=facts,
                    recent_messages_desc=recent,
                    current_user_text=turn.user_text,
                    companion_state=companion_state,
                    last_summary=prior_summary,
                )
        except PromptBudgetError as exc:
            self._log(logging.ERROR, "Prompt budget error: %s", exc, turn_id=turn.turn_id)
            self._clear_turn(turn)
            await self.send_error("ollama_unavailable", str(exc), turn_id=turn.turn_id)
            return

        parser = EmotionTagParser(
            cfg.persona.allowed_emotions,
            max_buffer_chars=cfg.chunker.max_tag_buffer_chars,
        )
        chunker = ClauseChunker.from_config(cfg.chunker) if use_tts else None
        tts_queue: asyncio.Queue[Clause | None] | None = (
            asyncio.Queue(maxsize=cfg.tts.queue_cap) if use_tts else None
        )
        tts_task: asyncio.Task[None] | None = (
            asyncio.create_task(self._tts_consumer(turn, tts_queue))
            if tts_queue is not None
            else None
        )

        try:
            stream = await self.manager.ollama_client.open_chat_stream(built.messages, turn.mode)
            turn.ollama_stream = stream

            async for token in stream.iter_deltas(cancel_event=turn.cancel_event):
                if turn.cancel_event.is_set():
                    break
                for kind, val in parser.feed(token):
                    if turn.cancel_event.is_set():
                        break
                    if kind == "emotion":
                        if chunker is not None:
                            chunker.set_emotion(val)
                        else:
                            await self.send_json(
                                EmotionMsg(
                                    sessionId=turn.session_id,
                                    turnId=turn.turn_id,
                                    tag=val,
                                    seq=None,
                                )
                            )
                    else:
                        turn.shown_text_parts.append(val)
                        await self.send_json(
                            TextDeltaMsg(
                                sessionId=turn.session_id,
                                turnId=turn.turn_id,
                                text=val,
                            )
                        )
                        if chunker is not None and tts_queue is not None:
                            for clause in chunker.feed_text(val):
                                await tts_queue.put(clause)

                if chunker is not None and tts_queue is not None and not turn.cancel_event.is_set():
                    for clause in chunker.poll_timeout():
                        await tts_queue.put(clause)

            if turn.cancel_event.is_set():
                return

            # Flush remaining buffered text/clauses on llm_done
            for kind, val in parser.flush():
                if kind == "text":
                    turn.shown_text_parts.append(val)
                    await self.send_json(
                        TextDeltaMsg(
                            sessionId=turn.session_id,
                            turnId=turn.turn_id,
                            text=val,
                        )
                    )
                    if chunker is not None and tts_queue is not None:
                        for clause in chunker.feed_text(val):
                            await tts_queue.put(clause)

            if chunker is not None and tts_queue is not None:
                for clause in chunker.flush():
                    await tts_queue.put(clause)

            await self.send_json(LlmDoneMsg(sessionId=turn.session_id, turnId=turn.turn_id))

            if tts_queue is not None and tts_task is not None:
                await tts_queue.put(None)
                await tts_task
                if turn.cancel_event.is_set():
                    return
                await self.send_json(AudioDoneMsg(sessionId=turn.session_id, turnId=turn.turn_id))

            self._persist_turn(turn, "completed")
            self._clear_turn(turn)
            await self.send_json(
                DoneMsg(
                    sessionId=turn.session_id,
                    turnId=turn.turn_id,
                    status="completed",
                )
            )
        except OllamaError as exc:
            if turn.cancel_event.is_set():
                return
            self._log(logging.ERROR, "Ollama error: %s", exc.message, turn_id=turn.turn_id)
            if tts_task is not None:
                tts_task.cancel()
                with contextlib.suppress(asyncio.CancelledError, Exception):
                    await tts_task
            # Keep user message on ollama failure, no assistant DB write (Doc 01)
            self._save_user_message_and_count(turn)
            turn.finalized = True
            self._clear_turn(turn)
            await self.send_error(exc.code, exc.message, turn_id=turn.turn_id)
        except asyncio.CancelledError:
            if tts_task is not None:
                tts_task.cancel()
                with contextlib.suppress(asyncio.CancelledError, Exception):
                    await tts_task
            raise
        finally:
            if turn.ollama_stream is not None:
                with contextlib.suppress(Exception):
                    await turn.ollama_stream.aclose()


class WebSocketManager:
    """Enforces single-session WebSocket policy and broadcasts status updates."""

    def __init__(
        self,
        *,
        config: AppConfig,
        db: Database,
        prompt_builder: PromptBuilder,
        ollama_client: OllamaClient,
        stt_worker: SttWorker,
        tts_worker: TtsWorker,
        health: dict[str, Any],
    ) -> None:
        self.config = config
        self.db = db
        self.prompt_builder = prompt_builder
        self.ollama_client = ollama_client
        self.stt_worker = stt_worker
        self.tts_worker = tts_worker
        self.health = health
        self.active_session: ClientSession | None = None
        self.greeted_sessions: set[str] = set()
        self.counted_sessions: set[str] = set()

    def _origin_allowed(self, origin: str | None) -> bool:
        if origin is None:
            return True
        return origin in self.config.server.allowed_origins

    async def broadcast_status(self) -> None:
        if self.active_session is not None:
            await self.active_session.send_status()

    async def handle_connection(self, ws: WebSocket) -> None:
        origin = ws.headers.get("origin")
        if not self._origin_allowed(origin):
            logger.warning("Rejected WebSocket with disallowed Origin: %r", origin)
            await ws.close(code=1008, reason="disallowed_origin")
            return

        await ws.accept()

        # Single-session policy: supersede previous active session cleanly.
        prev = self.active_session
        if prev is not None:
            logger.info("Superseding previous WebSocket session=%s", prev.session_id)
            await prev.close(code=1000, reason="superseded")

        session = ClientSession(ws, self)
        self.active_session = session
        try:
            await session.run()
        finally:
            if self.active_session is session:
                self.active_session = None

    async def shutdown(self) -> None:
        if self.active_session is not None:
            await self.active_session.close(code=1001, reason="server_shutdown")
            self.active_session = None
