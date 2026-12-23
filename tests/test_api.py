"""Tests for REST API endpoints, validation limits, and unified error shape (Doc 06)."""

from __future__ import annotations

from pathlib import Path

from fastapi import FastAPI
from fastapi.testclient import TestClient

from backend.config import load_config
from backend.db import Database
from backend.routes.api import register_exception_handlers, router


def _make_client(tmp_path: Path) -> tuple[TestClient, Database]:
    cfg = load_config(Path("config.example.toml"))
    db = Database(tmp_path / "test.sqlite")
    db.connect()
    app = FastAPI()
    app.state.config = cfg
    app.state.db = db
    app.state.health = {
        "ollama": "ready",
        "stt": "loading",
        "tts": "error",
        "detail": {"ollama": None, "stt": None, "tts": "phonemizer data missing"},
    }
    register_exception_handlers(app)
    app.include_router(router)
    return TestClient(app), db


def test_health_endpoint(tmp_path: Path) -> None:
    client, db = _make_client(tmp_path)
    try:
        res = client.get("/api/health")
        assert res.status_code == 200
        assert res.json() == {
            "ollama": "ready",
            "stt": "loading",
            "tts": "error",
            "detail": {"ollama": None, "stt": None, "tts": "phonemizer data missing"},
        }
    finally:
        db.close()


def test_facts_crud_limits_and_errors(tmp_path: Path) -> None:
    client, db = _make_client(tmp_path)
    try:
        # Empty list
        r = client.get("/api/facts")
        assert r.status_code == 200
        assert r.json() == {"facts": [], "token_usage": 0, "token_budget": 350}

        # Create fact
        r = client.post("/api/facts", json={"fact": "Lives in Ranchi"})
        assert r.status_code == 201
        created = r.json()
        assert created["fact"] == "Lives in Ranchi"
        fid = created["id"]

        # Token usage updated
        r = client.get("/api/facts")
        assert r.json()["token_usage"] > 0

        # Update fact
        r = client.put(f"/api/facts/{fid}", json={"fact": "Lives in India", "sort_order": 2})
        assert r.status_code == 200
        assert r.json()["fact"] == "Lives in India"
        assert r.json()["sort_order"] == 2

        # Validation error shape (too long)
        r = client.post("/api/facts", json={"fact": "x" * 201})
        assert r.status_code == 422
        assert r.json()["error"]["code"] == "validation_error"

        # Validation error shape (empty / whitespace)
        r = client.post("/api/facts", json={"fact": "   "})
        assert r.status_code == 422
        assert r.json()["error"]["code"] == "validation_error"

        # Validation error shape (extra field)
        r = client.post("/api/facts", json={"fact": "ok", "nope": 1})
        assert r.status_code == 422
        assert r.json()["error"]["code"] == "validation_error"

        # 404 shape
        r = client.put("/api/facts/9999", json={"fact": "x", "sort_order": 0})
        assert r.status_code == 404
        assert r.json()["error"]["code"] == "not_found"

        # Max 50 facts limit
        for i in range(49):
            assert client.post("/api/facts", json={"fact": f"fact {i}"}).status_code == 201
        r = client.post("/api/facts", json={"fact": "one too many"})
        assert r.status_code == 409
        assert r.json()["error"]["code"] == "limit_reached"

        # Delete one
        assert client.delete(f"/api/facts/{fid}").status_code == 204
        assert client.delete(f"/api/facts/{fid}").status_code == 404

        # Clear facts
        assert client.delete("/api/facts").status_code == 204
        assert client.get("/api/facts").json()["facts"] == []
    finally:
        db.close()


def test_messages_clear_and_export(tmp_path: Path) -> None:
    client, db = _make_client(tmp_path)
    try:
        db.add_message(role="user", content="hi", mode="text2text", session_id="s", turn_id=1)
        db.add_fact("Likes jazz")
        db.increment_session()
        db.increment_turn()
        db.append_topics(["jazz", "coffee"])

        res = client.get("/api/export")
        assert res.status_code == 200
        data = res.json()
        assert len(data["messages"]) == 1
        assert len(data["facts"]) == 1
        assert data["companion_state"]["total_sessions"] == 1
        assert data["companion_state"]["total_turns"] == 1
        assert data["companion_state"]["last_topics"] == ["jazz", "coffee"]
        assert isinstance(data["exported_at"], int)

        # Clear history keeps facts and companion_state
        assert client.delete("/api/messages").status_code == 204
        res2 = client.get("/api/export")
        assert res2.json()["messages"] == []
        assert len(res2.json()["facts"]) == 1
        assert res2.json()["companion_state"]["total_sessions"] == 1
        assert res2.json()["companion_state"]["total_turns"] == 1
        assert res2.json()["companion_state"]["last_topics"] == ["jazz", "coffee"]
    finally:
        db.close()


