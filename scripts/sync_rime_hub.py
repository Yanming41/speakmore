#!/usr/bin/env python3
"""
SpeakMore 3-Platform Rime Unified Dictionary Sync Client (Windows Weasel / macOS Squirrel).

Bidirectionally syncs:
  - Personal Chinese & English words (userdb.txt + custom_phrase + SpeakMore voice dictionary)
  - Weekly auto-updated Sogou Hotwords + CS + rime-ice upstream dicts from Ubuntu 3080 Hub (:8795)

Usage:
  python sync_rime_hub.py                # Auto-detect Windows / macOS
  python sync_rime_hub.py --force-deploy # Force Weasel/Squirrel deploy even if unchanged
"""
import argparse
import hashlib
import json
import os
import platform
import re
import subprocess
import sys
import urllib.request

HUB_URLS = [
    os.environ.get("SPEAKMORE_HUB_URL", "").strip(),
    "http://10.10.0.2:8795",       # 1GbE direct to Ubuntu 3080
    "http://100.65.155.48:8795",   # Tailscale fallback
]
TOKEN_PATH = os.path.expanduser("~/.speakmore_hub_token")

# Standard rime_ice default custom_phrase.txt entries to skip when harvesting user-added phrases
DEFAULT_CUSTOM_PHRASES = {
    "噷", "呣", "呒", "有", "又", "由", "一", "以", "已", "亦",
    "一个", "有个", "是一个", "有一个", "有没有", "又有", "又又又", "又双叒叕",
    "go", "Golang", "Hugo", "goto", "domain", "TODO", "Dota", "main",
    "Amazon", "NASA", "gone", "Go程", "code", "SOHO",
}

RIME_ICE_SYNC_DICT = """# Rime dictionary (auto-managed by SpeakMore Hub)
# encoding: utf-8
---
name: rime_ice_sync
version: "2026-sync"
sort: by_weight
import_tables:
  - rime_ice
  - speakmore_personal_cn
  - speakmore_hotwords
...
"""

MELT_ENG_SYNC_DICT = """# Rime dictionary (auto-managed by SpeakMore Hub)
# encoding: utf-8
---
name: melt_eng_sync
version: "2026-sync"
sort: by_weight
import_tables:
  - melt_eng
  - speakmore_personal_en
  - speakmore_hotwords_en
...
"""

RIME_ICE_CUSTOM_YAML = """# Auto-managed by SpeakMore Hub 3-Platform Rime Sync
patch:
  translator/dictionary: rime_ice_sync
  melt_eng/dictionary: melt_eng_sync
"""

MELT_ENG_CUSTOM_YAML = """# Auto-managed by SpeakMore Hub 3-Platform Rime Sync
patch:
  translator/dictionary: melt_eng_sync
"""


def detect_platform() -> tuple[str, str, list[str]]:
    sysname = platform.system().lower()
    if sysname == "windows":
        rime_dir = os.path.join(os.environ.get("APPDATA", os.path.expanduser("~")), "Rime")
        sync_txts = [
            os.path.expanduser("~/OneDrive/RimeSync/windows/rime_ice.userdb.txt"),
            os.path.join(rime_dir, "sync", "windows", "rime_ice.userdb.txt"),
        ]
        return "windows", rime_dir, sync_txts
    else:
        rime_dir = os.path.expanduser("~/Library/Rime")
        sync_txts = [
            os.path.expanduser("~/Library/CloudStorage/OneDrive-Personal/RimeSync/mac/rime_ice.userdb.txt"),
            os.path.expanduser("~/OneDrive/RimeSync/mac/rime_ice.userdb.txt"),
            os.path.join(rime_dir, "sync", "mac", "rime_ice.userdb.txt"),
        ]
        return "mac", rime_dir, sync_txts


def load_token() -> str:
    env_tok = os.environ.get("SPEAKMORE_SYNC_TOKEN", "").strip()
    if env_tok:
        return env_tok
    if os.path.exists(TOKEN_PATH):
        return open(TOKEN_PATH, "r", encoding="utf-8").read().strip()
    raise RuntimeError(f"Missing sync token at {TOKEN_PATH} (or env SPEAKMORE_SYNC_TOKEN)")


def pick_hub_url() -> str:
    for u in HUB_URLS:
        if not u:
            continue
        try:
            with urllib.request.urlopen(f"{u.rstrip('/')}/health", timeout=2.5) as resp:
                if resp.status == 200:
                    return u.rstrip("/")
        except Exception:
            continue
    raise RuntimeError("Cannot reach SpeakMore Hub on 10.10.0.2:8795 or 100.65.155.48:8795")


def http_json(url: str, token: str, payload: dict | None = None) -> dict:
    data = json.dumps(payload, ensure_ascii=False).encode("utf-8") if payload is not None else None
    req = urllib.request.Request(
        url,
        data=data,
        method="POST" if data is not None else "GET",
        headers={
            "Authorization": f"Bearer {token}",
            "Content-Type": "application/json; charset=utf-8",
        },
    )
    with urllib.request.urlopen(req, timeout=20) as resp:
        return json.loads(resp.read().decode("utf-8"))


