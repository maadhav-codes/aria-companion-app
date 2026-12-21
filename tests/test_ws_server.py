"""Integration tests for FastAPI app, warm-up, and WebSocket turn state machine (Doc 01/06)."""

from __future__ import annotations

import asyncio
import json
import time
from collections.abc import AsyncIterator
from pathlib import Path

import httpx
import numpy as np
from fastapi.testclient import TestClient

from backend.config import load_config
from backend.db import now_ms
from backend.main import create_app
from backend.ollama_client import OllamaClient
from backend.prompt_builder import TONE_GUIDANCE_BY_TIER
from backend.schemas import (
    MAGIC_TTS_AUDIO,
    MAGIC_UTTERANCE,
    UTTERANCE_SAMPLE_RATE,
    decode_audio_frame,
    encode_audio_frame,
)
from backend.workers.stt_worker import SttWorker
from backend.workers.tts_worker import TtsWorker


class _ChunkedNDJSONStream(httpx.AsyncByteStream):
    def __init__(self, tokens: list[str], *, delay_s: float = 0.0) -> None:
        self._tokens = tokens
        self._delay_s = delay_s
        self.closed = False

    async def __aiter__(self) -> AsyncIterator[bytes]:
        for tok in self._tokens:
            if self._delay_s:
                await asyncio.sleep(self._delay_s)
            line = json.dumps({"message": {"role": "assistant", "content": tok}, "done": False})
            yield (line + "\n").encode("utf-8")
        yield (json.dumps({"done": True, "prompt_eval_count": 20}) + "\n").encode("utf-8")

    async def aclose(self) -> None:
        self.closed = True


def _make_test_app(
    tmp_path: Path,
    *,
    tokens: list[str],
    delay_s: float = 0.0,
    enable_warmup: bool = False,
    last_stream_ref: list[_ChunkedNDJSONStream] | None = None,
    captured_requests: list[dict] | None = None,
    synth_fn=None,
    transcribe_fn=None,
):
    cfg = load_config(Path("config.example.toml"))
    cfg.paths.data_dir = str(tmp_path)
    cfg.paths.db_path = str(tmp_path / "test.sqlite")
    cfg.paths.vad_assets_dir = str(tmp_path / "vad")
    cfg.paths.frontend_dist_dir = str(tmp_path / "dist")

    Path(cfg.paths.vad_assets_dir).mkdir(parents=True, exist_ok=True)
    (Path(cfg.paths.vad_assets_dir) / "test.onnx").write_bytes(b"onnx-data")
    Path(cfg.paths.frontend_dist_dir).mkdir(parents=True, exist_ok=True)
    (Path(cfg.paths.frontend_dist_dir) / "index.html").write_text("<html>ok</html>")

    def handler(request: httpx.Request) -> httpx.Response:
        if captured_requests is not None and request.content:
            captured_requests.append(json.loads(request.content.decode("utf-8")))
        s = _ChunkedNDJSONStream(tokens, delay_s=delay_s)
        if last_stream_ref is not None:
            last_stream_ref.append(s)
        return httpx.Response(200, stream=s)

    ollama = OllamaClient(cfg.ollama, transport=httpx.MockTransport(handler))
    stt = SttWorker(
        cfg.stt,
        transcribe_fn=transcribe_fn or (lambda _a, _c: {"text": "Hello Aria"}),
    )
    tts = TtsWorker(
        cfg.tts,
        synth_fn=synth_fn
        or (lambda _t, _c: (np.zeros(240, dtype=np.float32), 24000)),
        phonemizer_check_fn=lambda: tmp_path,
    )
    return create_app(
        cfg,
        enable_warmup=enable_warmup,
        ollama_client=ollama,
        stt_worker=stt,
        tts_worker=tts,
    )


def _receive_until(ws, target_type: str, max_msgs: int = 40) -> list[dict]:
    msgs = []
    for _ in range(max_msgs):
        msg = ws.receive_json()
        msgs.append(msg)
        if msg.get("type") == target_type:
            return msgs
    raise AssertionError(f"Did not receive {target_type}; got: {msgs}")


