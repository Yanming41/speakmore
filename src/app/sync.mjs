import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, extname, join } from "node:path";

// 三端样本与词典同步客户端（macOS / Windows 共用）：
// 本地先落盘（history.db + Recordings/ + dictionary.json），连得上中心 Hub 时后台异步把新录音/上下文/改后文字推过去，
// 并把中心合并后的词典拉回本地。Hub 离线时静默留在队列里，等下次听写或定时轮询时续传，绝不阻塞上屏。

const DEFAULT_INTERVAL_MS = 60_000;
const DEBOUNCE_MS = 500;
const REQUEST_TIMEOUT_MS = 25_000;

const hashText = (text) =>
  createHash("sha256")
    .update(String(text ?? ""), "utf8")
    .digest("hex")
    .slice(0, 16);

function readJsonSafe(path, fallback) {
  if (!existsSync(path)) return fallback;
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(path, data) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, "utf8");
  renameSync(tmp, path);
}

/**
 * @param {object} deps
 * @param {string} deps.device "mac" | "windows"
 * @param {{ list: (opts?: { limit?: number }) => any[] }} deps.history
 * @param {{ list: () => any[], mergeSynced: (words: any[]) => { added: number, updated: number } }} deps.dictionary
 * @param {string} deps.recordingsDir
 * @param {string} deps.stateFile
 * @param {() => { url: string, token: string }} deps.getConfig
 * @param {{ info: Function, warn: Function }} deps.log
 * @param {typeof globalThis.fetch} [deps.fetch]
 * @param {() => void} [deps.onDictionaryMerged]
 */
export function createSyncClient({
  device,
  history,
  dictionary,
  recordingsDir,
  stateFile,
  getConfig,
  log,
  fetch = globalThis.fetch,
  onDictionaryMerged = () => {},
}) {
  let state = readJsonSafe(stateFile, { uploaded: {} });
  if (!state || typeof state.uploaded !== "object") state = { uploaded: {} };

  let running = false;
  let rerunWanted = false;
  let debounceTimer = null;
  let pollTimer = null;
  let stopped = false;

  const persistState = () => writeJsonAtomic(stateFile, state);

  function headers(token) {
    const h = { "Content-Type": "application/json" };
    if (token) h.Authorization = `Bearer ${token}`;
    return h;
  }

  async function postJson(url, token, path, body) {
    const res = await fetch(`${url.replace(/\/+$/, "")}${path}`, {
      method: "POST",
      headers: headers(token),
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      throw new Error(`HTTP ${res.status}: ${detail.slice(0, 160)}`);
    }
    return res.json();
  }

  function loadSidecar(id, suffix) {
    const file = join(recordingsDir, `${id}.${suffix}`);
    return readJsonSafe(file, null);
  }

  function loadAudio(row) {
    const candidate =
      row.audioLocalPath && existsSync(row.audioLocalPath)
        ? row.audioLocalPath
        : [".webm", ".wav", ".ogg", ".m4a"]
            .map((ext) => join(recordingsDir, `${row.id}${ext}`))
            .find((p) => existsSync(p));
    if (!candidate) return { audio_base64: null, audio_ext: null };
    const ext = extname(candidate).slice(1).toLowerCase() || "webm";
    return {
      audio_base64: readFileSync(candidate).toString("base64"),
      audio_ext: ext,
    };
  }

  async function syncRows(url, token) {
    const rows = history.list({ limit: 1000 });
    let uploadedCount = 0;
    let editedCount = 0;
    // 老的在前上传，顺序整齐
    for (const row of [...rows].reverse()) {
      const prev = state.uploaded[row.id];
      const editedHash = row.editedText != null ? hashText(row.editedText) : null;
      if (!prev) {
        const { audio_base64, audio_ext } = loadAudio(row);
        const context = loadSidecar(row.id, "context.json");
        const shadow = loadSidecar(row.id, "shadow.json");
        await postJson(url, token, "/api/v1/ingest", {
          id: row.id,
          device,
          created_at: row.createdAt,
          duration: row.duration,
          status: row.status,
          refined_text: row.refinedText ?? "",
          edited_text: row.editedText ?? null,
          edited_source: row.editedSource ?? null,
          error: row.error ?? null,
          audio_ext,
          audio_base64,
          context,
          shadow,
        });
        state.uploaded[row.id] = {
          refinedHash: hashText(row.refinedText ?? ""),
          editedHash,
        };
        persistState();
        uploadedCount += 1;
      } else if (editedHash && prev.editedHash !== editedHash) {
        await postJson(url, token, "/api/v1/edited", {
          id: row.id,
          device,
          edited_text: row.editedText,
          edited_source: row.editedSource ?? "tracked",
        });
        state.uploaded[row.id] = { ...prev, editedHash };
        persistState();
        editedCount += 1;
      }
    }
    if (uploadedCount > 0 || editedCount > 0) {
      log.info("sync_pushed", { uploaded: uploadedCount, edited_updated: editedCount });
    }
  }

  async function syncDict(url, token) {
    const localWords = dictionary.list().reverse();
    const res = await postJson(url, token, "/api/v1/dictionary/sync", { words: localWords });
    if (Array.isArray(res?.words)) {
      const { added, updated } = dictionary.mergeSynced(res.words);
      if (added > 0 || updated > 0) {
        log.info("sync_dictionary_merged", { added, updated });
        onDictionaryMerged();
      }
    }
  }

  async function syncNow() {
    if (stopped) return;
    const { url, token } = getConfig();
    if (!url || url === "off") return;
    if (running) {
      rerunWanted = true;
      return;
    }
    running = true;
    try {
      await syncRows(url, token);
      await syncDict(url, token);
    } catch (error) {
      log.warn("sync_failed", { error: String(error?.message ?? error).slice(0, 200) });
    } finally {
      running = false;
      if (rerunWanted && !stopped) {
        rerunWanted = false;
        scheduleSoon();
      }
    }
  }

  function scheduleSoon() {
    if (stopped || debounceTimer) return;
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      void syncNow();
    }, DEBOUNCE_MS);
    debounceTimer.unref?.();
  }

  function start(intervalMs = DEFAULT_INTERVAL_MS) {
    if (pollTimer) return;
    setTimeout(() => void syncNow(), 3_000).unref?.();
    pollTimer = setInterval(() => void syncNow(), intervalMs);
    pollTimer.unref?.();
  }

  function stop() {
    stopped = true;
    if (debounceTimer) clearTimeout(debounceTimer);
    if (pollTimer) clearInterval(pollTimer);
    debounceTimer = null;
    pollTimer = null;
  }

  return {
    start,
    stop,
    syncNow,
    trigger: scheduleSoon,
  };
}
