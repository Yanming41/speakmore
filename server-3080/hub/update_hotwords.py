#!/usr/bin/env python3
"""
Weekly/on-demand Rime Hotwords & Upstream Dictionary Updater for SpeakMore Hub (3080).

Sources:
1. Sogou official live cell dictionaries (.scel):
   - id=4     : 网络流行新词【官方推荐】 (Internet Buzzwords)
   - id=15125 : 计算机词汇大全【官方推荐】 (Computer Science / Tech)
2. Upstream iDvel/rime-ice (GitHub main branch):
   - en_dicts/en_ext.dict.yaml (Latest English tech/AI/brand terms)
   - cn_dicts/others.dict.yaml (Latest misc/hot Chinese words)

Outputs into <HUB_DIR>/rime_bundle/:
  - speakmore_hotwords.dict.yaml     (Chinese hotwords, weight balanced so rime_ice daily words stay #1)
  - speakmore_hotwords_en.dict.yaml  (Latest upstream English tech terms)
  - hotwords_meta.json               (Timestamps, source stats, SHA-256)
"""
import hashlib
import json
import os
import re
import struct
import time
import urllib.request

HUB_DIR = os.environ.get("SPEAKMORE_HUB_DIR", os.path.expanduser("~/.gpu/work/speakmore_hub"))
BUNDLE_DIR = os.path.join(HUB_DIR, "rime_bundle")
META_PATH = os.path.join(BUNDLE_DIR, "hotwords_meta.json")

SOGOU_CELLS = [
    ("sogou_hot_4", "网络流行新词（每周更新）", "https://pinyin.sogou.com/d/dict/download_cell.php?id=4&name=hot"),
    ("sogou_cs_15117", "计算机词汇大全", "https://pinyin.sogou.com/d/dict/download_cell.php?id=15117&name=cs"),
]

RIME_ICE_RAW_URLS = {
    "en_ext": "https://raw.githubusercontent.com/iDvel/rime-ice/main/en_dicts/en_ext.dict.yaml",
    "cn_others": "https://raw.githubusercontent.com/iDvel/rime-ice/main/cn_dicts/others.dict.yaml",
}

CJK_ONLY_RE = re.compile(r"^[\u4e00-\u9fff]{2,8}$")
PY_VALID_RE = re.compile(r"^[a-z]+( [a-z]+)*$")


def fetch_bytes(url: str, timeout: int = 20) -> bytes:
    req = urllib.request.Request(
        url,
        headers={
            "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/126.0 Safari/537.36",
            "Accept": "*/*",
        },
    )
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return resp.read()


def parse_scel(data: bytes) -> list[tuple[str, str, int]]:
    """Pure-Python Sogou .scel binary parser -> list of (word, pinyin_spaced, raw_freq)."""
    if len(data) < 0x2628 or data[:4] != b"\x40\x15\x00\x00":
        raise ValueError(f"Invalid .scel header: {data[:8]!r}")

    # 1. Parse pinyin table starting at 0x1540 (end depends on b[4]: 0x44->0x2628, 0x45->0x26c4)
    word_offset = 0x26C4 if data[4] == 0x45 else 0x2628
    py_table: dict[int, str] = {}
    pos = 0x1540
    if data[pos : pos + 4] == b"\x9d\x01\x00\x00":
        pos += 4
    while pos + 4 <= word_offset:
        idx, length = struct.unpack_from("<HH", data, pos)
        pos += 4
        if pos + length > word_offset:
            break
        py = data[pos : pos + length].decode("utf-16le", errors="ignore").strip().lower()
        pos += length
        py_table[idx] = py

    # 2. Parse Chinese word table starting at word_offset
    entries: list[tuple[str, str, int]] = []
    pos = word_offset
    n = len(data)
    while pos + 4 <= n:
        same, py_bytes_len = struct.unpack_from("<HH", data, pos)
        pos += 4
        if py_bytes_len == 0 or pos + py_bytes_len > n:
            break
        py_indices = struct.unpack_from(f"<{py_bytes_len // 2}H", data, pos)
        pos += py_bytes_len
        py_parts = [py_table.get(i, "") for i in py_indices]
        py_str = " ".join(p for p in py_parts if p)

        for _ in range(same):
            if pos + 2 > n:
                break
            word_len = struct.unpack_from("<H", data, pos)[0]
            pos += 2
            if pos + word_len > n:
                break
            word = data[pos : pos + word_len].decode("utf-16le", errors="ignore").strip()
            pos += word_len
            if pos + 2 > n:
                break
            ext_len = struct.unpack_from("<H", data, pos)[0]
            pos += 2
            if pos + ext_len > n:
                break
            freq = struct.unpack_from("<H", data, pos)[0] if ext_len >= 2 else 1
            pos += ext_len
            if word and py_str:
                entries.append((word, py_str, freq))
    return entries