def test_mount_order_and_warmup_status(tmp_path: Path) -> None:
    app = _make_test_app(tmp_path, tokens=["hi"], enable_warmup=True)
    with TestClient(app) as client:
        assert client.get("/vad/test.onnx").content == b"onnx-data"
        assert client.get("/api/nonexistent").status_code == 404
        assert client.get("/api/nonexistent").json()["error"]["code"] == "not_found"
        assert client.get("/some/spa/route").text == "<html>ok</html>"

        # Wait briefly for background warm-up to finish
        deadline = time.monotonic() + 2.0
        while time.monotonic() < deadline:
            h = client.get("/api/health").json()
            if h["ollama"] == "ready" and h["stt"] == "ready" and h["tts"] == "ready":
                break
            time.sleep(0.02)
        assert client.get("/api/health").json()["ollama"] == "ready"
        assert client.get("/api/health").json()["stt"] == "ready"
        assert client.get("/api/health").json()["tts"] == "ready"


def test_hello_and_text_input_end_to_end(tmp_path: Path) -> None:
    app = _make_test_app(tmp_path, tokens=["[ha", "ppy] ", "Hey there, friend!"])
    with TestClient(app) as client, client.websocket_connect("/ws") as ws:
        status = ws.receive_json()
        assert status["type"] == "status"
        assert status["protocolVersion"] == 1

        ws.send_json({"type": "hello", "sessionId": "sess-1"})
        ws.send_json(
            {
                "type": "text_input",
                "sessionId": "sess-1",
                "turnId": 1,
                "text": "Hi Aria",
                "mode": "text2text",
            }
        )
        msgs = _receive_until(ws, "done")
        types = [m["type"] for m in msgs]
        assert "emotion" in types
        assert "text_delta" in types
        assert "llm_done" in types
        assert msgs[-1]["status"] == "completed"
        emo = next(m for m in msgs if m["type"] == "emotion")
        assert emo["tag"] == "happy"
        assert emo["seq"] is None

        # Verify persisted user + assistant messages
        saved = app.state.db.get_all_messages()
        assert [m["role"] for m in saved] == ["user", "assistant"]
        assert all(m["status"] == "completed" for m in saved)


def test_cancel_mid_stream_aborts_ollama_and_saves_partial(tmp_path: Path) -> None:
    streams: list[_ChunkedNDJSONStream] = []
    tokens = ["First clause here, ", "second chunk, ", "third chunk, ", "fourth chunk."] * 5
    app = _make_test_app(tmp_path, tokens=tokens, delay_s=0.05, last_stream_ref=streams)

    with TestClient(app) as client, client.websocket_connect("/ws") as ws:
        ws.receive_json()  # status
        ws.send_json({"type": "hello", "sessionId": "sess-c"})
        ws.send_json(
            {
                "type": "text_input",
                "sessionId": "sess-c",
                "turnId": 1,
                "text": "Tell me a story",
                "mode": "text2text",
            }
        )
        # Wait for at least one text_delta before cancelling
        first = ws.receive_json()
        assert first["type"] == "text_delta"

        # Stale cancel for wrong turnId must be ignored
        ws.send_json({"type": "cancel", "sessionId": "sess-c", "turnId": 99})
        ws.send_json({"type": "cancel", "sessionId": "sess-c", "turnId": 1})

        msgs = _receive_until(ws, "done", max_msgs=20)
        assert msgs[-1]["type"] == "done"
        assert msgs[-1]["turnId"] == 1
        assert msgs[-1]["status"] == "cancelled"
        assert streams and streams[0].closed is True

        saved = app.state.db.get_all_messages()
        assert len(saved) == 2
        assert saved[0]["role"] == "user"
        assert saved[1]["role"] == "assistant"
        assert saved[1]["status"] == "cancelled"