def test_proactive_settings_endpoint(tmp_path: Path) -> None:
    client, db = _make_client(tmp_path)
    try:
        r = client.get("/api/proactive")
        assert r.status_code == 200
        body = r.json()
        assert body["enabled"] is True
        assert body["idle_timeout_minutes"] == 10.0
        assert body["used_today"] == []
    finally:
        db.close()


def test_summaries_endpoint_and_export(tmp_path: Path) -> None:
    client, db = _make_client(tmp_path)
    try:
        db.upsert_session_summary("sess-1", "Planned Friday's presentation.")
        r = client.get("/api/summaries")
        assert r.status_code == 200
        assert len(r.json()["summaries"]) == 1
        assert r.json()["summaries"][0]["summary"] == "Planned Friday's presentation."

        exp = client.get("/api/export").json()
        assert len(exp["session_summaries"]) == 1
    finally:
        db.close()


def test_settings_get_put_and_validation(tmp_path: Path) -> None:
    client, db = _make_client(tmp_path)
    try:
        r = client.get("/api/settings")
        assert r.status_code == 200
        initial = r.json()
        assert initial["companion_name"] == "Aria"
        assert initial["user_name"] == "Friend"
        assert initial["tts_voice"] == "af_heart"
        assert initial["scene_override"] == "auto"
        assert any(v["id"] == "af_heart" for v in initial["available_voices"])
        assert initial["avatar_model_url"] == client.app.state.config.avatar.model_url
        assert any(m["url"] == initial["avatar_model_url"] for m in initial["available_models"])

        # Update persona, voice, scene, and avatar model
        chosen_model = initial["available_models"][-1]["url"]
        payload = {
            "companion_name": "Luna",
            "user_name": "Mayur",
            "personality_traits": "calm, cozy, empathetic, unhurried, gentle",
            "tts_voice": "bf_emma",
            "scene_override": "night",
            "avatar_model_url": chosen_model,
        }
        r = client.put("/api/settings", json=payload)
        assert r.status_code == 200
        updated = r.json()
        assert updated["companion_name"] == "Luna"
        assert updated["user_name"] == "Mayur"
        assert updated["tts_voice"] == "bf_emma"
        assert updated["scene_override"] == "night"
        assert updated["avatar_model_url"] == chosen_model

        # Persisted in SQLite and applied live to app.state.config
        cfg = client.app.state.config
        assert cfg.persona.companion_name == "Luna"
        assert cfg.persona.user_name == "Mayur"
        assert cfg.tts.voice == "bf_emma"
        assert cfg.avatar.model_url == chosen_model
        assert db.get_settings_overrides()["scene_override"] == "night"
        assert db.get_settings_overrides()["avatar_model_url"] == chosen_model

        # Validation: unknown avatar model URL
        bad_model = {**payload, "avatar_model_url": "/live2d/DoesNotExist/model.model3.json"}
        r = client.put("/api/settings", json=bad_model)
        assert r.status_code == 422
        assert r.json()["error"]["code"] == "validation_error"

        # Validation: unsupported voice
        bad_voice = {**payload, "tts_voice": "nonexistent_voice"}
        r = client.put("/api/settings", json=bad_voice)
        assert r.status_code == 422
        assert r.json()["error"]["code"] == "validation_error"

        # Validation: invalid scene override
        bad_scene = {**payload, "scene_override": "midnight_party"}
        r = client.put("/api/settings", json=bad_scene)
        assert r.status_code == 422
        assert r.json()["error"]["code"] == "validation_error"

        # Validation: whitespace-only name
        bad_name = {**payload, "companion_name": "   "}
        r = client.put("/api/settings", json=bad_name)
        assert r.status_code == 422
        assert r.json()["error"]["code"] == "validation_error"
    finally:
        db.close()
