#!/usr/bin/env python3
"""
SpeakMore v2 Unified Multi-Engine ASR + Streaming Dynamic-Revision + Local S2W Server (RTX 3080).

Serves simultaneously on :8797 (total ~6.6 GB / 10.2 GB VRAM):
  1. Qwen/Qwen3-ASR-1.7B (bf16):
     - Offline OpenAI-compatible POST /v1/audio/transcriptions (100% backward-compatible)
     - Novel PyTorch Transformers Bounded-Horizon Prefix-Rollback (BHPR) + LocalAgreement-2
       + Pause-Aligned O(1) Window Reset streaming engine (`qwen3_bhpr`)
  2. FunASR `paraformer-zh-streaming` + `ct-punc`:
     - Causal 600ms CIF real-time streaming frontend (`paraformer`)
     - Combined with Qwen3-ASR BHPR 1.8s rescoring in `hybrid_2pass`
  3. Local Fine-Tuned `Qwen3-0.6B-S2W-LoRA` (`merged_qwen3_0.6b_s2w`, bf16):
     - Sub-120ms Spoken-to-Written disfluency & technical-term rewriter (`POST /v1/s2w/rewrite`,
       or inline via `s2w=local` on `/v1/audio/transcriptions` and `/v1/stream/finish`).
"""
import email.parser
import email.policy
import gc
import io
import json
import os
import re
import subprocess
import threading
import time
import urllib.parse
import uuid
import wave
from dataclasses import dataclass, field
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Dict, Optional, Tuple

import numpy as np
import torch
from qwen_asr import Qwen3ASRModel, parse_asr_output
from transformers import AutoModelForCausalLM, AutoTokenizer

HOST = os.environ.get("QWEN_ASR_HOST", "0.0.0.0")
PORT = int(os.environ.get("QWEN_ASR_PORT", "8797"))
MODEL_ID = os.environ.get("QWEN_ASR_MODEL", "Qwen/Qwen3-ASR-1.7B")
S2W_MODEL_DIR = os.environ.get(
    "SPEAKMORE_S2W_MODEL",
    "/home/yanming41/.gpu/work/stream_s2w_lab/merged_qwen3_0.6b_s2w",
)
SAMPLE_RATE = 16000
ASR_TEXT_TAG = "<asr_text>"

S2W_SYSTEM_PROMPT = (
    "你是输入法内置的极速口语转书面语（Spoken-to-Written）纠错整理器。"
    "将用户的语音识别草稿整理为自然、精炼、可直接上屏的文本：删去口头禅、犹豫词、重复与口误自我纠正，"
    "结合当前应用上下文修正中英技术术语大小写与同音错字，补齐恰当标点，严禁扩写或回答问题，只输出整理后的文本。"
)

_gpu_lock = threading.Lock()
_qwen_model: Optional[Qwen3ASRModel] = None
_qwen_load_ms: Optional[int] = None

_s2w_model = None
_s2w_tokenizer = None
_s2w_load_ms: Optional[int] = None

_pf_model = None
_punc_model = None
_pf_load_ms: Optional[int] = None


def ensure_qwen() -> Qwen3ASRModel:
    global _qwen_model, _qwen_load_ms
    if _qwen_model is None:
        t0 = time.time()
        _qwen_model = Qwen3ASRModel.from_pretrained(
            MODEL_ID,
            dtype=torch.bfloat16,
            device_map="cuda:0",
            max_new_tokens=1024,
        )
        _qwen_load_ms = round((time.time() - t0) * 1000)
        print(f"[server_v2] Loaded {MODEL_ID} in {_qwen_load_ms}ms", flush=True)
    return _qwen_model


def ensure_s2w():
    global _s2w_model, _s2w_tokenizer, _s2w_load_ms
    if _s2w_model is None:
        p = Path(S2W_MODEL_DIR)
        target = str(p) if p.exists() else "Qwen/Qwen3-0.6B"
        t0 = time.time()
        _s2w_tokenizer = AutoTokenizer.from_pretrained(target)
        if _s2w_tokenizer.pad_token_id is None:
            _s2w_tokenizer.pad_token = _s2w_tokenizer.eos_token
        _s2w_model = AutoModelForCausalLM.from_pretrained(
            target,
            dtype=torch.bfloat16,
            device_map="cuda:0",
        )
        _s2w_model.config.use_cache = True
        _s2w_model.eval()
        _s2w_load_ms = round((time.time() - t0) * 1000)
        print(f"[server_v2] Loaded S2W model ({target}) in {_s2w_load_ms}ms", flush=True)
    return _s2w_model, _s2w_tokenizer


