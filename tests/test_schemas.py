"""Unit tests for shared WS and binary audio frame contracts (Doc 06)."""

from __future__ import annotations

import pytest
from pydantic import TypeAdapter, ValidationError

from backend.schemas import (
    HEADER_SIZE,
    MAGIC_TTS_AUDIO,
    MAGIC_UTTERANCE,
    TTS_SAMPLE_RATE,
    UTTERANCE_SAMPLE_RATE,
    ClientMessage,
    ServerMessage,
    decode_audio_frame,
    encode_audio_frame,
)

client_adapter = TypeAdapter(ClientMessage)
server_adapter = TypeAdapter(ServerMessage)


@pytest.mark.parametrize(
    "payload",
    [
        {"type": "hello", "sessionId": "abc-123"},
        {
            "type": "utterance_start",
            "sessionId": "abc-123",
            "turnId": 1,
            "mode": "speech2speech",
            "lastSpeechFrameTs": 1234.5,
        },
        {
            "type": "text_input",
            "sessionId": "abc-123",
            "turnId": 2,
            "text": "Hi Aria!",
            "mode": "text2text",
        },
        {
            "type": "text_input",
            "sessionId": "abc-123",
            "turnId": 3,
            "text": "Say hi",
            "mode": "text2speech",
        },
        {"type": "cancel", "sessionId": "abc-123", "turnId": 0},
        {"type": "audio_ack", "sessionId": "abc-123", "turnId": 0, "seq": 0},
        {"type": "pong"},
    ],
)
def test_valid_client_messages(payload: dict) -> None:
    msg = client_adapter.validate_python(payload)
    assert msg.type == payload["type"]


def test_client_message_forbids_extra_fields() -> None:
    with pytest.raises(ValidationError):
        client_adapter.validate_python({"type": "pong", "extra": True})


def test_client_turn_id_bounds() -> None:
    with pytest.raises(ValidationError):
        client_adapter.validate_python(
            {
                "type": "text_input",
                "sessionId": "abc",
                "turnId": 0,
                "text": "nope",
                "mode": "text2text",
            }
        )


@pytest.mark.parametrize(
    "payload",
    [
        {
            "type": "status",
            "protocolVersion": 1,
            "ollama": "ready",
            "stt": "loading",
            "tts": "error",
        },
        {"type": "transcript", "sessionId": "s", "turnId": 1, "text": "hello"},
        {"type": "text_delta", "sessionId": "s", "turnId": 1, "text": "hi "},
        {"type": "emotion", "sessionId": "s", "turnId": 1, "tag": "happy", "seq": 0},
        {"type": "emotion", "sessionId": "s", "turnId": 1, "tag": "shy", "seq": None},
        {"type": "llm_done", "sessionId": "s", "turnId": 1},
        {"type": "audio_done", "sessionId": "s", "turnId": 1},
        {"type": "done", "sessionId": "s", "turnId": 1, "status": "completed"},
        {"type": "done", "sessionId": "s", "turnId": 1, "status": "cancelled"},
        {
            "type": "error",
            "sessionId": "s",
            "turnId": 1,
            "code": "tts_failed",
            "message": "boom",
        },
        {"type": "ping"},
    ],
)
def test_valid_server_messages(payload: dict) -> None:
    msg = server_adapter.validate_python(payload)
    assert msg.type == payload["type"]


def test_binary_frame_round_trip() -> None:
    pcm = b"\x01\x00\xff\x7f\x00\x80"
    frame = encode_audio_frame(MAGIC_TTS_AUDIO, 42, 7, TTS_SAMPLE_RATE, pcm)
    assert len(frame) == HEADER_SIZE + len(pcm)
    assert HEADER_SIZE == 13
    magic, turn_id, seq, sr, out_pcm = decode_audio_frame(frame)
    assert (magic, turn_id, seq, sr, out_pcm) == (MAGIC_TTS_AUDIO, 42, 7, TTS_SAMPLE_RATE, pcm)

    utt_frame = encode_audio_frame(MAGIC_UTTERANCE, 1, 0, UTTERANCE_SAMPLE_RATE, b"\x00\x00")
    assert decode_audio_frame(utt_frame) == (
        MAGIC_UTTERANCE,
        1,
        0,
        UTTERANCE_SAMPLE_RATE,
        b"\x00\x00",
    )


def test_binary_frame_rejects_short_or_bad_magic() -> None:
    with pytest.raises(ValueError, match="too short"):
        decode_audio_frame(b"\xa2\x00\x00")
    with pytest.raises(ValueError, match="Unknown audio frame magic byte"):
        decode_audio_frame(b"\x99" + b"\x00" * 12)