def parse_rime_dict_text(text: str) -> list[tuple[str, str, int]]:
    out: list[tuple[str, str, int]] = []
    in_body = False
    for raw in text.splitlines():
        line = raw.strip()
        if not in_body:
            if line == "...":
                in_body = True
            continue
        if not line or line.startswith("#") or "\t" not in line:
            continue
        parts = line.split("\t")
        word = parts[0].strip()
        code = parts[1].strip() if len(parts) >= 2 else ""
        weight = 100
        if len(parts) >= 3 and parts[2].strip().isdigit():
            weight = int(parts[2].strip())
        if word and code:
            out.append((word, code, weight))
    return out


def sha256_bytes(b: bytes) -> str:
    return hashlib.sha256(b).hexdigest()


def write_dict_yaml(path: str, name: str, entries: list[tuple[str, str, int]], comment: str) -> dict:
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
    return {"entries": len(entries), "sha256": sha256_bytes(payload), "bytes": len(payload)}


def run_update() -> dict:
    os.makedirs(BUNDLE_DIR, exist_ok=True)
    cn_map: dict[tuple[str, str], int] = {}
    en_map: dict[tuple[str, str], int] = {}
    source_stats: dict[str, dict] = {}

    # 1. Fetch Sogou cell dicts
    for sid, label, url in SOGOU_CELLS:
        try:
            raw = fetch_bytes(url, timeout=25)
            parsed = parse_scel(raw)
            kept = 0
            for word, py, freq in parsed:
                # Normalize ü -> v for Rime compatibility
                py_norm = py.replace("ü", "v")
                if not CJK_ONLY_RE.match(word):
                    continue
                if not PY_VALID_RE.match(py_norm):
                    continue
                # Ensure syllable count matches char count
                if len(py_norm.split(" ")) != len(word):
                    continue
                # Modest weight (20..120) so hotwords appear readily without drowning rime_ice base words
                w = min(120, max(20, int(20 + (freq % 100))))
                key = (word, py_norm)
                if key not in cn_map or w > cn_map[key]:
                    cn_map[key] = w
                kept += 1
            source_stats[sid] = {"ok": True, "label": label, "raw": len(parsed), "kept": kept}
        except Exception as e:
            source_stats[sid] = {"ok": False, "label": label, "error": str(e)}

    # 2. Fetch upstream rime-ice en_ext & cn_others
    try:
        en_raw = fetch_bytes(RIME_ICE_RAW_URLS["en_ext"], timeout=25).decode("utf-8", errors="ignore")
        en_entries = parse_rime_dict_text(en_raw)
        for word, code, w in en_entries:
            en_map[(word, code)] = max(en_map.get((word, code), 0), min(w, 200))
        source_stats["rime_ice_en_ext"] = {"ok": True, "kept": len(en_entries)}
    except Exception as e:
        source_stats["rime_ice_en_ext"] = {"ok": False, "error": str(e)}

    try:
        cn_raw = fetch_bytes(RIME_ICE_RAW_URLS["cn_others"], timeout=25).decode("utf-8", errors="ignore")
        cn_entries = parse_rime_dict_text(cn_raw)
        kept = 0
        for word, code, w in cn_entries:
            if CJK_ONLY_RE.match(word) and PY_VALID_RE.match(code):
                key = (word, code)
                cn_map[key] = max(cn_map.get(key, 0), min(w, 100))
                kept += 1
        source_stats["rime_ice_cn_others"] = {"ok": True, "kept": kept}
    except Exception as e:
        source_stats["rime_ice_cn_others"] = {"ok": False, "error": str(e)}

    # Sort deterministically for clean SHA-256 diffs
    cn_sorted = sorted([(w, py, wt) for (w, py), wt in cn_map.items()], key=lambda x: (-x[2], x[1], x[0]))
    en_sorted = sorted([(w, cd, wt) for (w, cd), wt in en_map.items()], key=lambda x: (x[1].lower(), x[0]))

    cn_info = write_dict_yaml(
        os.path.join(BUNDLE_DIR, "speakmore_hotwords.dict.yaml"),
        "speakmore_hotwords",
        cn_sorted,
        "Auto-updated weekly from Sogou Hotwords + CS + rime-ice upstream",
    )
    en_info = write_dict_yaml(
        os.path.join(BUNDLE_DIR, "speakmore_hotwords_en.dict.yaml"),
        "speakmore_hotwords_en",
        en_sorted,
        "Auto-updated weekly from rime-ice upstream en_ext",
    )

    meta = {
        "updated_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "sources": source_stats,
        "files": {
            "speakmore_hotwords.dict.yaml": cn_info,
            "speakmore_hotwords_en.dict.yaml": en_info,
        },
    }
    tmp = META_PATH + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(meta, f, ensure_ascii=False, indent=2)
    os.replace(tmp, META_PATH)
    return meta


if __name__ == "__main__":
    res = run_update()
    print(json.dumps(res, ensure_ascii=False, indent=2))
