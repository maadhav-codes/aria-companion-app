"""Exact shared WebSocket and binary frame contracts per Doc 06."""

from __future__ import annotations

import struct
from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field

PROTOCOL_VERSION = 1

MAGIC_UTTERANCE = 0xA1  # 16kHz mono s16le PCM (client -> server)
MAGIC_TTS_AUDIO = 0xA2  # 24kHz mono s16le PCM (server -> client)

UTTERANCE_SAMPLE_RATE = 16000
TTS_SAMPLE_RATE = 24000

HEADER = struct.Struct("<BIII")  # magic, turnId, seq, sampleRate = 13 bytes
HEADER_SIZE = HEADER.size


def encode_audio_frame(magic: int, turn_id: int, seq: int, sample_rate: int, pcm: bytes) -> bytes:
    """Pack a single binary WebSocket audio frame."""
    if magic not in (MAGIC_UTTERANCE, MAGIC_TTS_AUDIO):
        raise ValueError(f"Invalid audio frame magic byte: {magic:#x}")
    if turn_id < 0 or seq < 0 or sample_rate <= 0:
        raise ValueError("turn_id and seq must be >= 0, sample_rate must be > 0")
    return HEADER.pack(magic, turn_id, seq, sample_rate) + pcm


def decode_audio_frame(frame: bytes) -> tuple[int, int, int, int, bytes]:
    """Unpack a binary WebSocket audio frame into (magic, turn_id, seq, sample_rate, pcm)."""
    if len(frame) < HEADER_SIZE:
        raise ValueError(f"Binary audio frame too short: {len(frame)} bytes (min {HEADER_SIZE})")
    magic, turn_id, seq, sample_rate = HEADER.unpack(frame[:HEADER_SIZE])
    if magic not in (MAGIC_UTTERANCE, MAGIC_TTS_AUDIO):
        raise ValueError(f"Unknown audio frame magic byte: {magic:#x}")
    return magic, turn_id, seq, sample_rate, frame[HEADER_SIZE:]


class Base(BaseModel):
    model_config = ConfigDict(extra="forbid")


# --- Client -> Server ---


class HelloMsg(Base):
    type: Literal["hello"] = "hello"
    sessionId: str = Field(min_length=1, max_length=64)


class UtteranceStartMsg(Base):
    type: Literal["utterance_start"] = "utterance_start"
    sessionId: str = Field(min_length=1, max_length=64)
    turnId: int = Field(ge=1)
    mode: Literal["speech2speech"] = "speech2speech"
    lastSpeechFrameTs: float = Field(ge=0)


class TextInputMsg(Base):
    type: Literal["text_input"] = "text_input"
    sessionId: str = Field(min_length=1, max_length=64)
    turnId: int = Field(ge=1)
    text: str = Field(min_length=1, max_length=4000)
    mode: Literal["text2text", "text2speech"]


class CancelMsg(Base):
    type: Literal["cancel"] = "cancel"
    sessionId: str = Field(min_length=1, max_length=64)
    turnId: int = Field(ge=0)  # 0 allowed to cancel server greeting


class AudioAckMsg(Base):
    type: Literal["audio_ack"] = "audio_ack"
    sessionId: str = Field(min_length=1, max_length=64)
    turnId: int = Field(ge=0)  # 0 allowed for spoken server greeting
    seq: int = Field(ge=0)


class PongMsg(Base):
    type: Literal["pong"] = "pong"


class ProactiveRequestMsg(Base):
    type: Literal["proactive_request"] = "proactive_request"
    sessionId: str = Field(min_length=1, max_length=64)
    mode: Literal["text2text", "text2speech"] = "text2text"


ClientMessage = Annotated[
    HelloMsg
    | UtteranceStartMsg
    | TextInputMsg
    | CancelMsg
    | AudioAckMsg
    | PongMsg
    | ProactiveRequestMsg,
    Field(discriminator="type"),
]


# --- Server -> Client ---

ComponentStatus = Literal["loading", "ready", "error"]
ErrorCode = Literal[
    "stt_failed",
    "stt_empty",
    "utterance_too_long",
    "ollama_unavailable",
    "ollama_timeout",
    "tts_failed",
    "worker_crashed",
    "invalid_message",
]


class StatusMsg(Base):
    type: Literal["status"] = "status"
    protocolVersion: Literal[1] = 1
    ollama: ComponentStatus
    stt: ComponentStatus
    tts: ComponentStatus


class TranscriptMsg(Base):
    type: Literal["transcript"] = "transcript"
    sessionId: str
    turnId: int
    text: str


class TextDeltaMsg(Base):
    type: Literal["text_delta"] = "text_delta"
    sessionId: str
    turnId: int
    text: str


class EmotionMsg(Base):
    type: Literal["emotion"] = "emotion"
    sessionId: str
    turnId: int
    tag: str
    seq: int | None = None  # clause seq it syncs to, None = apply immediately (text mode)


class LlmDoneMsg(Base):
    type: Literal["llm_done"] = "llm_done"
    sessionId: str
    turnId: int


class AudioDoneMsg(Base):
    type: Literal["audio_done"] = "audio_done"
    sessionId: str
    turnId: int


class DoneMsg(Base):
    type: Literal["done"] = "done"
    sessionId: str
    turnId: int
    status: Literal["completed", "cancelled"]


class ErrorMsg(Base):
    type: Literal["error"] = "error"
    sessionId: str | None = None
    turnId: int | None = None
    code: ErrorCode
    message: str


class PingMsg(Base):
    type: Literal["ping"] = "ping"


ServerMessage = Annotated[
    StatusMsg
    | TranscriptMsg
    | TextDeltaMsg
    | EmotionMsg
    | LlmDoneMsg
    | AudioDoneMsg
    | DoneMsg
    | ErrorMsg
    | PingMsg,
    Field(discriminator="type"),
]
