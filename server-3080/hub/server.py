#!/usr/bin/env python3
"""
SpeakMore 3-Platform Sync Hub v2 (Ubuntu 3080 :8795).

Backward-compatible with v1 (/health, /api/v1/ingest, /api/v1/edited, /api/v1/dictionary, /api/v1/dictionary/sync)
AND adds unified 3-platform Rime Chinese + English personal dictionary & weekly hotwords sync:
  - GET  /api/v1/rime/manifest         -> SHA-256 + counts of all 4 managed .dict.yaml files
  - GET  /api/v1/rime/file/<name>      -> Download managed .dict.yaml file
  - POST /api/v1/rime/personal/sync    -> Merge device personal Rime phrases + voice dictionary.json,
                                          regenerate speakmore_personal_cn.dict.yaml & speakmore_personal_en.dict.yaml,
                                          and return updated manifest!
  - POST /api/v1/rime/hotwords/refresh -> Trigger hotwords update immediately
"""
import base64
import hashlib
import json
import os
import re
import secrets
import sqlite3
import subprocess
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse

try:
    from pypinyin import Style, lazy_pinyin
except Exception:
    lazy_pinyin = None
    Style = None

HUB_DIR = os.environ.get("SPEAKMORE_HUB_DIR", os.path.expanduser("~/.gpu/work/speakmore_hub"))
HOST = os.environ.get("SPEAKMORE_HUB_HOST", "0.0.0.0")
PORT = int(os.environ.get("SPEAKMORE_HUB_PORT", "8795"))
TOKEN_FILE = os.path.join(HUB_DIR, "token.txt")
DB_PATH = os.path.join(HUB_DIR, "hub.db")
DICT_PATH = os.path.join(HUB_DIR, "dictionary.json")
PERSONAL_RIME_PATH = os.path.join(HUB_DIR, "personal_rime.json")
BUNDLE_DIR = os.path.join(HUB_DIR, "rime_bundle")
SAMPLES_DIR = os.path.join(HUB_DIR, "samples")
APK_DIR = os.path.join(HUB_DIR, "apk")
APK_FILE = os.path.join(APK_DIR, "latest.apk")
APK_META = os.path.join(APK_DIR, "latest.json")
HOTWORDS_SCRIPT = os.path.join(HUB_DIR, "update_hotwords.py")

SAFE_ID_RE = re.compile(r"^[A-Za-z0-9_-]{4,80}$")
SAFE_EXT_RE = re.compile(r"^(webm|wav|ogg|m4a|mp3)$")
CJK_RE = re.compile(r"[\u4e00-\u9fff]")
CJK_ONLY_RE = re.compile(r"^[\u4e00-\u9fff]{1,16}$")
ASCII_WORD_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9 _.\-+#/]{0,40}$")
PY_VALID_RE = re.compile(r"^[a-z]+( [a-z]+)*$")

MANAGED_RIME_FILES = [
    "speakmore_personal_cn.dict.yaml",
    "speakmore_personal_en.dict.yaml",
    "speakmore_hotwords.dict.yaml",
    "speakmore_hotwords_en.dict.yaml",
]

MAX_BODY_BYTES = 40 * 1024 * 1024
_lock = threading.Lock()


def now_iso() -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())


def sha256_bytes(b: bytes) -> str:
    return hashlib.sha256(b).hexdigest()


