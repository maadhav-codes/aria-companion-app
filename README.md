# Aria Companion App

**Aria** is a private, local-first 2D AI companion that runs right on your Mac. You can chat by typing or talking out loud, and she responds with expressive animations, real-time lip-sync, and a natural voice — all **offline on your own machine**, with no cloud accounts, no subscriptions, and no data leaving your computer.

> **New here?** Start with [What Aria Can Do](#what-aria-can-do) and [Quick Setup](#quick-setup).  
> **Building or modifying?** Jump to [For Developers](#for-developers).

---

## What Aria Can Do

- **3 Ways to Chat**
  - **Text-to-Text** — Fast written chat with live facial expressions.
  - **Text-to-Speech** — You type; Aria replies out loud with lip-sync.
  - **Speech-to-Speech** — Talk naturally hands-free (with automatic voice detection and instant interruption/barge-in) or use **Push-to-Talk**. *(Use headphones for hands-free voice chat so Aria doesn't hear herself.)*
- **Expressive 2D Avatar** — Powered by Live2D (with the official free **Hiyori** sample model). Aria reacts to emotions (`happy`, `sad`, `thoughtful`, `surprised`, `shy`, `neutral`), blinks naturally, responds to taps, gets sleepy late at night, and follows along with your voice using soft audio reactions (*"mmhm"*, *"hmm..."*, soft laughs).
- **Dynamic Time-of-Day Scenes** — Backgrounds and mood automatically shift between **morning**, **afternoon**, **evening**, and **night** (or pick your favorite scene manually in settings).
- **Personal Memory** — Aria remembers key facts you add (and automatically tracks session summaries and recent topics), and greets you when you return after being away.
- **Customizable Persona & Voice** — Change Aria's name, your name, her personality traits, and choose from multiple **Kokoro** English voices (US & UK) right in the app.
- **Optional Proactive Check-Ins** — When enabled, Aria can gently check in after you've been idle for a while.
- **Private & Local-Only** — All conversations, facts, and settings stay in a local SQLite database on your Mac (`data/companion.sqlite`). You can export or clear your data anytime.

---

## What You Need

| Requirement | Notes |
| :--- | :--- |
| **Apple Silicon Mac** (`arm64`) | Built for M-series Macs (tested target: M3, 16 GB unified memory). Intel/Rosetta Python is not supported. |
| **Google Chrome** | Recommended browser for best microphone and Web Audio support. |
| **[Ollama](https://ollama.com/)** | Runs the local AI brain (`qwen2.5:3b` by default) on your Mac. |
| **Python 3.12 + `uv`** | Runs the local backend server, speech-to-text, and text-to-speech. |
| **Node.js + `pnpm`** | Builds the web interface (Node version pinned in [.nvmrc](.nvmrc)). |

---

## Quick Setup

### 1. Install and start Ollama

Download [Ollama](https://ollama.com/), open it, and pull the default chat model:

```bash
ollama pull qwen2.5:3b
```

Make sure Ollama stays running in the background while you use Aria (it listens on `http://127.0.0.1:11434`).

### 2. Create your config file

`config.toml` holds your local settings and is ignored by git. Copy the template:

```bash
cp config.example.toml config.toml
```

### 3. Install backend dependencies (Python 3.12 `arm64`)

```bash
uv sync --python 3.12
```

*Note:* `kokoro-onnx` automatically installs `espeakng-loader` with bundled pronunciation data — no extra system install needed.

### 4. Build the frontend

```bash
pnpm --dir frontend install
pnpm --dir frontend build
```

Voice-detection assets (Silero VAD / ONNX Runtime) are already self-hosted in `frontend/public/vad/` so nothing is fetched from a CDN at runtime.

### 5. Download Live2D avatar assets

Live2D assets are proprietary and not included in this repository (`frontend/public/live2d/` is gitignored). Download these two free official files manually:

1. **Live2D Cubism Core** — Download the [Live2D Cubism SDK for Web](https://www.live2d.com/en/sdk/download/web/) and locate `Core/live2dcubismcore.min.js`.
2. **Hiyori Sample Model** — Download the free **Hiyori** model from the [Live2D Sample Data page](https://www.live2d.com/en/learn/sample/) and unzip its `runtime` folder (containing `.model3.json`, `.moc3`, textures, physics, motions, and expressions).

Then run the helper script to copy them into place and verify:

```bash
chmod +x scripts/setup-live2d.sh
./scripts/setup-live2d.sh /path/to/live2dcubismcore.min.js /path/to/Hiyori
```

*(If you copy them manually into `frontend/public/live2d/live2dcubismcore.min.js` and `frontend/public/live2d/Hiyori/`, run `./scripts/setup-live2d.sh` with no arguments to verify.)*

### 6. Download Kokoro voice model files

Place the Kokoro ONNX model and voices bundle inside `data/models/` (matching `[tts]` in `config.toml`):

- `data/models/kokoro-v1.0.onnx`
- `data/models/voices-v1.0.bin`

### 7. Launch Aria

```bash
uv run python -m backend.main
```

Open **<http://127.0.0.1:3000>** in Chrome.

Wait a few seconds for the status badges (Ollama, STT, TTS) to turn ready — Aria warms up all models automatically in the background without blocking startup.

---

## Everyday Tips

- **Microphone permission**: Chrome allows mic access on `http://127.0.0.1:3000` (it treats localhost as secure).
- **Audio unlock**: Click anywhere or press a button to enable audio playback before switching to voice modes.
- **Echo-free voice chat**: Wear headphones when using hands-free **Speech-to-Speech** mode.
- **Interrupt anytime**: Just start speaking (or hit send) while Aria is talking and she'll stop right away.
- **Manage memory & settings**: Open the drawer in the UI to edit facts Aria remembers, switch her voice or name, toggle proactive check-ins, or override the time-of-day scene.
- **Your data**: Export or clear messages and facts via the UI or REST API at any time.

---

## For Developers

### How It Works

Aria uses a **single-origin architecture** bound strictly to `127.0.0.1:3000` (never LAN-exposed):

```text
Chrome (http://127.0.0.1:3000)
    React + TypeScript + Tailwind + PixiJS/Live2D + Silero VAD
        ├── HTTP /api/*   → FastAPI REST API (health, facts, settings, summaries, export)
        ├── WebSocket /ws → Binary audio frames + JSON turn/status events
        ├── Static /vad/* → Self-hosted Silero VAD / ONNX Runtime assets
        └── Static /*     → Built React SPA (frontend/dist)

    Python 3.12 + FastAPI (uvicorn, workers=1)
        ├── OllamaClient   → Streams LLM replies from 127.0.0.1:11434
        ├── SttWorker      → Local transcription with mlx-whisper
        ├── TtsWorker      → Local synthesis with kokoro-onnx (24 kHz PCM)
        ├── PromptBuilder  → Token-budgeted prompt assembly
        ├── Memory/Topics  → Fact & topic extraction + session summaries
        └── Database       → SQLite (WAL mode) with migrations
```

The browser handles **UI, Live2D rendering, mic capture, Silero VAD, audio playback, and RMS lip-sync**. Everything heavy (LLM, STT, TTS, memory, chunking, and emotion-tag parsing) runs server-side in Python.

### Project Structure

```text
aria-companion-app/
├── backend/                  # FastAPI server, workers, DB, prompts, WebSocket handler
│   ├── main.py               # Entry point & app factory (mount order: /ws, /api, /vad, /*)
│   ├── config.py             # TOML config loader & Pydantic models
│   ├── db.py                 # SQLite wrapper + migrations (backend/migrations/)
│   ├── ollama_client.py      # Async streaming Ollama client
│   ├── prompt_builder.py     # Token-budgeted system/fact/history prompt assembly
│   ├── parser.py             # Streaming emotion tag parser & clause chunker
│   ├── memory_extractor.py   # Extracts memorable facts from conversations
│   ├── topic_extractor.py    # Tracks conversation topics
│   ├── ws_handler.py         # WebSocket session, turn lifecycle, audio flow control
│   ├── routes/api.py         # REST endpoints (/api/health, /facts, /settings, /export, ...)
│   └── workers/              # stt_worker.py (mlx-whisper), tts_worker.py (kokoro-onnx)
├── frontend/                 # React 18 + Vite + TypeScript + Tailwind v4 + PixiJS/Live2D
│   ├── public/
│   │   ├── audio/backchannel/ # Pre-generated short voice reaction WAVs + manifest.json
│   │   ├── live2d/           # Gitignored Live2D Core & Hiyori model assets
│   │   ├── scenes/           # morning/afternoon/evening/night SVG backgrounds
│   │   └── vad/              # Self-hosted Silero VAD & ONNX Runtime files
│   └── src/
│       ├── audio/            # AudioPlayer, BackchannelPlayer, PttRecorder, VadController
│       ├── avatar/           # Live2D controller, idle life, parameter map, tap reactions
│       ├── components/       # AvatarCanvas, ChatPanel, FactsDrawer, StatusBadges
│       └── lib/              # Binary audio frame codec, WS client, time-of-day helpers
├── scripts/
│   ├── setup-live2d.sh       # Copies & verifies proprietary Live2D assets
│   └── generate_backchannels.py # Pre-generates voice backchannel WAV clips
├── tests/                    # Backend pytest suite
├── data/                     # Local SQLite DB & model weights (gitignored)
└── config.example.toml       # Full configuration template
```

### Configuration

Copy [config.example.toml](config.example.toml) to `config.toml` to tune:

- **`[server]`** — host/port, heartbeat intervals, utterance size limits.
- **`[persona]`** — default companion name, user name, traits, allowed emotions, greeting threshold.
- **`[ollama]`** — model (`qwen2.5:3b`), context window (`4096`), temperature, token limits (`num_predict_voice`, `num_predict_text`). *(For thinking models like Qwen3/3.5, set `think = false`.)*
- **`[prompt_budget]`** — token budgets for system prompt, facts, and conversation history.
- **`[stt]` / `[tts]` / `[chunker]` / `[vad]`** — Whisper repo, Kokoro model/voice/speed, clause chunking, and Silero VAD thresholds.
- **`[avatar]`** — Live2D model URL, DPR cap, emotion timing, and RMS lip-sync tuning.
- **`[proactive]`** — enable/disable idle check-ins and timeout duration.

*Note:* Persona, voice, and scene changes saved through the app UI are persisted in SQLite and applied live on top of `config.toml`.

### Regenerating Voice Backchannel Clips

If you change `tts.voice` in `config.toml`, regenerate the short reaction clips (`mm`, `hmm`, `soft_laugh`, `sigh`) so they match your chosen voice:

```bash
uv run python scripts/generate_backchannels.py
pnpm --dir frontend build
```

Aria will log a startup warning if the manifest voice doesn't match your configured voice.

### Development & Testing

**Backend:**

```bash
# Run tests
uv run pytest

# Lint
uv run ruff check .
```

**Frontend:**

```bash
# Dev server (with hot reload)
pnpm --dir frontend dev

# Typecheck & production build
pnpm --dir frontend build

# Run unit tests (Vitest)
pnpm --dir frontend test

# Lint & format
pnpm --dir frontend lint
pnpm --dir frontend format
```

### REST API Overview

All endpoints live under `http://127.0.0.1:3000/api`:

| Endpoint | Description |
| :--- | :--- |
| `GET /api/health` | Status of `ollama`, `stt`, and `tts` (`loading`, `ready`, `error`) |
| `GET/POST /api/facts` | List or add remembered facts (with token usage & budget) |
| `PUT/DELETE /api/facts/{id}` | Edit or remove a specific fact |
| `DELETE /api/facts` | Clear all facts |
| `DELETE /api/messages` | Clear chat history |
| `GET/PUT /api/settings` | Read or update persona, voice, and scene override |
| `GET /api/proactive` | Proactive check-in configuration and daily usage |
| `GET /api/summaries` | Recent session summaries |
| `GET /api/export` | Export all messages, facts, state, and summaries as JSON |

---

## Troubleshooting

- **"Unsupported architecture" error**: Make sure your terminal and Python installed by `uv` are native `arm64` (Apple Silicon), not running under Rosetta.
- **Ollama shows `error` in status badges**: Verify Ollama is running (`ollama list` should work) and that you've pulled the model listed in `config.toml` (`qwen2.5:3b` by default).
- **Avatar doesn't appear**: Re-run `./scripts/setup-live2d.sh` to verify both `live2dcubismcore.min.js` and `Hiyori/*.model3.json` are in `frontend/public/live2d/`, then rebuild the frontend (`pnpm --dir frontend build`).
- **No voice output**: Check that `data/models/kokoro-v1.0.onnx` and `data/models/voices-v1.0.bin` exist, and make sure you clicked in the browser to unlock audio.
- **Echo or Aria interrupting herself**: Switch to headphones when using hands-free Speech-to-Speech, or switch to **Push-to-Talk**.
