// Ubuntu 3080 多引擎真流式 ASR + VAD 换气分片预转写 + 本地微调 S2W 客户端（Node / Electron 主进程共用）
// 接口完全对齐 Android StreamingAsrClient.kt 与 3080 server_v2.py (:8797)。

const SAMPLE_RATE = 16_000;
const BYTES_PER_SAMPLE = 2;

export function normalizeV1Root(baseUrl) {
  let clean = String(baseUrl ?? "").trim().replace(/\/+$/, "");
  if (!clean || clean === "off") return "";
  if (clean.endsWith("/audio/transcriptions")) {
    clean = clean.slice(0, -"/audio/transcriptions".length);
  }
  if (!clean.endsWith("/v1")) clean = `${clean}/v1`;
  return clean;
}

export function rmsOfPcm16(buf) {
  const n = Math.floor(buf.length / 2);
  if (n <= 0) return 0;
  let sumSq = 0;
  for (let i = 0; i < n; i++) {
    const s = buf.readInt16LE(i * 2) / 32768;
    sumSq += s * s;
  }
  return Math.sqrt(sumSq / n);
}

export function pcm16ToWav(pcm) {
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write("WAVE", 8);
  header.write("fmt ", 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(SAMPLE_RATE, 24);
  header.writeUInt32LE(SAMPLE_RATE * BYTES_PER_SAMPLE, 28);
  header.writeUInt16LE(BYTES_PER_SAMPLE, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

export class VadChunkAccumulator {
  #chunks = [];
  #bytes = 0;
  #silenceSamples = 0;
  #speechSeen = false;
  #minBytes = Math.floor(2.4 * SAMPLE_RATE) * BYTES_PER_SAMPLE;
  #maxBytes = Math.floor(5.5 * SAMPLE_RATE) * BYTES_PER_SAMPLE;
  #silenceThresholdSamples = Math.floor(0.35 * SAMPLE_RATE);

  pushPcm(buf) {
    const ready = [];
    if (!buf || buf.length < 2) return ready;
    this.#chunks.push(buf);
    this.#bytes += buf.length;
    const rms = rmsOfPcm16(buf);
    if (rms >= 0.012) {
      this.#speechSeen = true;
      this.#silenceSamples = 0;
    } else {
      this.#silenceSamples += Math.floor(buf.length / 2);
    }
    const hitPause = this.#speechSeen && this.#bytes >= this.#minBytes && this.#silenceSamples >= this.#silenceThresholdSamples;
    const hitMax = this.#bytes >= this.#maxBytes;
    if (hitPause || hitMax) {
      ready.push(Buffer.concat(this.#chunks, this.#bytes));
      this.#chunks = [];
      this.#bytes = 0;
      this.#silenceSamples = 0;
      this.#speechSeen = false;
    }
    return ready;
  }

  flushTail() {
    if (this.#bytes <= 0) return Buffer.alloc(0);
    const out = Buffer.concat(this.#chunks, this.#bytes);
    this.#chunks = [];
    this.#bytes = 0;
    this.#silenceSamples = 0;
    this.#speechSeen = false;
    return out;
  }
}

async function transcribeWav3080(v1Root, wavBuf, context, fetchImpl) {
  const form = new FormData();
  form.append("file", new Blob([wavBuf], { type: "audio/wav" }), "chunk.wav");
  form.append("language", "zh");
  if (context) form.append("context", context);
  const t0 = performance.now();
  const resp = await fetchImpl(`${v1Root}/audio/transcriptions`, {
    method: "POST",
    body: form,
    signal: AbortSignal.timeout(12_000),
  });
  if (!resp.ok) throw new Error(`3080 ASR HTTP ${resp.status}`);
  const data = await resp.json();
  return { text: String(data?.text ?? "").trim(), ms: Math.round(performance.now() - t0) };
}

export async function rewriteLocalS2w(baseUrl, draft, { app = "", title = "", fetchImpl = fetch } = {}) {
  const v1 = normalizeV1Root(baseUrl);
  const resp = await fetchImpl(`${v1}/s2w/rewrite`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ draft, app, title }),
    signal: AbortSignal.timeout(12_000),
  });
  if (!resp.ok) throw new Error(`3080 S2W HTTP ${resp.status}`);
  const data = await resp.json();
  return { text: String(data?.text ?? draft).trim() || draft, s2wMs: Number(data?.s2w_ms ?? 0) };
}

export async function ping3080Health(baseUrl, { fetchImpl = fetch } = {}) {
  const v1 = normalizeV1Root(baseUrl);
  if (!v1) return { ok: false, summary: "未配置 3080 地址" };
  const root = v1.replace(/\/v1$/, "");
  const t0 = performance.now();
  try {
    const resp = await fetchImpl(`${root}/health`, { signal: AbortSignal.timeout(3_000) });
    const ms = Math.round(performance.now() - t0);
    if (!resp.ok) return { ok: false, ms, summary: `3080 HTTP ${resp.status}` };
    const data = await resp.json();
    const q = data.loaded ? "Qwen3✓" : "Qwen3✗";
    const pf = data.paraformer_loaded ? "双流✓" : "双流✗";
    const s2w = data.s2w_loaded ? "S2W✓" : "S2W✗";
    return { ok: true, ms, summary: `3080 在线 (${ms}ms · ${q} ${pf} ${s2w})`, data };
  } catch (error) {
    return { ok: false, summary: `3080 连不上：${error?.message ?? error}` };
  }
}

export function createStream3080Session({
  baseUrl,
  engine,
  context = "",
  app = "",
  title = "",
  liveS2w = true,
  fetchImpl = fetch,
}) {
  const v1 = normalizeV1Root(baseUrl);
  let remoteSid = null;
  let failed = false;
  let cancelled = false;
  let queue = Promise.resolve();
  let liveText = "";
  let revisionsCount = 0;
  let preChunks = 0;
  const vadAcc = engine === "chunked_vad" ? new VadChunkAccumulator() : null;
  const vadParts = [];

  async function start() {
    if (!v1) {
      failed = true;
      return false;
    }
    if (engine === "chunked_vad") return true;
    try {
      const resp = await fetchImpl(`${v1}/stream/start`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          engine,
          context,
          app,
          title,
          step_sec: 1.2,
          rollback_tokens: 6,
          max_window_sec: 6.0,
          live_s2w: Boolean(liveS2w),
        }),
        signal: AbortSignal.timeout(5_000),
      });
      if (!resp.ok) throw new Error(`stream/start HTTP ${resp.status}`);
      const data = await resp.json();
      remoteSid = data.session_id || null;
      if (!remoteSid) throw new Error("empty session_id");
      return true;
    } catch {
      failed = true;
      return false;
    }
  }

  function pushPcm(pcmBuf) {
    if (failed || cancelled || !pcmBuf || pcmBuf.length === 0) {
      return Promise.resolve({ liveText, revisionsCount, failed });
    }
    if (engine === "chunked_vad") {
      const segs = vadAcc.pushPcm(pcmBuf);
      if (segs.length === 0) return Promise.resolve({ liveText, revisionsCount, failed });
      queue = queue.then(async () => {
        if (failed || cancelled) return;
        for (const seg of segs) {
          try {
            const rolling = `${context} ${vadParts.join("，").slice(-48)}`.trim();
            const res = await transcribeWav3080(v1, pcm16ToWav(seg), rolling, fetchImpl);
            if (res.text) {
              vadParts.push(res.text);
              preChunks = vadParts.length;
              liveText = vadParts.map((p) => p.replace(/[，。,. ]+$/, "")).join("，");
            }
          } catch {
            failed = true;
            return;
          }
        }
      });
      return queue.then(() => ({ liveText, revisionsCount, failed }));
    }

    // Real-time stream (`hybrid_2pass` / `qwen3_bhpr` / `paraformer`)
    queue = queue.then(async () => {
      if (failed || cancelled || !remoteSid) return;
      try {
        const resp = await fetchImpl(`${v1}/stream/chunk?session_id=${encodeURIComponent(remoteSid)}`, {
          method: "POST",
          headers: { "Content-Type": "application/octet-stream" },
          body: pcmBuf,
          signal: AbortSignal.timeout(8_000),
        });
        if (!resp.ok) throw new Error(`stream/chunk HTTP ${resp.status}`);
        const data = await resp.json();
        preChunks += 1;
        if (typeof data.live_text === "string" && data.live_text.trim()) {
          liveText = data.live_text;
        }
        if (typeof data.revisions_count === "number") {
          revisionsCount = data.revisions_count;
        }
      } catch {
        failed = true;
      }
    });
    return queue.then(() => ({ liveText, revisionsCount, failed }));
  }

  async function finish(tailPcmBuf, { s2wMode = "off" } = {}) {
    await queue;
    if (failed || cancelled) return null;
    const t0 = performance.now();

    if (engine === "chunked_vad") {
      try {
        if (tailPcmBuf && tailPcmBuf.length > 0) {
          const extraSegs = vadAcc.pushPcm(tailPcmBuf);
          for (const seg of extraSegs) {
            const rolling = `${context} ${vadParts.join("，").slice(-48)}`.trim();
            const res = await transcribeWav3080(v1, pcm16ToWav(seg), rolling, fetchImpl);
            if (res.text) vadParts.push(res.text);
          }
        }
        const rem = vadAcc.flushTail();
        let tailAsrMs = 0;
        if (rem.length >= 1600 && rmsOfPcm16(rem) >= 0.003) {
          const rolling = `${context} ${vadParts.join("，").slice(-48)}`.trim();
          const res = await transcribeWav3080(v1, pcm16ToWav(rem), rolling, fetchImpl);
          tailAsrMs = res.ms;
          if (res.text) vadParts.push(res.text);
        }
        const draftText = vadParts.map((p) => p.replace(/[，。,. ]+$/, "")).join("，").trim();
        if (!draftText) return null;
        let refinedText = draftText;
        let s2wMs = 0;
        if (s2wMode === "local") {
          const r = await rewriteLocalS2w(v1, draftText, { app, title, fetchImpl });
          refinedText = r.text;
          s2wMs = r.s2wMs;
        }
        return {
          engine,
          draftText,
          refinedText,
          tailAsrMs,
          s2wMs,
          totalFinishMs: Math.round(performance.now() - t0),
          revisionsCount: 0,
          stepsCount: vadParts.length,
        };
      } catch {
        return null;
      }
    }

    if (!remoteSid) return null;
    try {
      const resp = await fetchImpl(
        `${v1}/stream/finish?session_id=${encodeURIComponent(remoteSid)}&s2w=${encodeURIComponent(s2wMode)}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/octet-stream" },
          body: tailPcmBuf && tailPcmBuf.length > 0 ? tailPcmBuf : Buffer.alloc(0),
          signal: AbortSignal.timeout(15_000),
        },
      );
      if (!resp.ok) return null;
      const data = await resp.json();
      const draftText = String(data.draft_text ?? "").trim();
      const refinedText = String(data.refined_text ?? draftText).trim() || draftText;
      if (!draftText) return null;
      return {
        engine,
        draftText,
        refinedText,
        tailAsrMs: Number(data.tail_asr_ms ?? 0),
        s2wMs: Number(data.s2w_ms ?? 0),
        totalFinishMs: Number(data.total_finish_ms ?? Math.round(performance.now() - t0)),
        revisionsCount: Number(data.revisions_count ?? revisionsCount),
        stepsCount: Number(data.steps_count ?? preChunks),
      };
    } catch {
      return null;
    }
  }

  function cancel() {
    cancelled = true;
  }

  return { start, pushPcm, finish, cancel, get failed() { return failed; } };
}
