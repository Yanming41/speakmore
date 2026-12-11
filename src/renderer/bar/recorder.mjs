// 录音：打开麦克风，每 3 秒吐一块 Opus。参数照原版（docs/11-audio-recorder.md）：
// 单声道、32 kbps、3 秒一块，回声消除、降噪、自动增益全部关掉，把未加工的声音交给模型。
// 和原版不同的是容器：原版自带编码库出 Ogg，这里用浏览器自带的 MediaRecorder，出的是 WebM。

import { LocalizedError, msg } from "../../i18n/index.mjs";
import { meterLevels, openMicrophone } from "../shared/level-meter.mjs";

const CHUNK_MS = 3_000;
const MIME_TYPE = "audio/webm;codecs=opus";
const STREAM_SAMPLE_RATE = 16_000;
const STREAM_CHUNK_SAMPLES = 9_600; // 600ms @ 16kHz

function downsampleToInt16(float32, inRate, outRate) {
  if (inRate === outRate) {
    const out = new Int16Array(float32.length);
    for (let i = 0; i < float32.length; i++) {
      const s = Math.max(-1, Math.min(1, float32[i]));
      out[i] = s < 0 ? s * 32768 : s * 32767;
    }
    return out;
  }
  const ratio = inRate / outRate;
  const newLen = Math.max(1, Math.floor(float32.length / ratio));
  const out = new Int16Array(newLen);
  for (let i = 0; i < newLen; i++) {
    const start = Math.floor(i * ratio);
    const end = Math.min(float32.length, Math.max(start + 1, Math.floor((i + 1) * ratio)));
    let sum = 0;
    for (let j = start; j < end; j++) sum += float32[j];
    const s = Math.max(-1, Math.min(1, sum / (end - start)));
    out[i] = s < 0 ? s * 32768 : s * 32767;
  }
  return out;
}

/**
 * @param {object} handlers
 * @param {(chunk: Blob) => void} handlers.onChunk 每 3 秒一块，结束时还有最后一块
 * @param {(level: number) => void} handlers.onLevel 0–1 的瞬时音量，每 50 ms 一次（悬浮条的声波按这个节奏起波）
 * @param {(error: Error) => void} handlers.onError 录音中途出错
 * @param {(pcm: ArrayBuffer) => void} [handlers.onPcm] 可选：实时 16kHz Int16 PCM 分片（3080 流式识别用）
 * @param {string} [handlers.deviceId] 设置里选的麦克风
 */
export async function startRecording({ onChunk, onLevel, onError, onPcm, deviceId }) {
  const stream = await openMicrophone(deviceId);
  const recorder = new MediaRecorder(stream, { mimeType: MIME_TYPE, audioBitsPerSecond: 32_000 });
  const chunks = [];
  let cancelled = false;

  recorder.addEventListener("dataavailable", (event) => {
    if (cancelled || event.data.size === 0) return;
    chunks.push(event.data);
    onChunk(event.data);
  });
  recorder.addEventListener("error", (event) => {
    if (!cancelled) {
      const reason = event.error?.message ?? msg("common.unknownReason");
      onError(new LocalizedError(msg("bar.recordError", { reason })));
    }
  });

  // 音量：给界面一点反馈，也用来发现"麦克风完全没信号"（设备被静音、选错了输入）
  const meter = meterLevels(stream, onLevel);

  // 可选的 16kHz PCM 分流（用于 3080 实时流式识别），不影响原有 MediaRecorder 录制与归档
  let pcmCtx = null;
  let pcmNode = null;
  let pcmSource = null;
  let pcmQueue = [];
  let pcmQueueLen = 0;

  function drainPcm(limit) {
    const out = new Int16Array(limit);
    let offset = 0;
    while (offset < limit && pcmQueue.length > 0) {
      const head = pcmQueue[0];
      const need = limit - offset;
      if (head.length <= need) {
        out.set(head, offset);
        offset += head.length;
        pcmQueue.shift();
      } else {
        out.set(head.subarray(0, need), offset);
        pcmQueue[0] = head.subarray(need);
        offset += need;
      }
    }
    pcmQueueLen = Math.max(0, pcmQueueLen - offset);
    return out;
  }

  if (typeof onPcm === "function" && typeof AudioContext !== "undefined") {
    try {
      pcmCtx = new AudioContext();
      pcmSource = pcmCtx.createMediaStreamSource(stream);
      pcmNode = pcmCtx.createScriptProcessor(4096, 1, 1);
      pcmNode.onaudioprocess = (event) => {
        if (cancelled) return;
        const input = event.inputBuffer.getChannelData(0);
        const pcm16 = downsampleToInt16(input, pcmCtx.sampleRate, STREAM_SAMPLE_RATE);
        pcmQueue.push(pcm16);
        pcmQueueLen += pcm16.length;
        while (pcmQueueLen >= STREAM_CHUNK_SAMPLES) {
          const slice = drainPcm(STREAM_CHUNK_SAMPLES);
          onPcm(slice.buffer);
        }
      };
      pcmSource.connect(pcmNode);
      pcmNode.connect(pcmCtx.destination);
    } catch {
      pcmCtx?.close?.().catch(() => {});
      pcmCtx = null;
    }
  }

  const releasePcm = () => {
    try {
      pcmNode?.disconnect?.();
      pcmSource?.disconnect?.();
      pcmCtx?.close?.().catch(() => {});
    } catch {
      // ignore cleanup errors
    }
    pcmNode = null;
    pcmSource = null;
    pcmCtx = null;
  };

  const release = () => {
    releasePcm();
    meter.stop();
    for (const track of stream.getTracks()) track.stop();
  };

  const startedAt = performance.now();
  recorder.start(CHUNK_MS);

  return {
    /** 结束录音。最后一块会先经 onChunk 交出去，然后这里才返回 */
    stop() {
      return new Promise((resolve) => {
        recorder.addEventListener(
          "stop",
          () => {
            const tailPcm = pcmQueueLen > 0 ? drainPcm(pcmQueueLen).buffer : null;
            release();
            resolve({
              blob: new Blob(chunks, { type: MIME_TYPE }),
              durationSeconds: (performance.now() - startedAt) / 1000,
              hadSignal: meter.hadSignal(),
              tailPcm,
            });
          },
          { once: true },
        );
        recorder.stop();
      });
    },
    /** 丢弃这次录音，已经录下的不再交出去 */
    cancel() {
      cancelled = true;
      pcmQueue = [];
      pcmQueueLen = 0;
      if (recorder.state !== "inactive") recorder.stop();
      release();
    },
  };
}