def http_bytes(url: str, token: str) -> bytes:
    req = urllib.request.Request(url, headers={"Authorization": f"Bearer {token}"})
    with urllib.request.urlopen(req, timeout=25) as resp:
        return resp.read()


def sha256_file(path: str) -> str:
    if not os.path.exists(path):
        return ""
    return hashlib.sha256(open(path, "rb").read()).hexdigest()


def harvest_local_phrases(rime_dir: str, userdb_txts: list[str]) -> list[dict]:
    phrases: dict[tuple[str, str], int] = {}

    # 1. Harvest user-added entries from custom_phrase.txt (skipping default boilerplate)
    cp_path = os.path.join(rime_dir, "custom_phrase.txt")
    if os.path.exists(cp_path):
        for raw in open(cp_path, "r", encoding="utf-8", errors="ignore"):
            line = raw.strip()
            if not line or line.startswith("#") or "\t" not in line:
                continue
            parts = line.split("\t")
            text = parts[0].strip()
            code = parts[1].strip() if len(parts) >= 2 else ""
            if not text or text in DEFAULT_CUSTOM_PHRASES:
                continue
            weight = int(parts[2]) if len(parts) >= 3 and parts[2].isdigit() else 3000
            phrases[(text, code)] = max(phrases.get((text, code), 0), weight)

    # 2. Harvest high-frequency user-created phrases from exported rime_ice.userdb.txt (if present)
    # Format: <code_space_sep>\t<text>\tc=<commits> d=<dee> t=<tick>
    c_re = re.compile(r"\bc=(\d+)")
    for txt_path in userdb_txts:
        if not os.path.exists(txt_path):
            continue
        for raw in open(txt_path, "r", encoding="utf-8", errors="ignore"):
            if raw.startswith("#") or "\t" not in raw:
                continue
            parts = raw.rstrip("\r\n").split("\t")
            if len(parts) < 3:
                continue
            code = parts[0].strip()
            text = parts[1].strip()
            meta = parts[2]
            m = c_re.search(meta)
            commits = int(m.group(1)) if m else 0
            # Only sync genuinely committed multi-char user words (commits >= 2)
            if commits >= 2 and 2 <= len(text) <= 8:
                phrases[(text, code)] = max(phrases.get((text, code), 0), min(20000, 1000 + commits * 200))
        break

    return [{"text": t, "code": c, "weight": w} for (t, c), w in phrases.items()]


def parse_import_tables(dict_yaml_path: str, fallback: list[str]) -> list[str]:
    if not os.path.exists(dict_yaml_path):
        return list(fallback)
    tables = []
    in_imports = False
    for raw in open(dict_yaml_path, "r", encoding="utf-8", errors="ignore"):
        line = raw.strip()
        if line == "...":
            break
        if line.startswith("import_tables:"):
            in_imports = True
            continue
        if in_imports:
            if line.startswith("- "):
                item = line[2:].split("#", 1)[0].strip()
                if item:
                    tables.append(item)
            elif line and not line.startswith("#") and ":" in line:
                in_imports = False
    return tables or list(fallback)


def build_sync_dict_yaml(name: str, tables: list[str]) -> str:
    body = "\n".join(f"  - {t}" for t in dict.fromkeys(tables))
    return (
        "# Rime dictionary (auto-managed by SpeakMore Hub)\n"
        "# encoding: utf-8\n"
        "---\n"
        f"name: {name}\n"
        'version: "2026-sync"\n'
        "sort: by_weight\n"
        "import_tables:\n"
        f"{body}\n"
        "...\n"
    )


def merge_custom_yaml(fpath: str, desired_entries: list[tuple[str, str]], default_content: str) -> bytes:
    """Non-destructively inject/update top-level `patch:` keys (preserves grammar/user customizations)."""
    if not os.path.exists(fpath):
        return default_content.encode("utf-8")
    raw = open(fpath, "r", encoding="utf-8", errors="ignore").read()
    lines = raw.splitlines()
    has_patch = any(re.match(r"^\s*patch\s*:\s*$", l) for l in lines)
    if not has_patch:
        extra = "\n".join(f"  {k}: {v}" for k, v in desired_entries)
        sep = "\n" if raw.endswith("\n") or not raw else "\n\n"
        return (raw + sep + "patch:\n" + extra + "\n").encode("utf-8")
    for key, val in desired_entries:
        pat = re.compile(rf"^(\s*){re.escape(key)}\s*:.*$")
        replaced = False
        for i, l in enumerate(lines):
            m = pat.match(l)
            if m:
                lines[i] = f"{m.group(1)}{key}: {val}"
                replaced = True
                break
        if not replaced:
            # Append under patch:
            lines.append(f"  {key}: {val}")
    return ("\n".join(lines).rstrip("\n") + "\n").encode("utf-8")


