import assert from "node:assert/strict";
import { test } from "node:test";
import { createStream3080Session, normalizeV1Root, pcm16ToWav, VadChunkAccumulator } from "../../../src/server/asr/stream-3080.mjs";
import { anchorRequest } from "../../../src/server/refine/anchor-prompt.mjs";

test("normalizeV1Root normalizes base urls cleanly", () => {
  assert.equal(normalizeV1Root("http://100.65.155.48:8797/v1/"), "http://100.65.155.48:8797/v1");
  assert.equal(normalizeV1Root("http://100.65.155.48:8797"), "http://100.65.155.48:8797/v1");
  assert.equal(normalizeV1Root("http://100.65.155.48:8797/v1/audio/transcriptions"), "http://100.65.155.48:8797/v1");
  assert.equal(normalizeV1Root("off"), "");
});

test("pcm16ToWav writes valid 16kHz mono RIFF header", () => {
  const pcm = Buffer.alloc(3200);
  const wav = pcm16ToWav(pcm);
  assert.equal(wav.toString("ascii", 0, 4), "RIFF");
  assert.equal(wav.toString("ascii", 8, 12), "WAVE");
  assert.equal(wav.readUInt32LE(24), 16000);
  assert.equal(wav.readUInt32LE(40), 3200);
  assert.equal(wav.length, 44 + 3200);
});

test("VadChunkAccumulator emits segment after speech followed by silence", () => {
  const acc = new VadChunkAccumulator();
  const loud = Buffer.alloc(32000 * 3); // 3.0s (>= 2.4s minBytes)
  for (let i = 0; i < loud.length; i += 2) loud.writeInt16LE(6000, i);
  const quiet = Buffer.alloc(16000); // 0.5s (>= 0.35s silenceThresholdSamples)
  assert.equal(acc.pushPcm(loud).length, 0);
  const segs = acc.pushPcm(quiet);
  assert.equal(segs.length, 1);
  assert.ok(segs[0].length > 0);
});

test("createStream3080Session hybrid_2pass start -> chunk -> finish flow", async () => {
  const calls = [];
  const fakeFetch = async (url, init) => {
    calls.push({ url, method: init?.method, bodyLen: init?.body?.length ?? 0 });
    if (url.endsWith("/stream/start")) {
      return { ok: true, json: async () => ({ session_id: "sid-1" }) };
    }
    if (url.includes("/stream/chunk")) {
      return { ok: true, json: async () => ({ live_text: "测试实时预览", revisions_count: 2 }) };
    }
    if (url.includes("/stream/finish")) {
      return {
        ok: true,
        json: async () => ({
          draft_text: "测试实时预览完成",
          refined_text: "测试实时预览完成。",
          tail_asr_ms: 95,
          s2w_ms: 110,
          revisions_count: 3,
          steps_count: 2,
        }),
      };
    }
    throw new Error(`unexpected url ${url}`);
  };
  const session = createStream3080Session({
    baseUrl: "http://127.0.0.1:8797/v1",
    engine: "hybrid_2pass",
    context: "SpeakMore",
    liveS2w: true,
    fetchImpl: fakeFetch,
  });
  assert.equal(await session.start(), true);
  const mid = await session.pushPcm(Buffer.alloc(19200));
  assert.equal(mid.liveText, "测试实时预览");
  assert.equal(mid.revisionsCount, 2);
  const fin = await session.finish(Buffer.alloc(3200), { s2wMode: "local" });
  assert.equal(fin.draftText, "测试实时预览完成");
  assert.equal(fin.refinedText, "测试实时预览完成。");
  assert.equal(fin.revisionsCount, 3);
  assert.equal(calls.length, 3);
});

test("anchorRequest textOnly with clean=false strictly preserves spoken tone", () => {
  const keepTone = anchorRequest("那个嗯今天写一下 SpeakMore 的代码", { textOnly: true, clean: false });
  assert.match(keepTone, /保留所有口语语气词/);
  const cleanTone = anchorRequest("那个嗯今天写一下 SpeakMore 的代码", { textOnly: true, clean: true });
  assert.doesNotMatch(cleanTone, /保留所有口语语气词/);
});