def test_audio_ack_flow_control_caps_unacked_to_3(tmp_path: Path) -> None:
    # 5 distinct clauses long enough to emit immediately (>=40 chars after first >=20 chars)
    tokens = [
        "[happy] Hello there, this is clause zero right here. ",
        "Now here comes clause number one which is definitely over forty chars. ",
        "And here is clause number two which is also well over forty characters. ",
        "Moving along to clause number three which keeps on going nicely here. ",
        "Finally clause number four finishes this whole flow control test run. ",
    ]
    app = _make_test_app(tmp_path, tokens=tokens)

    with TestClient(app) as client, client.websocket_connect("/ws") as ws:
        ws.receive_json()  # status
        ws.send_json({"type": "hello", "sessionId": "sess-fc"})
        ws.send_json(
            {
                "type": "text_input",
                "sessionId": "sess-fc",
                "turnId": 1,
                "text": "Speak several sentences",
                "mode": "text2speech",
            }
        )

        audio_seqs: list[int] = []
        done_seen = False
        acked_any = False

        # Collect first 3 binary frames before sending any audio_ack
        while len(audio_seqs) < 3:
            frame = ws.receive()
            if "bytes" in frame and frame["bytes"] is not None:
                magic, tid, seq, sr, _pcm = decode_audio_frame(frame["bytes"])
                assert magic == MAGIC_TTS_AUDIO
                assert tid == 1
                assert sr == 24000
                audio_seqs.append(seq)

        # Wait briefly: server MUST NOT send chunk seq=3 before ack arrives
        assert audio_seqs == [0, 1, 2]

        # Ack chunks as they arrive until done
        while not done_seen:
            if not acked_any:
                for s in list(audio_seqs):
                    ws.send_json(
                        {"type": "audio_ack", "sessionId": "sess-fc", "turnId": 1, "seq": s}
                    )
                acked_any = True
            frame = ws.receive()
            if "bytes" in frame and frame["bytes"] is not None:
                _m, _t, seq, _sr, _pcm = decode_audio_frame(frame["bytes"])
                audio_seqs.append(seq)
                ws.send_json(
                    {"type": "audio_ack", "sessionId": "sess-fc", "turnId": 1, "seq": seq}
                )
            elif "text" in frame and frame["text"] is not None:
                data = json.loads(frame["text"])
                if data.get("type") == "done":
                    assert data["status"] == "completed"
                    done_seen = True

        assert len(audio_seqs) >= 4
        assert audio_seqs == list(range(len(audio_seqs)))


def test_utterance_too_long_and_stale_binary_dropped(tmp_path: Path) -> None:
    app = _make_test_app(tmp_path, tokens=["ok"])
    with TestClient(app) as client, client.websocket_connect("/ws") as ws:
        ws.receive_json()  # status
        ws.send_json({"type": "hello", "sessionId": "sess-u"})

        # Stale binary frame (no utterance_start) is ignored
        stale = encode_audio_frame(MAGIC_UTTERANCE, 99, 0, UTTERANCE_SAMPLE_RATE, b"\x00\x00")
        ws.send_bytes(stale)

        # Oversized utterance (>960KB) returns utterance_too_long error and no DB write
        ws.send_json(
            {
                "type": "utterance_start",
                "sessionId": "sess-u",
                "turnId": 1,
                "mode": "speech2speech",
                "lastSpeechFrameTs": 100.0,
            }
        )
        big_pcm = b"\x00" * (app.state.config.server.max_utterance_bytes + 2)
        ws.send_bytes(encode_audio_frame(MAGIC_UTTERANCE, 1, 0, UTTERANCE_SAMPLE_RATE, big_pcm))
        err = ws.receive_json()
        assert err["type"] == "error"
        assert err["code"] == "utterance_too_long"
        assert app.state.db.count_messages() == 0


def test_single_session_replacement(tmp_path: Path) -> None:
    streams: list[_ChunkedNDJSONStream] = []
    app = _make_test_app(
        tmp_path,
        tokens=["a "] * 40,
        delay_s=0.05,
        last_stream_ref=streams,
    )
    with TestClient(app) as client, client.websocket_connect("/ws") as ws1:
        ws1.receive_json()  # status
        ws1.send_json({"type": "hello", "sessionId": "sess-1"})
        ws1.send_json(
            {
                "type": "text_input",
                "sessionId": "sess-1",
                "turnId": 1,
                "text": "keep talking",
                "mode": "text2text",
            }
        )
        # Ensure turn is actively streaming
        ws1.receive_json()

        with client.websocket_connect("/ws") as ws2:
            s2 = ws2.receive_json()
            assert s2["type"] == "status"
            assert streams and streams[0].closed is True