def ensure_wrapper_files(rime_dir: str) -> bool:
    changed = False
    cn_base = parse_import_tables(
        os.path.join(rime_dir, "rime_ice.dict.yaml"),
        ["cn_dicts/8105", "cn_dicts/base", "cn_dicts/ext", "cn_dicts/tencent", "cn_dicts/others"],
    )
    en_base = parse_import_tables(
        os.path.join(rime_dir, "melt_eng.dict.yaml"),
        ["en_dicts/en_ext", "en_dicts/en"],
    )
    dict_files = {
        "rime_ice_sync.dict.yaml": build_sync_dict_yaml(
            "rime_ice_sync", cn_base + ["rime_ice", "speakmore_personal_cn", "speakmore_hotwords"]
        ).encode("utf-8"),
        "melt_eng_sync.dict.yaml": build_sync_dict_yaml(
            "melt_eng_sync", en_base + ["speakmore_personal_en", "speakmore_hotwords_en"]
        ).encode("utf-8"),
        "rime_ice.custom.yaml": merge_custom_yaml(
            os.path.join(rime_dir, "rime_ice.custom.yaml"),
            [("translator/dictionary", "rime_ice_sync"), ("melt_eng/dictionary", "melt_eng_sync")],
            RIME_ICE_CUSTOM_YAML,
        ),
        "melt_eng.custom.yaml": merge_custom_yaml(
            os.path.join(rime_dir, "melt_eng.custom.yaml"),
            [("translator/dictionary", "melt_eng_sync")],
            MELT_ENG_CUSTOM_YAML,
        ),
    }
    for fname, new_bytes in dict_files.items():
        fpath = os.path.join(rime_dir, fname)
        old_hash = sha256_file(fpath)
        new_hash = hashlib.sha256(new_bytes).hexdigest()
        if old_hash != new_hash:
            with open(fpath, "wb") as f:
                f.write(new_bytes)
            changed = True
    return changed


def trigger_deploy(dev: str):
    if dev == "windows":
        candidates = [
            r"C:\Program Files\Rime\weasel-0.17.4\WeaselDeployer.exe",
            r"C:\Program Files (x86)\Rime\weasel-0.17.4\WeaselDeployer.exe",
        ]
        # Also glob any installed weasel version
        base = r"C:\Program Files\Rime"
        if os.path.isdir(base):
            for entry in sorted(os.listdir(base), reverse=True):
                exe = os.path.join(base, entry, "WeaselDeployer.exe")
                if os.path.exists(exe) and exe not in candidates:
                    candidates.insert(0, exe)
        for exe in candidates:
            if os.path.exists(exe):
                print(f"Deploying Weasel via {exe} /deploy ...")
                subprocess.run([exe, "/deploy"], timeout=90, check=False)
                return
        print("WARN: WeaselDeployer.exe not found; please deploy manually.")
    else:
        sq = "/Library/Input Methods/Squirrel.app/Contents/MacOS/Squirrel"
        if os.path.exists(sq):
            print("Deploying Squirrel --reload ...")
            subprocess.run([sq, "--reload"], timeout=60, check=False)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--force-deploy", action="store_true")
    parser.add_argument("--no-deploy", action="store_true")
    args = parser.parse_args()

    dev, rime_dir, userdb_txts = detect_platform()
    os.makedirs(rime_dir, exist_ok=True)
    token = load_token()
    hub = pick_hub_url()
    print(f"Connected to {hub} (device={dev}, rime_dir={rime_dir})")

    # 1. Push local personal phrases & receive latest manifest
    local_phrases = harvest_local_phrases(rime_dir, userdb_txts)
    res = http_json(f"{hub}/api/v1/rime/personal/sync", token, {"device": dev, "phrases": local_phrases})
    manifest = res.get("manifest", {})
    files_meta = manifest.get("files", {})

    # 2. Download any changed managed dict files
    changed_files = []
    for fname, info in files_meta.items():
        fpath = os.path.join(rime_dir, fname)
        remote_sha = info.get("sha256", "")
        if remote_sha and sha256_file(fpath) == remote_sha:
            continue
        raw = http_bytes(f"{hub}/api/v1/rime/file/{fname}", token)
        tmp = fpath + ".tmp"
        with open(tmp, "wb") as f:
            f.write(raw)
        os.replace(tmp, fpath)
        changed_files.append(f"{fname}({info.get('entries', 0)})")

    # 3. Ensure rime_ice_sync / melt_eng_sync wrapper configs are mounted
    wrapper_changed = ensure_wrapper_files(rime_dir)

    print(
        f"Sync done: pushed={len(local_phrases)} personal phrases, "
        f"updated_dicts={changed_files or 'none'}, wrapper_changed={wrapper_changed}, "
        f"hotwords_at={manifest.get('hotwords_updated_at')}"
    )

    if not args.no_deploy and (changed_files or wrapper_changed or args.force_deploy):
        trigger_deploy(dev)


if __name__ == "__main__":
    main()
