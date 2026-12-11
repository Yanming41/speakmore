import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { createSyncClient } from "../../src/app/sync.mjs";
import { openDictionary } from "../../src/storage/dictionary.mjs";
import { openHistory } from "../../src/storage/history.mjs";

let dir;
let history;
let dictionary;
let recordingsDir;
let stateFile;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "speakmore-sync-"));
  recordingsDir = join(dir, "Recordings");
  history = openHistory(join(dir, "history.db"));
  dictionary = openDictionary(join(dir, "dictionary.json"));
  stateFile = join(dir, "sync-state.json");
});

afterEach(() => {
  history?.close();
  rmSync(dir, { recursive: true, force: true });
});

test("同步客户端：上传新录音与上下文，之后用户修改只推 edited，并合并中心词典", async () => {
  const audioId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const audioPath = join(recordingsDir, `${audioId}.webm`);
  writeFileSync(join(dir, "dummy"), ""); // ensure dir
  history.add({
    id: audioId,
    status: "completed",
    refinedText: "难移",
    error: null,
    duration: 2.5,
    audioLocalPath: audioPath,
    createdAt: "2026-12-08T00:00:00Z",
  });
  const fs = await import("node:fs");
  fs.mkdirSync(recordingsDir, { recursive: true });
  writeFileSync(audioPath, Buffer.from("fake-webm"));
  writeFileSync(join(recordingsDir, `${audioId}.context.json`), JSON.stringify({ app: "Discord" }));
  dictionary.add("dsh", { heard: ["zsh"], source: "auto" });

  const calls = [];
  const fakeFetch = async (url, opts) => {
    const body = JSON.parse(opts.body);
    calls.push({ url, auth: opts.headers.Authorization, body });
    if (url.endsWith("/api/v1/dictionary/sync")) {
      return {
        ok: true,
        json: async () => ({
          version: 1,
          words: [
            { term: "dsh", heard: ["zsh", "DSA"], source: "auto", createdAt: "2026-12-01T00:00:00Z" },
            { term: "SpeakMore", heard: ["SpeedForm"], source: "manual", createdAt: "2026-12-02T00:00:00Z" },
          ],
        }),
      };
    }
    return { ok: true, json: async () => ({ ok: true }) };
  };

  let dictChanged = 0;
  const client = createSyncClient({
    device: "windows",
    history,
    dictionary,
    recordingsDir,
    stateFile,
    getConfig: () => ({ url: "http://100.65.155.48:8795", token: "tok123" }),
    log: { info: () => {}, warn: () => {} },
    fetch: fakeFetch,
    onDictionaryMerged: () => {
      dictChanged += 1;
    },
  });

  await client.syncNow();
  assert.equal(calls.length, 2);
  assert.equal(calls[0].url, "http://100.65.155.48:8795/api/v1/ingest");
  assert.equal(calls[0].auth, "Bearer tok123");
  assert.equal(calls[0].body.device, "windows");
  assert.equal(Buffer.from(calls[0].body.audio_base64, "base64").toString(), "fake-webm");
  assert.deepEqual(calls[0].body.context, { app: "Discord" });
  assert.equal(calls[1].url, "http://100.65.155.48:8795/api/v1/dictionary/sync");
  assert.equal(dictChanged, 1);
  assert.deepEqual(
    dictionary.list().map((w) => w.term),
    ["SpeakMore", "dsh"],
  );

  // 再次跑不重复传同一条
  calls.length = 0;
  await client.syncNow();
  assert.equal(calls.length, 1); // only dictionary sync
  assert.equal(calls[0].url, "http://100.65.155.48:8795/api/v1/dictionary/sync");

  // 贴字后用户修改了文字：下次同步只调 /api/v1/edited
  history.setEdited(audioId, "满意", "tracked");
  calls.length = 0;
  await client.syncNow();
  assert.equal(calls[0].url, "http://100.65.155.48:8795/api/v1/edited");
  assert.equal(calls[0].body.edited_text, "满意");
  assert.ok(JSON.parse(readFileSync(stateFile, "utf8")).uploaded[audioId].editedHash);
});