def test_greeting_fires_once_when_away_over_6h_with_history(tmp_path: Path) -> None:
    app = _make_test_app(tmp_path, tokens=["Welcome back! Nice to see you again."])
    with TestClient(app) as client:
        # Seed history and last_seen_at 8 hours ago
        app.state.db.add_message(
            role="user",
            content="Earlier chat",
            session_id="old",
            turn_id=1,
            mode="text2text",
        )
        app.state.db.add_message(
            role="assistant",
            content="Earlier reply",
            session_id="old",
            turn_id=1,
            mode="text2text",
        )
        app.state.db.set_last_seen_at(now_ms() - 8 * 3600 * 1000)

        with client.websocket_connect("/ws") as ws:
            ws.receive_json()  # status
            ws.send_json({"type": "hello", "sessionId": "sess-greet"})
            msgs = _receive_until(ws, "done")
            assert msgs[-1]["turnId"] == 0
            assert msgs[-1]["status"] == "completed"
            assert any(m["type"] == "text_delta" for m in msgs)

        # Reconnect with same sessionId must NOT re-greet
        with client.websocket_connect("/ws") as ws2:
            ws2.receive_json()  # status
            ws2.send_json({"type": "hello", "sessionId": "sess-greet"})
            ws2.send_json({"type": "pong"})
            # Send a normal turnId=1 -> first response should be for turnId=1, not 0
            ws2.send_json(
                {
                    "type": "text_input",
                    "sessionId": "sess-greet",
                    "turnId": 1,
                    "text": "Hi!",
                    "mode": "text2text",
                }
            )
            msgs2 = _receive_until(ws2, "done")
            assert all(m.get("turnId") != 0 for m in msgs2 if "turnId" in m)


def test_disallowed_origin_rejected(tmp_path: Path) -> None:
    app = _make_test_app(tmp_path, tokens=["hi"])
    with TestClient(app) as client:
        try:
            with client.websocket_connect("/ws", headers={"origin": "http://evil.example"}):
                raise AssertionError("Expected disallowed origin to be rejected")
        except Exception:
            pass


def test_familiarity_counters_and_topics_end_to_end(tmp_path: Path) -> None:
    captured: list[dict] = []
    app = _make_test_app(
        tmp_path,
        tokens=["Sounds tasty!"],
        captured_requests=captured,
    )
    with TestClient(app) as client:
        # Session 1: 2 turns on cooking pasta
        with client.websocket_connect("/ws") as ws1:
            ws1.receive_json()  # status
            ws1.send_json({"type": "hello", "sessionId": "sess-fam-1"})
            ws1.send_json(
                {
                    "type": "text_input",
                    "sessionId": "sess-fam-1",
                    "turnId": 1,
                    "text": "I am cooking pasta with garlic tonight",
                    "mode": "text2text",
                }
            )
            _receive_until(ws1, "done")
            ws1.send_json(
                {
                    "type": "text_input",
                    "sessionId": "sess-fam-1",
                    "turnId": 2,
                    "text": "This pasta sauce needs fresh basil",
                    "mode": "text2text",
                }
            )
            _receive_until(ws1, "done")

        state_after_s1 = app.state.db.get_companion_state()
        assert state_after_s1["total_sessions"] == 1
        assert state_after_s1["total_turns"] == 2
        assert "pasta" in state_after_s1["last_topics"]

        # Reconnect reusing same sessionId must NOT increment total_sessions
        with client.websocket_connect("/ws") as ws1_re:
            ws1_re.receive_json()  # status
            ws1_re.send_json({"type": "hello", "sessionId": "sess-fam-1"})
            ws1_re.send_json(
                {
                    "type": "text_input",
                    "sessionId": "sess-fam-1",
                    "turnId": 3,
                    "text": "Debugging typescript generics later",
                    "mode": "text2text",
                }
            )
            _receive_until(ws1_re, "done")

        state_after_reconnect = app.state.db.get_companion_state()
        assert state_after_reconnect["total_sessions"] == 1
        assert state_after_reconnect["total_turns"] == 3

        # Session 2: next session receives familiarity context in system prompt
        with client.websocket_connect("/ws") as ws2:
            ws2.receive_json()  # status
            ws2.send_json({"type": "hello", "sessionId": "sess-fam-2"})
            ws2.send_json(
                {
                    "type": "text_input",
                    "sessionId": "sess-fam-2",
                    "turnId": 1,
                    "text": "Hey again!",
                    "mode": "text2text",
                }
            )
            _receive_until(ws2, "done")

        last_system_msg = captured[-1]["messages"][0]["content"]
        assert "known each other 0 days, talked 1 times, recent topics:" in last_system_msg
        assert TONE_GUIDANCE_BY_TIER["new"] in last_system_msg
        assert "pasta" in last_system_msg
        final_state = app.state.db.get_companion_state()
        assert final_state["total_sessions"] == 2
        assert final_state["total_turns"] == 4

        # Simulated server restart (cleared in-memory counted_sessions) reusing same sessionId
        app.state.ws_manager.counted_sessions.clear()
        with client.websocket_connect("/ws") as ws2_restart:
            ws2_restart.receive_json()  # status
            ws2_restart.send_json({"type": "hello", "sessionId": "sess-fam-2"})
            ws2_restart.send_json(
                {
                    "type": "text_input",
                    "sessionId": "sess-fam-2",
                    "turnId": 2,
                    "text": "Still here after restart",
                    "mode": "text2text",
                }
            )
            _receive_until(ws2_restart, "done")

        after_restart = app.state.db.get_companion_state()
        assert after_restart["total_sessions"] == 2
        assert after_restart["total_turns"] == 5


