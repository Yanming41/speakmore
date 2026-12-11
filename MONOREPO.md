# SpeakMore 3-Platform Monorepo (Desktop + Android + RTX 3080 Engine)

A unified, self-hosted, privacy-first streaming voice input & cross-platform Rime dictionary ecosystem across **macOS**, **Windows**, **Android**, and an **Ubuntu RTX 3080** inference/sync node.

## Architecture Overview

```text
  macOS (Electron + Swift Pill + Squirrel Rime)  ──┐
  Windows (Electron + key-helper + Weasel Rime)  ──┼──► Ubuntu RTX 3080 Core Engine
  Android (Trime IME + 14-Key + Streaming Voice) ──┘      ├─ :8797 Dual-Stream ASR + Local S2W
                                                          │    • Paraformer-zh-streaming (600ms live draft)
                                                          │    • Qwen3-ASR-1.7B BHPR (dynamic rollback fix)
                                                          │    • Fine-tuned Qwen3-0.6B-S2W (instant rewrite)
                                                          └─ :8795 Unified Sync Hub & Weekly Hotwords
                                                               • Cross-device dictation & edit-tracker corpus
                                                               • Bidirectional CN/EN personal Rime dicts
                                                               • Weekly Sogou + rime-ice hotwords builder
```

## Directory Layout

| Path | Platform / Role | Key Highlights |
| :--- | :--- | :--- |
| `src/`, `native/`, `test/` | **Desktop App (macOS & Windows)** | 16kHz PCM streaming tap (`recorder.mjs`), live floating pill preview (`bar-ui.mjs`), dedicated Hub **Streaming** control panel (`streaming.mjs`), text-only Gemini polish (`geminiClean=off` preserves natural spoken tone), Vertex AI Service Account + API Key auth, edit-tracker learning, and 3-platform sync (`sync.mjs`). |
| `scripts/sync_rime_hub.py` | **Desktop Rime Sync Client** | Non-destructive 3-platform Rime personal & weekly hotwords sync for Windows Weasel & macOS Squirrel (preserves existing `rime_ice.custom.yaml` patches such as `wanxiang-lts-zh-hans`). |
| `server-3080/` | **Core Streaming ASR, S2W & Sync Hub** | Multi-engine FastAPI ASR/S2W server (`asr/server.py`, ~6.3 GB VRAM for all 3 models resident), SQLite/Rime Hub (`hub/server.py`), weekly Sogou + rime-ice hotwords builder (`hub/update_hotwords.py`), and `systemd` unit templates. |
| `android/` | **Android IME (Trime-SpeakMore)** | Kotlin streaming voice engine (`StreamingAsrClient.kt`, `SpeakMoreEngine.kt`), modern preset/radio Settings UI (`SpeakMoreSettingsActivity.kt`), 14-key Shuangjian + direct mixed English prism (`ShuangjianThemeInstaller.kt`), debounced `EditTracker.kt`, Rime Hub sync, unit tests, and clean `osfans/trime v3.3.12` integration patch (`trime-v3.3.12-hooks.patch`). |

## Streaming Modes Supported Across All 3 Clients

1. **`hybrid_2pass`** *(Recommended)*: Paraformer 600ms live preview + Qwen3-ASR-1.7B dynamic rollback revision (`↻N`) + optional live clause pre-polishing (`liveS2w`).
2. **`qwen3_bhpr`**: Stepped Qwen3-ASR-1.7B streaming rollback for high CN/EN accuracy.
3. **`chunked_vad`**: Breath-pause VAD segmentation with background pre-ASR for long dictations.
4. **`paraformer`**: Ultra-low-latency streaming ASR.
5. **`off`** / **`gemini_direct`**: Classic full-audio upload or direct cloud Gemini fallback.

## Polish Backends (`s2wBackend`)

- **`gemini`** *(Recommended)*: Text-only Gemini polish (no audio upload) using screen context & personal dictionary; `geminiClean=off` strictly preserves natural spoken tone and fillers.
- **`local_3080`**: Fully local fine-tuned `Qwen3-0.6B-S2W` rewrite (~0.2–0.5s total finish).
- **`off`**: Output raw ASR draft with zero extra latency.
