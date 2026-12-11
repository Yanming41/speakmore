# Ubuntu RTX 3080 Core Streaming ASR, Local S2W & Sync Hub

Houses the unified backend services shared by macOS, Windows, and Android SpeakMore clients.

## Services

1. **`asr/server.py` (`:8797`)** — Multi-engine streaming ASR + local spoken-to-written (S2W) rewriter:
   - Resident models (~6.3 GiB VRAM on RTX 3080 10GB):
     - `Qwen/Qwen3-ASR-1.7B` (batch & BHPR dynamic rollback streaming)
     - `funasr/paraformer-zh-streaming` (600ms instant live preview)
     - Fine-tuned `Qwen3-0.6B-S2W` (local spoken-to-written rewrite)
   - Endpoints: `/health`, `/v1/audio/transcriptions`, `/v1/stream/{start,chunk,finish}`, `/v1/s2w/rewrite`.
2. **`hub/server.py` (`:8795`)** — 3-Platform Sync Hub:
   - Dictation sample & edit-tracker corpus sync (`/api/v1/samples`, `/api/v1/dictionary`).
   - Bidirectional Rime personal CN/EN dictionary compilation via `pypinyin` (`/api/v1/rime/{manifest,file/*,personal/sync,hotwords/refresh}`).
   - Bearer token stored locally outside git (`~/.gpu/work/speakmore_hub/token.txt`).
3. **`hub/update_hotwords.py`** — Weekly Hotwords Builder:
   - Pulls official Sogou `.scel` cell dicts (`id=4` 网络流行新词, `id=15117` 计算机词汇大全) + upstream `rime-ice` `others`/`en_ext` into `speakmore_hotwords.dict.yaml` & `speakmore_hotwords_en.dict.yaml`.

## Systemd Templates

See `systemd/` for user-level `systemd` service & weekly timer templates (`loginctl enable-linger $USER`).