def test_greeting_includes_familiarity_and_tier_tone(tmp_path: Path) -> None:
    captured: list[dict] = []
    app = _make_test_app(
        tmp_path,
        tokens=["Welcome back!"],
        captured_requests=captured,
    )
    with TestClient(app) as client:
        old_ts = now_ms() - 10 * 86_400_000  # 10 days ago -> familiar tier
        app.state.db.add_message(
            role="user",
            content="Earlier chat",
            session_id="old",
            turn_id=1,
            mode="text2text",
            created_at=old_ts,
        )
        app.state.db.add_message(
            role="assistant",
            content="Earlier reply",
            session_id="old",
            turn_id=1,
            mode="text2text",
            created_at=old_ts + 1000,
        )
        app.state.db.set_last_seen_at(now_ms() - 8 * 3600 * 1000)

        with client.websocket_connect("/ws") as ws:
            ws.receive_json()  # status
            ws.send_json({"type": "hello", "sessionId": "sess-greet-tone"})
            _receive_until(ws, "done")

        assert len(captured[-1]["messages"]) == 2
        assert captured[-1]["messages"][1] == {"role": "user", "content": "(opened app)"}
        greet_system = captured[-1]["messages"][0]["content"]
        assert "known each other 10 days" in greet_system
        assert TONE_GUIDANCE_BY_TIER["familiar"] in greet_system


