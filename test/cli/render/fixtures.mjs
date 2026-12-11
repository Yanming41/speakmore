// 几个画面的测试共用的：固定的时区和"现在"、一个就绪的状态、默认设置。
// 画面按中文画（原来的断言都是中文的）；要看英文的另给 english。

import { createTranslator } from "../../../src/i18n/index.mjs";
import { HOTKEY_IDS } from "../../../src/storage/settings.mjs";

export const zh = createTranslator("zh-CN");
export const en = createTranslator("en");

/** 本机这个系统的默认热键（macOS 上是右 Option，Windows 上是右 Alt），和它的中文名字 */
export const hotkey = HOTKEY_IDS[0];
export const hotkeyZh = zh(`hotkeys.${hotkey}.name`);

export const timeZone = "Asia/Shanghai";
// 上海时间 2026-10-13 15:00
export const now = new Date("2026-10-13T07:00:00.000Z");
export const plain = { color: false, timeZone, now, t: zh, platform: "darwin" };
export const english = { ...plain, t: en };

export const ready = {
  pid: 4321,
  version: "0.1.0",
  starting: false,
  hotkey,
  hotkeyLabel: hotkeyZh,
  provider: "gemini",
  model: "gemini/gemini-3.6-flash",
  thinking: "MINIMAL",
  packaged: false,
  helper: "running",
  key: { state: "ready", source: "stored", problem: null, verified: true },
  permissions: { microphone: "granted", listen: true, trusted: true },
  summary: { ready: true, missing: [], blocker: null, degraded: null },
};
export const settings = {
  hotkey: { value: hotkey, source: "default" },
  mode: { value: "native", source: "default" },
  model: { value: "gemini/gemini-3.6-flash", source: "default" },
  thinking: { value: "MINIMAL", source: "default" },
  transcriber: { value: "qwen3-asr-0.6b-q8", source: "default" },
  privateTranscriber: { value: "qwen3-asr-0.6b-q8", source: "default" },
  polish: { value: "deepseek/deepseek-flash", source: "default" },
  customUrl: { value: "", source: "default" },
  modelSource: { value: "cn", source: "default" },
  acceleration: { value: "auto", source: "default" },
  fallbackModel: { value: "gemini-3.5-flash-lite", source: "default" },
  micDevice: { value: "", source: "default" },
  barHint: { value: "on", source: "default" },
  context: { value: "on", source: "default" },
  learn: { value: "on", source: "default" },
  screenText: { value: "1000", source: "default" },
  recentCount: { value: "0", source: "default" },
  dictionaryHint: { value: "on", source: "default" },
  anchor: { value: "off", source: "default" },
  anchorUrl: { value: "off", source: "default" },
  streamMode: { value: "off", source: "default" },
  s2wBackend: { value: "gemini", source: "default" },
  liveS2w: { value: "on", source: "default" },
  geminiClean: { value: "off", source: "default" },
  shadowAsr: { value: "off", source: "default" },
  syncUrl: { value: "off", source: "default" },
  vertexKeyFile: { value: "off", source: "default" },
  vertexLocation: { value: "global", source: "default" },
  syncToken: { value: "", source: "default" },
  theme: { value: "ink", source: "default" },
  language: { value: "system", source: "default" },
};
export const noStats = { today: null, total: null };