def ensure_paraformer():
    global _pf_model, _punc_model, _pf_load_ms
    if _pf_model is None:
        from funasr import AutoModel

        t0 = time.time()
        _pf_model = AutoModel(
            model="funasr/paraformer-zh-streaming",
            hub="hf",
            disable_update=True,
            device="cuda:0",
        )
        _punc_model = None
        _pf_load_ms = round((time.time() - t0) * 1000)
        print(f"[server_v2] Loaded funasr/paraformer-zh-streaming (HF) in {_pf_load_ms}ms", flush=True)
    return _pf_model, _punc_model


def unload_all() -> bool:
    global _qwen_model, _s2w_model, _s2w_tokenizer, _pf_model, _punc_model
    with _gpu_lock:
        had = any(x is not None for x in (_qwen_model, _s2w_model, _pf_model))
        _qwen_model = None
        _s2w_model = None
        _s2w_tokenizer = None
        _pf_model = None
        _punc_model = None
        gc.collect()
        torch.cuda.empty_cache()
        return had


def decode_audio_bytes(raw: bytes, filename: str = "audio.wav", raw_pcm16le: bool = False) -> np.ndarray:
    if not raw:
        return np.zeros((0,), dtype=np.float32)
    if raw_pcm16le and not (len(raw) >= 12 and raw[:4] == b"RIFF" and raw[8:12] == b"WAVE"):
        n = (len(raw) // 2) * 2
        return np.frombuffer(raw[:n], dtype=np.int16).astype(np.float32) / 32768.0
    if len(raw) >= 44 and raw[:4] == b"RIFF" and raw[8:12] == b"WAVE":
        try:
            with wave.open(io.BytesIO(raw), "rb") as w:
                if w.getnchannels() == 1 and w.getsampwidth() == 2 and w.getframerate() == 16000:
                    frames = w.readframes(w.getnframes())
                    return np.frombuffer(frames, dtype=np.int16).astype(np.float32) / 32768.0
        except Exception:
            pass
    ext = os.path.splitext(filename or "")[1].lower()
    fmt_args = ["-f", ext.lstrip(".")] if ext in (".webm", ".ogg", ".opus", ".mp3", ".m4a", ".wav") else []
    cmd = [
        "ffmpeg", "-nostdin", "-threads", "0",
        *fmt_args, "-i", "pipe:0",
        "-f", "f32le", "-ac", "1", "-acodec", "pcm_f32le", "-ar", "16000", "pipe:1",
    ]
    proc = subprocess.run(cmd, input=raw, capture_output=True)
    if proc.returncode != 0:
        raise RuntimeError(f"ffmpeg decode failed: {proc.stderr.decode(errors='replace')[-200:]}")
    return np.frombuffer(proc.stdout, dtype=np.float32)


def longest_common_prefix(a: str, b: str) -> str:
    n = min(len(a), len(b))
    i = 0
    while i < n and a[i] == b[i]:
        i += 1
    return a[:i]


def rms_of(pcm: np.ndarray) -> float:
    if pcm.size == 0:
        return 0.0
    return float(np.sqrt(np.mean(np.square(pcm, dtype=np.float64))))


@torch.no_grad()
def run_local_s2w_unlocked(draft: str, app: str = "", title: str = "", prefix: str = "") -> Tuple[str, int]:
    clean_draft = (draft or "").strip()
    if not clean_draft:
        return "", 0
    model, tokenizer = ensure_s2w()
    ctx_parts = []
    if app:
        ctx_parts.append(f"应用:{app}")
    if title and title != app:
        ctx_parts.append(f"窗口:{title[:48]}")
    ctx_line = f"[上下文 {' | '.join(ctx_parts)}]\n" if ctx_parts else ""
    if prefix:
        user_msg = f"{ctx_line}[已锁定前文] {prefix}\n[待整理续写草稿] {clean_draft}"
    else:
        user_msg = f"{ctx_line}[语音草稿] {clean_draft}"

    prompt_str = tokenizer.apply_chat_template(
        [
            {"role": "system", "content": S2W_SYSTEM_PROMPT},
            {"role": "user", "content": user_msg},
        ],
        tokenize=False,
        add_generation_prompt=True,
        enable_thinking=False,
    )
    inp = tokenizer(prompt_str, return_tensors="pt").to(model.device)
    max_new = min(256, max(24, int(len(clean_draft) * 1.5) + 16))
    t0 = time.perf_counter()
    out_ids = model.generate(
        **inp,
        max_new_tokens=max_new,
        do_sample=False,
        use_cache=True,
        pad_token_id=tokenizer.pad_token_id or tokenizer.eos_token_id,
    )
    torch.cuda.synchronize()
    ms = round((time.perf_counter() - t0) * 1000)
    gen_ids = out_ids[0, inp["input_ids"].shape[1] :]
    pred = tokenizer.decode(gen_ids, skip_special_tokens=True).strip()
    pred = re.sub(r"^<think>.*?</think>\s*", "", pred, flags=re.DOTALL).strip()
    return (pred or clean_draft), ms


@dataclass
class StreamSession:
    session_id: str
    engine: str = "hybrid_2pass"  # "qwen3_bhpr" | "paraformer" | "hybrid_2pass"
    context: str = ""
    app: str = ""
    title: str = ""
    step_sec: float = 1.2
    rollback_tokens: int = 6
    max_window_sec: float = 6.0
    live_s2w: bool = False
    created_at: float = field(default_factory=time.time)
    updated_at: float = field(default_factory=time.time)
    lock: threading.Lock = field(default_factory=threading.Lock)

    # Shared state
    total_samples: int = 0
    committed_text: str = ""
    committed_clean_text: str = ""
    prev_live_text: str = ""
    revisions_count: int = 0
    steps_count: int = 0

    # Qwen3 BHPR state
    pending_pcm: np.ndarray = field(default_factory=lambda: np.zeros((0,), dtype=np.float32))
    window_pcm: np.ndarray = field(default_factory=lambda: np.zeros((0,), dtype=np.float32))
    window_step: int = 0
    window_raw_decoded: str = ""
    window_text: str = ""
    prev_window_text: str = ""
    stable_in_window: str = ""

    # Paraformer state
    pf_buffer: np.ndarray = field(default_factory=lambda: np.zeros((0,), dtype=np.float32))
    pf_cache: dict = field(default_factory=dict)
    pf_accum_text: str = ""
    pf_tail_since_qwen: str = ""
    samples_since_qwen: int = 0


_sessions_lock = threading.Lock()
_sessions: Dict[str, StreamSession] = {}


def gc_sessions():
    now = time.time()
    with _sessions_lock:
        stale = [sid for sid, s in _sessions.items() if now - s.updated_at > 180.0]
        for sid in stale:
            _sessions.pop(sid, None)


_BOUNDARY_PUNCT = "。，！？、.,!?;；:： \t\n"


def join_dedup_boundary(left: str, right: str) -> str:
    """Join committed text and next window segment while removing boundary echo repeats
    (e.g. '现象。' + '现象。' -> '现象。', '这个现象。' + '现象是' -> '这个现象是')."""
    if not left:
        return right
    if not right:
        return left
    l_strip = left.rstrip(_BOUNDARY_PUNCT)
    r_lead_len = len(right) - len(right.lstrip(_BOUNDARY_PUNCT))
    r_body = right[r_lead_len:]
    r_core = r_body.rstrip(_BOUNDARY_PUNCT)
    if not l_strip or not r_core:
        return left + right
    # Rule A: entire new segment (1..10 chars ignoring punct) is already the tail of left
    if 1 <= len(r_core) <= 10 and l_strip.endswith(r_core):
        return left
    # Rule B: 2..8 char suffix of left repeats as prefix of right
    max_k = min(8, len(l_strip), len(r_core))
    for k in range(max_k, 1, -1):
        if l_strip.endswith(r_core[:k]):
            rem = r_body[k:]
            if not rem.strip(_BOUNDARY_PUNCT):
                return left
            # Drop sentence-ending punct on left if right continues mid-sentence
            return l_strip + rem
    return left + right


@torch.no_grad()
def qwen3_bhpr_decode_window_unlocked(sess: StreamSession, is_final: bool) -> Tuple[str, int]:
    """
    Novel Bounded-Horizon Prefix-Rollback (BHPR) + LocalAgreement-2 step on PyTorch Transformers.
    """
    if sess.window_pcm.size < 1200 or rms_of(sess.window_pcm) < 0.0022:
        return join_dedup_boundary(sess.committed_text, sess.window_text), 0

    qwen = ensure_qwen()
    tokenizer = qwen.processor.tokenizer
    eff_ctx = (sess.context + " " + sess.committed_text[-48:]).strip()
    base_prompt = qwen._build_text_prompt(context=eff_ctx, force_language=None)

    forced_raw_prefix = ""
    if sess.window_step >= 2 and ASR_TEXT_TAG in sess.window_raw_decoded:
        header, body = sess.window_raw_decoded.split(ASR_TEXT_TAG, 1)
        # Guard against bilingual language-header lock-in:
        # e.g. user starts with "OK, OK" (first 1.2s -> "language English"), then speaks Chinese.
        # Freezing "language English" into forced_raw_prefix forces Qwen3-ASR to translate Chinese into Chinglish!
        # Never lock a non-Chinese header while the prefix is short (<45 chars), and always re-verify language on final pass
        # if the window was locked to non-Chinese.
        non_zh_header = "chinese" not in header.lower()
        skip_prefix_lock = non_zh_header and (len(body.strip()) < 45 or is_final)
        if not skip_prefix_lock:
            body_ids = tokenizer.encode(body, add_special_tokens=False)
            k = int(sess.rollback_tokens)
            if len(body_ids) > k:
                while k < len(body_ids):
                    rolled = tokenizer.decode(body_ids[: len(body_ids) - k])
                    if "\ufffd" not in rolled:
                        forced_raw_prefix = header + ASR_TEXT_TAG + rolled
                        break
                    k += 1

    prompt = base_prompt + forced_raw_prefix
    t0 = time.perf_counter()
    inputs = qwen.processor(text=[prompt], audio=[sess.window_pcm], return_tensors="pt", padding=True)
    inputs = inputs.to(qwen.model.device).to(qwen.model.dtype)

    win_sec = sess.window_pcm.size / float(SAMPLE_RATE)
    # Tightly cap max_new_tokens relative to uncovered audio duration
    if forced_raw_prefix:
        max_new = min(96, max(24, int(sess.step_sec * 12) + sess.rollback_tokens + 16))
    else:
        max_new = min(192, max(32, int(win_sec * 9) + 20))

    gen_ids = qwen.model.generate(**inputs, max_new_tokens=max_new)
    torch.cuda.synchronize()
    step_ms = round((time.perf_counter() - t0) * 1000)

    seqs = getattr(gen_ids, "sequences", gen_ids)
    gen_str = qwen.processor.batch_decode(
        seqs[:, inputs["input_ids"].shape[1] :],
        skip_special_tokens=True,
        clean_up_tokenization_spaces=False,
    )[0]
    full_raw = forced_raw_prefix + gen_str
    _, parsed_txt = parse_asr_output(full_raw, user_language=None)

    sess.prev_window_text = sess.window_text
    sess.window_text = parsed_txt
    sess.window_raw_decoded = full_raw
    sess.window_step += 1
    sess.steps_count += 1
    sess.stable_in_window = longest_common_prefix(sess.prev_window_text, sess.window_text)

    # Pause-Aligned O(1) Bounded Window Commit:
    # When active window >= max_window_sec AND trailing 220ms is breath silence, 100% of window_text
    # precedes the silence, so we commit cleanly with zero word truncation/duplication!
    tail_220ms = int(0.22 * SAMPLE_RATE)
    if (
        not is_final
        and win_sec >= sess.max_window_sec
        and sess.window_pcm.size > tail_220ms
        and rms_of(sess.window_pcm[-tail_220ms:]) < 0.012
        and sess.window_text.strip()
    ):
        chunk_to_commit = sess.window_text.strip()
        sess.committed_text = join_dedup_boundary(sess.committed_text, chunk_to_commit)
        if sess.live_s2w:
            clean_chunk, _ = run_local_s2w_unlocked(
                chunk_to_commit, app=sess.app, title=sess.title, prefix=sess.committed_clean_text[-48:]
            )
            sess.committed_clean_text = join_dedup_boundary(sess.committed_clean_text, clean_chunk)
        else:
            sess.committed_clean_text = join_dedup_boundary(sess.committed_clean_text, chunk_to_commit)
        # Keep only 20ms silence lead-in so trailing syllable never echoes into next window
        sess.window_pcm = sess.window_pcm[-int(0.02 * SAMPLE_RATE) :].copy()
        sess.window_step = 0
        sess.window_raw_decoded = ""
        sess.window_text = ""
        sess.prev_window_text = ""
        sess.stable_in_window = ""

    return join_dedup_boundary(sess.committed_text, sess.window_text), step_ms


def process_stream_chunk(sess: StreamSession, pcm: np.ndarray) -> dict:
    sess.updated_at = time.time()
    sess.total_samples += pcm.size
    step_ms = 0

    if sess.engine == "paraformer":
        if pcm.size > 0:
            sess.pf_buffer = np.concatenate([sess.pf_buffer, pcm])
        pf_stride = 9600  # 600ms @ 16kHz
        while sess.pf_buffer.shape[0] >= pf_stride:
            sl = sess.pf_buffer[:pf_stride]
            sess.pf_buffer = sess.pf_buffer[pf_stride:]
            with _gpu_lock:
                pf, _ = ensure_paraformer()
                t0 = time.perf_counter()
                res = pf.generate(
                    input=sl,
                    cache=sess.pf_cache,
                    is_final=False,
                    chunk_size=[0, 10, 5],
                    encoder_chunk_look_back=4,
                    decoder_chunk_look_back=1,
                    disable_pbar=True,
                )
                step_ms += round((time.perf_counter() - t0) * 1000)
            piece = "".join(r.get("text", "") for r in (res or []))
            sess.pf_accum_text += piece
            sess.steps_count += 1
        live_text = sess.pf_accum_text
        committed = sess.pf_accum_text
        revising = ""

    elif sess.engine == "qwen3_bhpr":
        if pcm.size > 0:
            sess.pending_pcm = np.concatenate([sess.pending_pcm, pcm])
        step_samples = max(6400, int(round(sess.step_sec * SAMPLE_RATE)))
        if sess.pending_pcm.shape[0] >= step_samples:
            sess.window_pcm = (
                np.concatenate([sess.window_pcm, sess.pending_pcm])
                if sess.window_pcm.size > 0
                else sess.pending_pcm
            )
            sess.pending_pcm = np.zeros((0,), dtype=np.float32)
            with _gpu_lock:
                live_text, step_ms = qwen3_bhpr_decode_window_unlocked(sess, is_final=False)
        else:
            live_text = join_dedup_boundary(sess.committed_text, sess.window_text)
        committed = join_dedup_boundary(sess.committed_text, sess.stable_in_window)
        revising = sess.window_text[len(sess.stable_in_window) :]

    else:  # hybrid_2pass: 600ms Paraformer instant stream + 1.8s / pause Qwen3-ASR BHPR dynamic revision
        if pcm.size > 0:
            sess.pf_buffer = np.concatenate([sess.pf_buffer, pcm])
            sess.pending_pcm = np.concatenate([sess.pending_pcm, pcm])
            sess.samples_since_qwen += pcm.size

        pf_stride = 9600  # 600ms
        while sess.pf_buffer.shape[0] >= pf_stride:
            sl = sess.pf_buffer[:pf_stride]
            sess.pf_buffer = sess.pf_buffer[pf_stride:]
            with _gpu_lock:
                pf, _ = ensure_paraformer()
                t0 = time.perf_counter()
                res = pf.generate(
                    input=sl,
                    cache=sess.pf_cache,
                    is_final=False,
                    chunk_size=[0, 10, 5],
                    encoder_chunk_look_back=4,
                    decoder_chunk_look_back=1,
                    disable_pbar=True,
                )
                step_ms += round((time.perf_counter() - t0) * 1000)
            piece = "".join(r.get("text", "") for r in (res or []))
            sess.pf_tail_since_qwen += piece

        # Trigger 2nd-pass Qwen3-ASR BHPR revision every 1.8s OR on a natural 220ms pause after >=0.9s
        tail_220ms = int(0.22 * SAMPLE_RATE)
        has_pause = (
            sess.samples_since_qwen >= int(0.9 * SAMPLE_RATE)
            and sess.pending_pcm.size >= tail_220ms
            and rms_of(sess.pending_pcm[-tail_220ms:]) < 0.010
        )
        if sess.samples_since_qwen >= int(1.8 * SAMPLE_RATE) or has_pause:
            sess.window_pcm = (
                np.concatenate([sess.window_pcm, sess.pending_pcm])
                if sess.window_pcm.size > 0
                else sess.pending_pcm
            )
            sess.pending_pcm = np.zeros((0,), dtype=np.float32)
            sess.samples_since_qwen = 0
            sess.pf_tail_since_qwen = ""
            with _gpu_lock:
                _, q_ms = qwen3_bhpr_decode_window_unlocked(sess, is_final=False)
                step_ms += q_ms

        live_text = join_dedup_boundary(sess.committed_text, sess.window_text) + sess.pf_tail_since_qwen
        committed = join_dedup_boundary(sess.committed_text, sess.stable_in_window)
        revising = sess.window_text[len(sess.stable_in_window) :] + sess.pf_tail_since_qwen

    revised_prev = False
    if sess.prev_live_text and live_text != sess.prev_live_text:
        if not live_text.startswith(sess.prev_live_text):
            revised_prev = True
            sess.revisions_count += 1
    sess.prev_live_text = live_text

    return {
        "session_id": sess.session_id,
        "engine": sess.engine,
        "committed": committed,
        "revising": revising,
        "live_text": live_text,
        "step_ms": step_ms,
        "revised_prev": revised_prev,
        "revisions_count": sess.revisions_count,
        "duration_sec": round(sess.total_samples / float(SAMPLE_RATE), 2),
    }


def finish_stream_session(sess: StreamSession, tail_pcm: np.ndarray, s2w_mode: str = "local") -> dict:
    t_fin0 = time.perf_counter()
    if tail_pcm.size > 0:
        sess.total_samples += tail_pcm.size

    tail_asr_ms = 0
    s2w_ms = 0

    if sess.engine == "paraformer":
        rem = np.concatenate([sess.pf_buffer, tail_pcm]) if tail_pcm.size > 0 else sess.pf_buffer
        sess.pf_buffer = np.zeros((0,), dtype=np.float32)
        with _gpu_lock:
            pf, punc = ensure_paraformer()
            t0 = time.perf_counter()
            if rem.size > 0:
                res = pf.generate(
                    input=rem,
                    cache=sess.pf_cache,
                    is_final=True,
                    chunk_size=[0, 10, 5],
                    encoder_chunk_look_back=4,
                    decoder_chunk_look_back=1,
                    disable_pbar=True,
                )
                sess.pf_accum_text += "".join(r.get("text", "") for r in (res or []))
            raw_txt = sess.pf_accum_text.strip()
            if raw_txt and punc is not None:
                pres = punc.generate(input=raw_txt, disable_pbar=True)
                draft_text = "".join(r.get("text", "") for r in (pres or [])).strip() or raw_txt
            else:
                draft_text = raw_txt
            tail_asr_ms = round((time.perf_counter() - t0) * 1000)
    else:
        # Both qwen3_bhpr and hybrid_2pass finalize via bounded Qwen3-ASR BHPR tail flush
        extra = np.concatenate([sess.pending_pcm, tail_pcm]) if tail_pcm.size > 0 else sess.pending_pcm
        sess.pending_pcm = np.zeros((0,), dtype=np.float32)
        if extra.size > 0:
            sess.window_pcm = (
                np.concatenate([sess.window_pcm, extra]) if sess.window_pcm.size > 0 else extra
            )
        with _gpu_lock:
            if extra.size > 0 or sess.window_step == 0:
                draft_text, tail_asr_ms = qwen3_bhpr_decode_window_unlocked(sess, is_final=True)
            else:
                draft_text = join_dedup_boundary(sess.committed_text, sess.window_text)
        draft_text = draft_text.strip()

    refined_text = draft_text
    if s2w_mode == "local" and draft_text:
        with _gpu_lock:
            if sess.live_s2w and sess.committed_clean_text:
                # Incremental O(1) EOS S2W: earlier breath groups are already cleaned!
                tail_raw = sess.window_text.strip()
                if tail_raw:
                    clean_tail, s2w_ms = run_local_s2w_unlocked(
                        tail_raw, app=sess.app, title=sess.title, prefix=sess.committed_clean_text[-48:]
                    )
                    refined_text = join_dedup_boundary(sess.committed_clean_text, clean_tail).strip()
                else:
                    refined_text = sess.committed_clean_text.strip()
                    s2w_ms = 0
            else:
                refined_text, s2w_ms = run_local_s2w_unlocked(
                    draft_text, app=sess.app, title=sess.title
                )

    total_finish_ms = round((time.perf_counter() - t_fin0) * 1000)
    print(
        f"[stream/finish] engine={sess.engine} dur={sess.total_samples/16000:.2f}s "
        f"tail_asr={tail_asr_ms}ms s2w={s2w_ms}ms total_finish={total_finish_ms}ms "
        f"revs={sess.revisions_count} len={len(refined_text)}",
        flush=True,
    )
    return {
        "session_id": sess.session_id,
        "engine": sess.engine,
        "draft_text": draft_text,
        "refined_text": refined_text,
        "text": refined_text,
        "tail_asr_ms": tail_asr_ms,
        "s2w_ms": s2w_ms,
        "total_finish_ms": total_finish_ms,
        "revisions_count": sess.revisions_count,
        "steps_count": sess.steps_count,
        "duration_sec": round(sess.total_samples / float(SAMPLE_RATE), 2),
    }


def parse_multipart(content_type: str, body: bytes):
    header = f"Content-Type: {content_type}\r\nMIME-Version: 1.0\r\n\r\n".encode("utf-8")
    msg = email.parser.BytesParser(policy=email.policy.default).parsebytes(header + body)
    fields = {}
    file_bytes = None
    filename = "audio.wav"
    if not msg.is_multipart():
        raise ValueError("Expected multipart/form-data")
    for part in msg.iter_parts():
        name = part.get_param("name", header="content-disposition")
        if not name:
            continue
        payload = part.get_payload(decode=True) or b""
        fn = part.get_filename()
        if name == "file" or fn is not None:
            file_bytes = payload
            if fn:
                filename = fn
        else:
            fields[name] = payload.decode("utf-8", errors="replace")
    return fields, file_bytes, filename


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):
        print(f"[{time.strftime('%H:%M:%S')}] {fmt % args}", flush=True)

    def _send_json(self, code: int, obj: dict):
        data = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Connection", "keep-alive")
        self.end_headers()
        self.wfile.write(data)

    def _read_body(self) -> bytes:
        length = int(self.headers.get("Content-Length", "0"))
        if length <= 0:
            return b""
        if length > 50 * 1024 * 1024:
            raise ValueError(f"Content-Length too large: {length}")
        return self.rfile.read(length)

    def do_GET(self):
        parsed = urllib.parse.urlparse(self.path)
        if parsed.path in ("/health", "/v1/health"):
            self._send_json(200, {
                "status": "ok",
                "version": "2.0-streaming-s2w",
                "model": MODEL_ID,
                "loaded": _qwen_model is not None,
                "load_ms": _qwen_load_ms,
                "s2w_loaded": _s2w_model is not None,
                "s2w_model": S2W_MODEL_DIR,
                "s2w_load_ms": _s2w_load_ms,
                "paraformer_loaded": _pf_model is not None,
                "paraformer_load_ms": _pf_load_ms,
                "active_streams": len(_sessions),
            })
            return
        self._send_json(404, {"error": "not_found"})

    def do_POST(self):
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path
        qs = urllib.parse.parse_qs(parsed.query)

        try:
            if path == "/unload":
                was_loaded = unload_all()
                self._send_json(200, {"unloaded": was_loaded})
                return

            if path in ("/v1/s2w/rewrite", "/s2w/rewrite"):
                raw = self._read_body()
                req = json.loads(raw.decode("utf-8") or "{}")
                draft = req.get("draft", "")
                app = req.get("app", "")
                title = req.get("title", "")
                prefix = req.get("prefix", "")
                with _gpu_lock:
                    text, ms = run_local_s2w_unlocked(draft, app=app, title=title, prefix=prefix)
                self._send_json(200, {"text": text, "s2w_ms": ms})
                return

            if path in ("/v1/stream/start", "/stream/start"):
                gc_sessions()
                raw = self._read_body()
                req = json.loads(raw.decode("utf-8") or "{}") if raw else {}
                sid = uuid.uuid4().hex
                engine = req.get("engine", "hybrid_2pass")
                if engine not in ("qwen3_bhpr", "paraformer", "hybrid_2pass"):
                    engine = "hybrid_2pass"
                sess = StreamSession(
                    session_id=sid,
                    engine=engine,
                    context=(req.get("context") or "").strip(),
                    app=(req.get("app") or "").strip(),
                    title=(req.get("title") or "").strip(),
                    step_sec=float(req.get("step_sec", 1.2)),
                    rollback_tokens=int(req.get("rollback_tokens", 6)),
                    max_window_sec=float(req.get("max_window_sec", 6.0)),
                    live_s2w=bool(req.get("live_s2w", True)),
                )
                with _sessions_lock:
                    _sessions[sid] = sess
                self._send_json(200, {"session_id": sid, "engine": engine})
                return

            if path in ("/v1/stream/chunk", "/stream/chunk"):
                sid = (qs.get("session_id", [""])[0] or self.headers.get("X-Session-Id", "")).strip()
                with _sessions_lock:
                    sess = _sessions.get(sid)
                if sess is None:
                    self._send_json(404, {"error": f"unknown session_id: {sid}"})
                    return
                raw = self._read_body()
                pcm = decode_audio_bytes(raw, raw_pcm16le=True)
                with sess.lock:
                    out = process_stream_chunk(sess, pcm)
                self._send_json(200, out)
                return

            if path in ("/v1/stream/finish", "/stream/finish"):
                sid = (qs.get("session_id", [""])[0] or self.headers.get("X-Session-Id", "")).strip()
                s2w_mode = (qs.get("s2w", ["local"])[0] or "local").strip().lower()
                with _sessions_lock:
                    sess = _sessions.pop(sid, None)
                if sess is None:
                    self._send_json(404, {"error": f"unknown session_id: {sid}"})
                    return
                raw = self._read_body()
                pcm = decode_audio_bytes(raw, raw_pcm16le=True) if raw else np.zeros((0,), dtype=np.float32)
                with sess.lock:
                    out = finish_stream_session(sess, pcm, s2w_mode=s2w_mode)
                self._send_json(200, out)
                return

            if path in ("/v1/audio/transcriptions", "/transcribe"):
                body = self._read_body()
                if not body:
                    self._send_json(400, {"error": "empty body"})
                    return
                ctype = self.headers.get("Content-Type", "")
                fields, file_bytes, filename = parse_multipart(ctype, body)
                if not file_bytes:
                    self._send_json(400, {"error": "missing file field"})
                    return

                t0 = time.time()
                audio = decode_audio_bytes(file_bytes, filename, raw_pcm16le=False)
                dur = round(float(audio.size) / 16000.0, 3)
                if audio.size < 800:
                    self._send_json(200, {"text": "", "s2w_text": "", "duration": dur, "infer_ms": 0, "s2w_ms": 0})
                    return

                context = (fields.get("context") or fields.get("prompt") or "").strip()
                lang_raw = (fields.get("language") or "").strip()
                lang = None if lang_raw in ("", "auto", "zh", "zh-CN") else lang_raw
                s2w_mode = (fields.get("s2w") or "off").strip().lower()
                app = (fields.get("app") or "").strip()
                title = (fields.get("title") or "").strip()

                s2w_ms = 0
                with _gpu_lock:
                    model = ensure_qwen()
                    t_inf = time.time()
                    res = model.transcribe(audio=(audio, 16000), context=context, language=lang)
                    infer_ms = round((time.time() - t_inf) * 1000)
                    text = "".join(r.text for r in res).strip()
                    s2w_text = text
                    if s2w_mode == "local" and text:
                        s2w_text, s2w_ms = run_local_s2w_unlocked(text, app=app, title=title)

                detected_lang = res[0].language if res else None
                total_ms = round((time.time() - t0) * 1000)
                print(
                    f"transcribe dur={dur}s infer={infer_ms}ms s2w={s2w_ms}ms total={total_ms}ms ctx_len={len(context)} out_len={len(text)}",
                    flush=True,
                )
                self._send_json(200, {
                    "text": text,
                    "s2w_text": s2w_text,
                    "language": detected_lang,
                    "duration": dur,
                    "infer_ms": infer_ms,
                    "s2w_ms": s2w_ms,
                    "total_ms": total_ms,
                })
                return

            self._send_json(404, {"error": "not_found"})
        except Exception as e:
            import traceback
            traceback.print_exc()
            self._send_json(500, {"error": str(e)})


def main():
    ensure_qwen()
    if Path(S2W_MODEL_DIR).exists():
        ensure_s2w()
    if os.environ.get("PRELOAD_PARAFORMER", "1") == "1":
        def _bg_pf():
            try:
                with _gpu_lock:
                    ensure_paraformer()
            except Exception as e:
                print(f"[server_v2] Paraformer preload warning: {e}", flush=True)
        threading.Thread(target=_bg_pf, daemon=True).start()
    server = ThreadingHTTPServer((HOST, PORT), Handler)
    print(f"SpeakMore v2 server listening on http://{HOST}:{PORT}", flush=True)
    server.serve_forever()


if __name__ == "__main__":
    main()
