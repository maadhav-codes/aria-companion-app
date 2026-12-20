# Aria Companion App

Local-first 2D AI companion running on Apple Silicon (M3, 16 GB unified memory). See [docs/README.md](docs/README.md) for the full specification and [docs/08-BUILD-ROADMAP.md](docs/08-BUILD-ROADMAP.md) for the build checklist.

## Prerequisites

- Apple Silicon Mac (`arm64`)
- Python 3.12 via `uv`
- Node.js (see `.nvmrc`) and `pnpm`
- [Ollama](https://ollama.com/) running locally on `127.0.0.1:11434` (`ollama pull qwen2.5:3b`)

## Setup

### 1. Config

`config.toml` is gitignored. Copy from the example if needed:

```bash
cp config.example.toml config.toml
```

### 2. Backend (Python 3.12 `arm64`)

```bash
uv sync --python 3.12
```

Note: `kokoro-onnx` installs `espeakng-loader` automatically, which provides bundled `espeak-ng-data`.

### 3. Frontend (React + Vite + Tailwind + Silero VAD)

```bash
pnpm --dir frontend install
pnpm --dir frontend build
```

Self-hosted Silero VAD / ONNX Runtime assets live in `frontend/public/vad/` (no CDN fetches at runtime).

### 4. Live2D Assets (Required before Phase 5)

Live2D SDK assets are proprietary and gitignored (`frontend/public/live2d/`). Download them manually:

1. **Live2D Cubism Core**: Download the Live2D Cubism SDK for Web from <https://www.live2d.com/en/sdk/download/web/> and copy `Core/live2dcubismcore.min.js` to `frontend/public/live2d/live2dcubismcore.min.js`.
2. **Hiyori Sample Model**: Download the official free **Hiyori** sample from <https://www.live2d.com/en/learn/sample/> and extract its `runtime` folder (containing `Hiyori.model3.json`, `.moc3`, textures, physics, motions, expressions) to `frontend/public/live2d/Hiyori/`.

You can also pass paths to the helper script and verify they are in place:

```bash
chmod +x scripts/setup-live2d.sh
    /path/to/live2dcubismcore.min.js /path/to/Hiyori
```
