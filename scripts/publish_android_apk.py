#!/usr/bin/env python3
"""
Publish a newly built Android arm64-v8a APK to Ubuntu 3080 SpeakMore Hub (:8795)
so the phone can check & auto-install updates directly inside SpeakMore Settings.

Usage:
  python scripts/publish_android_apk.py --code 10 --name v10 --notes "修复 14 键卡顿 + 内置自动更新"
"""
import argparse
import hashlib
import json
import os
import subprocess
import time

DEFAULT_APK = r"C:\Users\13116\IdeaProjects\trime-speakmore\app\build\outputs\apk\debug\com.osfans.trime-v3.3.12-0-ge09ac71-arm64-v8a-debug.apk"
SSH_KEY = os.path.expanduser(r"~/.ssh/id_ed25519_newpc")
UBU = "yanming41@10.10.0.2"


def main():
    p = argparse.ArgumentParser()
    p.add_argument("--apk", default=DEFAULT_APK)
    p.add_argument("--code", type=int, required=True)
    p.add_argument("--name", required=True)
    p.add_argument("--notes", default="")
    args = p.parse_args()

    if not os.path.exists(args.apk):
        raise SystemExit(f"APK not found: {args.apk}")

    raw = open(args.apk, "rb").read()
    sha = hashlib.sha256(raw).hexdigest()
    meta = {
        "version_code": args.code,
        "version_name": args.name,
        "sha256": sha,
        "size_bytes": len(raw),
        "changelog": args.notes,
        "published_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
    }

    subprocess.run(
        ["ssh", "-i", SSH_KEY, UBU, "mkdir -p ~/.gpu/work/speakmore_hub/apk"],
        check=True,
    )
    subprocess.run(
        ["scp", "-i", SSH_KEY, args.apk, f"{UBU}:~/.gpu/work/speakmore_hub/apk/latest.apk.tmp"],
        check=True,
    )
    meta_bytes = (json.dumps(meta, ensure_ascii=False, indent=2) + "\n").encode("utf-8")
    subprocess.run(
        [
            "ssh",
            "-i",
            SSH_KEY,
            UBU,
            "mv ~/.gpu/work/speakmore_hub/apk/latest.apk.tmp ~/.gpu/work/speakmore_hub/apk/latest.apk && cat > ~/.gpu/work/speakmore_hub/apk/latest.json",
        ],
        input=meta_bytes,
        check=True,
    )
    print(f"Published {args.name} (code={args.code}, {len(raw)/1024/1024:.2f} MB, sha256={sha[:12]}...) to {UBU}:8795")


if __name__ == "__main__":
    main()