def ensure_setup() -> tuple[str, sqlite3.Connection]:
    os.makedirs(SAMPLES_DIR, exist_ok=True)
    os.makedirs(BUNDLE_DIR, exist_ok=True)
    os.makedirs(APK_DIR, exist_ok=True)
    if not os.path.exists(TOKEN_FILE):
        tok = secrets.token_hex(24)
        with open(TOKEN_FILE, "w", encoding="utf-8") as f:
            f.write(tok + "\n")
        os.chmod(TOKEN_FILE, 0o600)
    with open(TOKEN_FILE, "r", encoding="utf-8") as f:
        token = f.read().strip()

    if not os.path.exists(DICT_PATH):
        with open(DICT_PATH, "w", encoding="utf-8") as f:
            json.dump({"version": 1, "words": []}, f, ensure_ascii=False, indent=2)

    if not os.path.exists(PERSONAL_RIME_PATH):
        with open(PERSONAL_RIME_PATH, "w", encoding="utf-8") as f:
            json.dump({"version": 1, "phrases": []}, f, ensure_ascii=False, indent=2)

    conn = sqlite3.connect(DB_PATH, check_same_thread=False)
    conn.execute("PRAGMA journal_mode=WAL")
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS samples (
          id TEXT PRIMARY KEY,
          device TEXT NOT NULL,
          created_at TEXT NOT NULL,
          duration REAL NOT NULL,
          status TEXT NOT NULL,
          refined_text TEXT NOT NULL,
          edited_text TEXT,
          edited_source TEXT,
          draft_text TEXT,
          refiner_model TEXT,
          error TEXT,
          audio_rel_path TEXT,
          synced_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        )
        """
    )
    conn.commit()
    return token, conn


TOKEN, DB = ensure_setup()


def chinese_to_pinyin(text: str) -> str:
    if lazy_pinyin is None or not CJK_ONLY_RE.match(text):
        return ""
    try:
        pys = lazy_pinyin(text, style=Style.NORMAL, errors="ignore")
        cleaned = [p.lower().replace("ü", "v") for p in pys if p and p.isalpha()]
        if len(cleaned) == len(text):
            return " ".join(cleaned)
    except Exception:
        pass
    return ""


def _write_dict_yaml(path: str, name: str, entries: list[tuple[str, str, int]], comment: str):
    version = time.strftime("%Y-%m-%d", time.gmtime())
    lines = [
        "# Rime dictionary",
        "# encoding: utf-8",
        f"# {comment}",
        "---",
        f"name: {name}",
        f'version: "{version}"',
        "sort: by_weight",
        "...",
        "",
    ]
    for word, code, weight in entries:
        if weight > 0:
            lines.append(f"{word}\t{code}\t{weight}")
        else:
            lines.append(f"{word}\t{code}")
    payload = ("\n".join(lines) + "\n").encode("utf-8")
    tmp = path + ".tmp"
    with open(tmp, "wb") as f:
        f.write(payload)
    os.replace(tmp, path)


def rebuild_personal_rime_dicts_unlocked():
    """Compile speakmore_personal_cn.dict.yaml & speakmore_personal_en.dict.yaml from
    both dictionary.json (voice-learned + manual) and personal_rime.json (3-platform hand-typed)."""
    voice_words = []
    if os.path.exists(DICT_PATH):
        try:
            voice_words = json.load(open(DICT_PATH, "r", encoding="utf-8")).get("words", [])
        except Exception:
            pass

    personal_phrases = []
    if os.path.exists(PERSONAL_RIME_PATH):
        try:
            personal_phrases = json.load(open(PERSONAL_RIME_PATH, "r", encoding="utf-8")).get("phrases", [])
        except Exception:
            pass

    cn_map: dict[tuple[str, str], int] = {}
    en_map: dict[tuple[str, str], int] = {}

    # 1. From SpeakMore voice dictionary.json (high priority weight 5000 so voice-learned terms rank #1!)
    for entry in voice_words:
        term = str(entry.get("term", "")).strip()
        if not term:
            continue
        if CJK_ONLY_RE.match(term):
            py = chinese_to_pinyin(term)
            if py and PY_VALID_RE.match(py):
                cn_map[(term, py)] = max(cn_map.get((term, py), 0), 5000)
        elif ASCII_WORD_RE.match(term) and any(c.isalpha() for c in term):
            code = re.sub(r"[^A-Za-z0-9]", "", term)
            if len(code) >= 2:
                en_map[(term, code)] = max(en_map.get((term, code), 0), 5000)

    # 2. From 3-platform Rime personal phrases
    for p in personal_phrases:
        text = str(p.get("text", "")).strip()
        code = str(p.get("code", "")).strip().lower()
        weight = int(p.get("weight") or 2000)
        if not text:
            continue
        if CJK_ONLY_RE.match(text):
            py = code.replace("ü", "v") if PY_VALID_RE.match(code.replace("ü", "v")) else chinese_to_pinyin(text)
            if py and len(py.split(" ")) == len(text):
                cn_map[(text, py)] = max(cn_map.get((text, py), 0), min(50000, max(500, weight)))
        elif ASCII_WORD_RE.match(text) and any(c.isalpha() for c in text):
            en_code = re.sub(r"[^A-Za-z0-9]", "", code or text)
            if len(en_code) >= 2:
                en_map[(text, en_code)] = max(en_map.get((text, en_code), 0), min(50000, max(500, weight)))

    cn_sorted = sorted([(w, py, wt) for (w, py), wt in cn_map.items()], key=lambda x: (-x[2], x[1], x[0]))
    en_sorted = sorted([(w, cd, wt) for (w, cd), wt in en_map.items()], key=lambda x: (-x[2], x[1].lower(), x[0]))

    _write_dict_yaml(
        os.path.join(BUNDLE_DIR, "speakmore_personal_cn.dict.yaml"),
        "speakmore_personal_cn",
        cn_sorted,
        "Synced 3-platform personal Chinese vocabulary (Windows + Mac + Android + Voice)",
    )
    _write_dict_yaml(
        os.path.join(BUNDLE_DIR, "speakmore_personal_en.dict.yaml"),
        "speakmore_personal_en",
        en_sorted,
        "Synced 3-platform personal English/tech vocabulary (Windows + Mac + Android + Voice)",
    )


def get_rime_manifest_unlocked() -> dict:
    files_info = {}
    for fname in MANAGED_RIME_FILES:
        fpath = os.path.join(BUNDLE_DIR, fname)
        if not os.path.exists(fpath):
            continue
        raw = open(fpath, "rb").read()
        entries = sum(1 for ln in raw.decode("utf-8", errors="ignore").splitlines() if "\t" in ln and not ln.startswith("#"))
        files_info[fname] = {
            "sha256": sha256_bytes(raw),
            "bytes": len(raw),
            "entries": entries,
            "mtime": int(os.path.getmtime(fpath)),
        }
    hot_meta = {}
    meta_path = os.path.join(BUNDLE_DIR, "hotwords_meta.json")
    if os.path.exists(meta_path):
        try:
            hot_meta = json.load(open(meta_path, "r", encoding="utf-8"))
        except Exception:
            pass
    return {
        "version": 2,
        "updated_at": now_iso(),
        "hotwords_updated_at": hot_meta.get("updated_at"),
        "files": files_info,
    }


def merge_dictionary_unlocked(incoming_words: list) -> dict:
    current = {"version": 1, "words": []}
    if os.path.exists(DICT_PATH):
        try:
            current = json.load(open(DICT_PATH, "r", encoding="utf-8"))
        except Exception:
            pass
    by_key = {}
    order = []
    for entry in current.get("words", []) + (incoming_words or []):
        if not isinstance(entry, dict):
            continue
        term = str(entry.get("term", "")).strip()
        if not term:
            continue
        key = term.lower()
        heard = [str(x).strip() for x in (entry.get("heard") or []) if str(x).strip()]
        source = str(entry.get("source") or "sync")
        created = str(entry.get("createdAt") or now_iso())
        if key not in by_key:
            by_key[key] = {
                "term": term,
                "heard": list(dict.fromkeys(heard)),
                "source": source,
                "createdAt": created,
            }
            order.append(key)
        else:
            existing = by_key[key]
            existing["heard"] = list(dict.fromkeys(existing["heard"] + heard))
            if created < existing["createdAt"]:
                existing["createdAt"] = created
    merged = {"version": 1, "words": [by_key[k] for k in order]}
    tmp = DICT_PATH + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(merged, f, ensure_ascii=False, indent=2)
    os.replace(tmp, DICT_PATH)
    rebuild_personal_rime_dicts_unlocked()
    return merged


def merge_personal_rime_unlocked(device: str, incoming_phrases: list) -> dict:
    current = {"version": 1, "phrases": []}
    if os.path.exists(PERSONAL_RIME_PATH):
        try:
            current = json.load(open(PERSONAL_RIME_PATH, "r", encoding="utf-8"))
        except Exception:
            pass
    by_key: dict[tuple[str, str], dict] = {}
    order: list[tuple[str, str]] = []

    def add_item(item: dict, default_dev: str):
        if not isinstance(item, dict):
            return
        text = str(item.get("text", "")).strip()
        code = str(item.get("code", "")).strip().lower()
        if not text:
            return
        weight = int(item.get("weight") or 2000)
        dev = str(item.get("device") or default_dev)
        key = (text, code)
        if key not in by_key:
            by_key[key] = {"text": text, "code": code, "weight": weight, "device": dev, "updatedAt": now_iso()}
            order.append(key)
        else:
            if weight > by_key[key]["weight"]:
                by_key[key]["weight"] = weight

    for p in current.get("phrases", []):
        add_item(p, "hub")
    for p in (incoming_phrases or []):
        add_item(p, device)

    merged = {"version": 1, "phrases": [by_key[k] for k in order]}
    tmp = PERSONAL_RIME_PATH + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(merged, f, ensure_ascii=False, indent=2)
    os.replace(tmp, PERSONAL_RIME_PATH)

    # Also promote high-confidence custom English/Chinese personal phrases into voice dictionary.json
    voice_additions = []
    for p in (incoming_phrases or []):
        t = str(p.get("text", "")).strip()
        if not t:
            continue
        if (CJK_ONLY_RE.match(t) and 2 <= len(t) <= 6 and int(p.get("weight") or 0) >= 3) or (
            ASCII_WORD_RE.match(t) and len(t) >= 3 and any(c.isalpha() for c in t) and int(p.get("weight") or 0) >= 3
        ):
            voice_additions.append({"term": t, "heard": [], "source": f"rime_{device}"})
    if voice_additions:
        merge_dictionary_unlocked(voice_additions)
    else:
        rebuild_personal_rime_dicts_unlocked()

    return get_rime_manifest_unlocked()


# Ensure personal dicts exist on startup
with _lock:
    rebuild_personal_rime_dicts_unlocked()


class HubHandler(BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):
        print(time.strftime("%H:%M:%S"), fmt % args, flush=True)

    def _json(self, code: int, obj: dict):
        body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _auth_ok(self) -> bool:
        auth = self.headers.get("Authorization", "")
        if auth.startswith("Bearer ") and secrets.compare_digest(auth[7:].strip(), TOKEN):
            return True
        x_tok = self.headers.get("X-SpeakMore-Token", "").strip()
        return bool(x_tok) and secrets.compare_digest(x_tok, TOKEN)

    def _read_json(self) -> dict | None:
        length = int(self.headers.get("Content-Length", "0"))
        if length <= 0 or length > MAX_BODY_BYTES:
            self._json(400, {"error": "invalid content-length"})
            return None
        try:
            return json.loads(self.rfile.read(length).decode("utf-8"))
        except Exception as e:
            self._json(400, {"error": f"bad json: {e}"})
            return None

    def do_GET(self):
        path = urlparse(self.path).path
        if path == "/health":
            with _lock:
                total = DB.execute("SELECT COUNT(*) FROM samples").fetchone()[0]
                edited = DB.execute("SELECT COUNT(*) FROM samples WHERE edited_text IS NOT NULL").fetchone()[0]
                by_dev = dict(DB.execute("SELECT device, COUNT(*) FROM samples GROUP BY device").fetchall())
                dict_cnt = len(json.load(open(DICT_PATH, "r", encoding="utf-8")).get("words", []))
                rime_manifest = get_rime_manifest_unlocked()
            apk_meta = None
            if os.path.exists(APK_META) and os.path.exists(APK_FILE):
                try:
                    apk_meta = json.load(open(APK_META, "r", encoding="utf-8"))
                except Exception:
                    apk_meta = None
            return self._json(200, {
                "ok": True,
                "version": "2.1-rime-apk-ota",
                "samples": total,
                "edited": edited,
                "by_device": by_dev,
                "dictionary_words": dict_cnt,
                "rime_files": {k: v["entries"] for k, v in rime_manifest["files"].items()},
                "hotwords_updated_at": rime_manifest.get("hotwords_updated_at"),
                "apk_latest": (
                    {"version_code": apk_meta.get("version_code"), "version_name": apk_meta.get("version_name")}
                    if apk_meta
                    else None
                ),
            })
        if not self._auth_ok():
            return self._json(401, {"error": "unauthorized"})
        if path == "/api/v1/apk/latest":
            if not (os.path.exists(APK_META) and os.path.exists(APK_FILE)):
                return self._json(404, {"ok": False, "error": "no apk published yet"})
            try:
                meta = json.load(open(APK_META, "r", encoding="utf-8"))
            except Exception as e:
                return self._json(500, {"ok": False, "error": f"bad apk metadata: {e}"})
            meta["ok"] = True
            meta["size_bytes"] = os.path.getsize(APK_FILE)
            meta["download_path"] = "/api/v1/apk/download"
            return self._json(200, meta)
        if path == "/api/v1/apk/download":
            if not os.path.exists(APK_FILE):
                return self._json(404, {"ok": False, "error": "apk not found"})
            size = os.path.getsize(APK_FILE)
            self.send_response(200)
            self.send_header("Content-Type", "application/vnd.android.package-archive")
            self.send_header("Content-Disposition", 'attachment; filename="trime-speakmore-latest.apk"')
            self.send_header("Content-Length", str(size))
            self.end_headers()
            with open(APK_FILE, "rb") as f:
                while True:
                    chunk = f.read(65536)
                    if not chunk:
                        break
                    self.wfile.write(chunk)
            return
        if path == "/api/v1/dictionary":
            with _lock:
                d = json.load(open(DICT_PATH, "r", encoding="utf-8"))
            return self._json(200, d)
        if path == "/api/v1/rime/manifest":
            with _lock:
                m = get_rime_manifest_unlocked()
            return self._json(200, m)
        if path.startswith("/api/v1/rime/file/"):
            fname = os.path.basename(path[len("/api/v1/rime/file/"):])
            if fname not in MANAGED_RIME_FILES:
                return self._json(404, {"error": "unknown rime file"})
            fpath = os.path.join(BUNDLE_DIR, fname)
            if not os.path.exists(fpath):
                return self._json(404, {"error": "file not built yet"})
            raw = open(fpath, "rb").read()
            self.send_response(200)
            self.send_header("Content-Type", "text/yaml; charset=utf-8")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)
            return
        self._json(404, {"error": "not found"})

    def do_POST(self):
        if not self._auth_ok():
            return self._json(401, {"error": "unauthorized"})
        path = urlparse(self.path).path

        if path == "/api/v1/rime/hotwords/refresh":
            try:
                proc = subprocess.run([sys.executable, HOTWORDS_SCRIPT], capture_output=True, text=True, timeout=120)
                if proc.returncode != 0:
                    return self._json(500, {"ok": False, "error": proc.stderr[-400:]})
                with _lock:
                    m = get_rime_manifest_unlocked()
                return self._json(200, {"ok": True, "manifest": m})
            except Exception as e:
                return self._json(500, {"ok": False, "error": str(e)})

        data = self._read_json()
        if data is None:
            return

        if path == "/api/v1/dictionary/sync":
            with _lock:
                merged = merge_dictionary_unlocked(data.get("words") or [])
            return self._json(200, merged)

        if path == "/api/v1/rime/personal/sync":
            device = str(data.get("device") or "unknown").strip()[:32]
            phrases = data.get("phrases") or []
            with _lock:
                manifest = merge_personal_rime_unlocked(device, phrases)
            return self._json(200, {"ok": True, "manifest": manifest})

        if path == "/api/v1/edited":
            aid = str(data.get("id") or "").strip()
            if not SAFE_ID_RE.match(aid):
                return self._json(400, {"error": "invalid id"})
            edited_text = data.get("edited_text")
            if not isinstance(edited_text, str):
                return self._json(400, {"error": "missing edited_text"})
            edited_source = str(data.get("edited_source") or "tracked")
            ts = now_iso()
            with _lock:
                cur = DB.execute(
                    "UPDATE samples SET edited_text=?, edited_source=?, updated_at=? WHERE id=?",
                    (edited_text, edited_source, ts, aid),
                )
                DB.commit()
                meta_path = os.path.join(SAMPLES_DIR, aid, "meta.json")
                if os.path.exists(meta_path):
                    meta = json.load(open(meta_path, "r", encoding="utf-8"))
                    meta["edited_text"] = edited_text
                    meta["edited_source"] = edited_source
                    meta["updated_at"] = ts
                    with open(meta_path, "w", encoding="utf-8") as f:
                        json.dump(meta, f, ensure_ascii=False, indent=2)
            return self._json(200, {"ok": True, "updated": cur.rowcount > 0})

        if path == "/api/v1/ingest":
            aid = str(data.get("id") or "").strip()
            if not SAFE_ID_RE.match(aid):
                return self._json(400, {"error": "invalid id"})
            device = str(data.get("device") or "unknown").strip()[:32]
            created_at = str(data.get("created_at") or now_iso())
            duration = float(data.get("duration") or 0.0)
            status = str(data.get("status") or "completed")
            refined_text = str(data.get("refined_text") or "")
            edited_text = data.get("edited_text")
            edited_source = data.get("edited_source")
            draft_text = data.get("draft_text")
            refiner_model = data.get("refiner_model")
            error = data.get("error")

            sample_dir = os.path.join(SAMPLES_DIR, aid)
            os.makedirs(sample_dir, exist_ok=True)

            audio_rel = None
            audio_b64 = data.get("audio_base64")
            if isinstance(audio_b64, str) and audio_b64:
                ext = str(data.get("audio_ext") or "webm").lower().lstrip(".")
                if not SAFE_EXT_RE.match(ext):
                    return self._json(400, {"error": "invalid audio_ext"})
                raw = base64.b64decode(audio_b64)
                audio_rel = os.path.join(aid, f"audio.{ext}")
                with open(os.path.join(sample_dir, f"audio.{ext}"), "wb") as f:
                    f.write(raw)

            if data.get("context") is not None:
                with open(os.path.join(sample_dir, "context.json"), "w", encoding="utf-8") as f:
                    json.dump(data["context"], f, ensure_ascii=False, indent=2)

            if data.get("shadow") is not None:
                with open(os.path.join(sample_dir, "shadow.json"), "w", encoding="utf-8") as f:
                    json.dump(data["shadow"], f, ensure_ascii=False, indent=2)

            ts = now_iso()
            meta = {
                "id": aid,
                "device": device,
                "created_at": created_at,
                "duration": duration,
                "status": status,
                "refined_text": refined_text,
                "edited_text": edited_text,
                "edited_source": edited_source,
                "draft_text": draft_text,
                "refiner_model": refiner_model,
                "error": error,
                "audio_rel_path": audio_rel,
                "synced_at": ts,
                "updated_at": ts,
            }
            with open(os.path.join(sample_dir, "meta.json"), "w", encoding="utf-8") as f:
                json.dump(meta, f, ensure_ascii=False, indent=2)

            with _lock:
                DB.execute(
                    """
                    INSERT INTO samples (id, device, created_at, duration, status, refined_text, edited_text,
                                         edited_source, draft_text, refiner_model, error, audio_rel_path, synced_at, updated_at)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    ON CONFLICT(id) DO UPDATE SET
                      refined_text = COALESCE(NULLIF(excluded.refined_text, ''), samples.refined_text),
                      edited_text = COALESCE(excluded.edited_text, samples.edited_text),
                      edited_source = COALESCE(excluded.edited_source, samples.edited_source),
                      draft_text = COALESCE(excluded.draft_text, samples.draft_text),
                      audio_rel_path = COALESCE(excluded.audio_rel_path, samples.audio_rel_path),
                      updated_at = excluded.updated_at
                    """,
                    (
                        aid, device, created_at, duration, status, refined_text,
                        edited_text, edited_source, draft_text, refiner_model, error,
                        audio_rel, ts, ts,
                    ),
                )
                DB.commit()
            return self._json(200, {"ok": True, "id": aid})

        self._json(404, {"error": "not found"})


def main():
    srv = ThreadingHTTPServer((HOST, PORT), HubHandler)
    print(f"SpeakMore Hub v2 listening on http://{HOST}:{PORT} (dir={HUB_DIR})", flush=True)
    srv.serve_forever()


if __name__ == "__main__":
    main()