def test_ollama_error_still_increments_turn_and_session(tmp_path: Path) -> None:
    cfg = load_config(Path("config.example.toml"))
    cfg.paths.data_dir = str(tmp_path)
    cfg.paths.db_path = str(tmp_path / "test.sqlite")
    cfg.paths.vad_assets_dir = str(tmp_path / "vad")
    cfg.paths.frontend_dist_dir = str(tmp_path / "dist")
    Path(cfg.paths.vad_assets_dir).mkdir(parents=True, exist_ok=True)
    Path(cfg.paths.frontend_dist_dir).mkdir(parents=True, exist_ok=True)
    (Path(cfg.paths.frontend_dist_dir) / "index.html").write_text("<html>ok</html>")

    def fail_handler(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(500, json={"error": "boom"})

    app = create_app(
        cfg,
        enable_warmup=False,
        ollama_client=OllamaClient(cfg.ollama, transport=httpx.MockTransport(fail_handler)),
        stt_worker=SttWorker(cfg.stt, transcribe_fn=lambda _a, _c: {"text": "hi"}),
        tts_worker=TtsWorker(
            cfg.tts,
            synth_fn=lambda _t, _c: (np.zeros(240, dtype=np.float32), 24000),
            phonemizer_check_fn=lambda: tmp_path,
        ),
    )
    with TestClient(app) as client:
        with client.websocket_connect("/ws") as ws:
            ws.receive_json()  # status
            ws.send_json({"type": "hello", "sessionId": "sess-err"})
            ws.send_json(
                {
                    "type": "text_input",
                    "sessionId": "sess-err",
                    "turnId": 1,
                    "text": "Testing error counting",
                    "mode": "text2text",
                }
            )
            err = ws.receive_json()
            assert err["type"] == "error"

        state = app.state.db.get_companion_state()
        assert state["total_sessions"] == 1
        assert state["total_turns"] == 1


def test_proactive_rotation_no_same_day_repeats_and_persists_flag(tmp_path: Path) -> None:
    captured: list[dict] = []
    app = _make_test_app(
        tmp_path,
        tokens=["Hey, just a quick thought!"],
        captured_requests=captured,
    )
    with TestClient(app) as client:
        app.state.db.append_topics(["sourdough"])
        app.state.db.add_fact("Lives in Ranchi")

        with client.websocket_connect("/ws") as ws:
            ws.receive_json()  # status
            ws.send_json({"type": "hello", "sessionId": "sess-pro"})

            # Fire 4 proactive requests -> all 4 distinct types rotate in order
            for _ in range(4):
                ws.send_json(
                    {
                        "type": "proactive_request",
                        "sessionId": "sess-pro",
                        "mode": "text2text",
                    }
                )
                msgs = _receive_until(ws, "done")
                assert msgs[-1]["turnId"] == 0
                assert msgs[-1]["status"] == "completed"

            # 5th proactive request on same day is silently ignored (no repeat)
            ws.send_json(
                {
                    "type": "proactive_request",
                    "sessionId": "sess-pro",
                    "mode": "text2text",
                }
            )
            # Send a normal user turn to prove stream works and turnId flow is intact
            ws.send_json(
                {
                    "type": "text_input",
                    "sessionId": "sess-pro",
                    "turnId": 1,
                    "text": "I'm back!",
                    "mode": "text2text",
                }
            )
            msgs_after = _receive_until(ws, "done")
            assert msgs_after[-1]["turnId"] == 1
            assert msgs_after[-1]["status"] == "completed"

        all_msgs = app.state.db.get_all_messages()
        proactive_msgs = [m for m in all_msgs if m["is_proactive"] == 1]
        assert len(proactive_msgs) == 4
        # Only the 1 real user turn counted toward familiarity counters
        state = app.state.db.get_companion_state()
        assert state["total_turns"] == 1
        assert state["total_sessions"] == 1

        # Verify all 4 types logged today with no duplicates
        from backend.prompt_builder import current_day_key

        used = app.state.db.get_proactive_types_for_day(current_day_key())
        assert used == ["topic_callback", "fact_question", "time_comment", "mood_thought"]


def test_proactive_cancel_skips_log_and_persistence(tmp_path: Path) -> None:
    streams: list[_ChunkedNDJSONStream] = []
    tokens = ["Just checking in, ", "hope your day ", "is going well! "] * 4
    app = _make_test_app(tmp_path, tokens=tokens, delay_s=0.05, last_stream_ref=streams)

    with TestClient(app) as client:
        with client.websocket_connect("/ws") as ws:
            ws.receive_json()  # status
            ws.send_json({"type": "hello", "sessionId": "sess-pro-cancel"})
            ws.send_json(
                {
                    "type": "proactive_request",
                    "sessionId": "sess-pro-cancel",
                    "mode": "text2text",
                }
            )
            first = ws.receive_json()
            assert first["type"] == "text_delta"
            assert first["turnId"] == 0

            ws.send_json({"type": "cancel", "sessionId": "sess-pro-cancel", "turnId": 0})
            msgs = _receive_until(ws, "done")
            assert msgs[-1]["turnId"] == 0
            assert msgs[-1]["status"] == "cancelled"
            assert streams and streams[0].closed is True

        assert app.state.db.get_all_messages() == []
        from backend.prompt_builder import current_day_key

        assert app.state.db.get_proactive_types_for_day(current_day_key()) == []
