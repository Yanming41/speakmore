import { LocalizedError, msg } from "../../i18n/index.mjs";
import { toWav } from "../audio/transcode.mjs";
import { toModelError } from "../providers/errors.mjs";
import { findProvider } from "../providers/index.mjs";
import { anchorRequest, anchorSystemPrompt, applyEdits, parseEdits } from "./anchor-prompt.mjs";
import { formatHints } from "./context-prompt.mjs";
import { LEARN_PROMPT, learnRequest, wordsFromReply } from "./learn-prompt.mjs";
import { createMeter } from "./meter.mjs";
import { textFromModelOutput } from "./output.mjs";
import { SYSTEM_PROMPT, TASK_REMINDER } from "./prompt.mjs";

// 原生链路：录音直接交给收音频的大模型，一次请求出成品。
// 数字来自 scripts/dev/eval-prompt.mjs：同一批 60 条真实录音跑了 12 遍，共 720 条成品。

/** 模型听音频时自带"几分几秒"的定位，偶尔会写进正文（720 条里 10 条，像"全面开干、 00:30 全面迁移"） */
const STRAY_TIMESTAMP = /(?<!\d)\d{1,2}:\d{2}(?!\d)/;

/** 一次请求最多等多久。Gemini 一两秒、OpenAI 一分半的录音七八秒，留足余量 */
const DEFAULT_TIMEOUT_MS = 30_000;

/**
 * "音频进、成品文字出"的那一步。各家共用这一个流程：录音的格式这家不收就先换好，交给适配器拿原文，
 * 再统一收尾；适配器只管"这一家的请求怎么拼、报错怎么认"。
 *
 * 每一次回了话的调用都记一笔账（onCall，规矩见 meter.mjs）。
 *
 * @param {object} options
 * @param {{ id: string, name: string }} options.provider 厂商清单里的那一项（providers/index.mjs）
 * @param {{ ping(o: { signal: AbortSignal }): Promise<{ usage: object }>, generate(request: object): Promise<{ text: string | null | undefined, problem: object | null, usage: object }> }} options.client
 *   这一家的适配器（providers/*.mjs 的 createClient）
 * @param {string[]} options.audioTypes 这一家直接收的录音格式
 * @param {(error: unknown, detail: string) => object | null} [options.classify] 这一家的报错怎么认
 * @param {string} [options.apiKey] 只用来从报错里抹掉它
 * @param {(audio: Buffer, mimeType: string) => Promise<{ audio: Buffer, mimeType: string }>} [options.transcode]
 * @param {(record: object) => void} [options.onCall] 记账，见 meter.mjs
 * @param {{ mode: () => "off" | "fix" | "fix_clean", draft: (audio: Buffer, mimeType: string, o: { signal?: AbortSignal, audioId?: string | null }) => Promise<string>, onResult: (result: { audioId: string | null, mode: string, applied: object[], rejected: number }) => void }} [options.anchor]
 *   底稿纠错（anchor-prompt.mjs）。mode 每次整理时现读；draft 出底稿（本机转写）；onResult 交出这次改了哪几处。
 *   底稿出不来、清单读不懂时退回原来的整理，从不让一次听写因此失败
 * @returns {{ warmUp(): Promise<void>, prepare(): Promise<void>, refine(audio: Buffer, o: { mimeType: string, signal?: AbortSignal, audioId?: string }): Promise<string> }}
 *   出错时抛的都是 ModelError
 */
export function createRefiner({
  provider,
  client,
  audioTypes,
  classify,
  apiKey,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  log,
  transcode = toWav,
  onCall = () => {},
  anchor = null,
}) {
  const described = (error) => toModelError(error, { provider, apiKey, classify });
  const withTimeout = (signal) => {
    const timeout = AbortSignal.timeout(timeoutMs);
    return signal ? AbortSignal.any([signal, timeout]) : timeout;
  };

  const metered = createMeter({ provider, log, onCall });

  /**
   * 底稿纠错：本机转写出底稿，模型听录音、看上下文，只回改动清单，代码按清单改。
   * @returns {Promise<string | null>} 成品；底稿出不来或清单读不懂时是 null，调用方走原来的整理
   */
  async function refineByDraft(input, mode, { signal, audioId, context, dictionary, recent }) {
    let draft;
    try {
      draft = (
        await anchor.draft(input.audio, input.mimeType, { signal, audioId, context, dictionary, recent })
      ).trim();
    } catch (error) {
      log.warn("anchor_draft_failed", { audio_id: audioId, error: String(error?.message ?? error) });
      return null;
    }
    // 底稿是空的：多半没人说话，让原来的整理去判断（它会回无人声标记）
    if (draft === "") return null;
    let reply;
    try {
      reply = await metered("dictation", audioId, () =>
        client.generate({
          ...input,
          systemPrompt: anchorSystemPrompt(mode === "fix_clean"),
          reminder: anchorRequest(draft),
          context: formatHints({ context, dictionary, recent }),
          signal: withTimeout(signal),
        }),
      );
    } catch (error) {
      if (!signal?.aborted && described(error).kind === "unavailable") {
        log.warn("anchor_gemini_fallback_draft", {
          audio_id: audioId,
          draft_chars: draft.length,
          error: described(error).detail.slice(0, 200),
        });
        return draft;
      }
      throw error;
    }
    if (reply.problem) throw new LocalizedError(reply.problem);
    let result;
    try {
      result = applyEdits(draft, parseEdits(reply.text), { clean: mode === "fix_clean" });
    } catch (error) {
      log.warn("anchor_edits_unreadable", { audio_id: audioId, error: String(error?.message ?? error) });
      return draft;
    }
    // 日志只记个数和长度，改了什么交给 onResult（弹给用户看，不进日志）
    log.info("anchor_applied", {
      audio_id: audioId,
      mode,
      draft_chars: draft.length,
      applied: result.applied.length,
      rejected: result.rejected,
    });
    anchor.onResult({ audioId, mode, applied: result.applied, rejected: result.rejected });
    return result.text;
  }

  return {
    /**
     * 启动时发一个最小的请求。实测进程里第一次整理要 3.4–4.1 秒，之后稳定在 1.7–1.9 秒
     * （Gemini，闲置 3 分钟后也是）；先发这一个，慢的那一次就不会落在用户的第一句话上。
     * key 无效或模型名写错也会在这里暴露，不用等到第一次听写。
     */
    async warmUp() {
      try {
        await metered("check", null, () => client.ping({ signal: AbortSignal.timeout(timeoutMs) }));
      } catch (error) {
        throw described(error);
      }
    },

    /**
     * 用户开口说话了：让这一家先把要用的东西备好，说完整理时就用得上。现在只有 Gemini 有事做（建提示词缓存，
     * 见 providers/gemini-cache.mjs），花的钱记一笔"缓存"。备不好只是这一次贵一点，记一条警告，从不往外抛
     */
    async prepare() {
      if (!client.prepare) return;
      try {
        await metered("cache", null, () => client.prepare({ systemPrompt: SYSTEM_PROMPT }));
      } catch (error) {
        log.warn("prompt_cache_failed", { provider: provider.id, error: described(error).detail.slice(0, 300) });
      }
    },

    /**
     * @param {{ mimeType: string, signal?: AbortSignal, audioId?: string, context?: object | null, dictionary?: object[] | null, recent?: string[] | null }} options
     *   audioId：这是哪一次听写，记账时用；context：开口时读到的屏幕上下文（context-prompt.mjs），没有就是 null；
     *   dictionary：个人词典（storage/dictionary.mjs 的 forPrompt）；recent：前几次听写的成品（app/recent-dictations.mjs）
     * @returns {Promise<string>} 整理好的文字；没有人声时是空字符串
     */
    async refine(audio, { mimeType, signal, audioId = null, context = null, dictionary = null, recent = null }) {
      try {
        // 只换一次：夹着时间戳要重来时用的是同一份
        const input = audioTypes.includes(mimeType)
          ? { audio, mimeType }
          : await timed(log, () => transcode(audio, mimeType));
        const anchorMode = anchor?.mode() ?? "off";
        if (anchorMode !== "off") {
          const corrected = await refineByDraft(input, anchorMode, { signal, audioId, context, dictionary, recent });
          if (corrected !== null) return corrected;
        }
        const generateOnce = async () => {
          const reply = await metered("dictation", audioId, () =>
            client.generate({
              ...input,
              systemPrompt: SYSTEM_PROMPT,
              reminder: TASK_REMINDER,
              context: formatHints({ context, dictionary, recent }),
              signal: withTimeout(signal),
            }),
          );
          // 被拦下、被截断：适配器说了原因（一句 msg），照它说的报
          if (reply.problem) throw new LocalizedError(reply.problem);
          return textFromModelOutput(reply.text);
        };
        return await generateClean(generateOnce, log);
      } catch (error) {
        throw described(error);
      }
    },

    /**
     * 纯文本快速纠错（流式 3080 出底稿后用 Gemini 精修，免传音频，~0.5–0.8s）
     * @returns {Promise<{ text: string, applied: object[], rejected: number }>}
     */
    async polishDraftText(draft, { clean = false, audioId = null, signal, context = null, dictionary = null, recent = null } = {}) {
      const cleanDraft = String(draft ?? "").trim();
      if (!cleanDraft || !client.ask) return { text: cleanDraft, applied: [], rejected: 0 };
      const compactContext =
        context && typeof context.screen_text === "string" && context.screen_text.length > 1500
          ? { ...context, screen_text: context.screen_text.slice(-1500) }
          : context;
      const hints = formatHints({ context: compactContext, dictionary, recent });
      const promptText = [hints, anchorRequest(cleanDraft, { textOnly: true, clean })].filter(Boolean).join("\n\n");
      try {
        const reply = await metered("dictation", audioId, () =>
          client.ask({
            systemPrompt: anchorSystemPrompt(clean),
            text: promptText,
            signal: withTimeout(signal),
          }),
        );
        if (reply.problem) return { text: cleanDraft, applied: [], rejected: 0 };
        const result = applyEdits(cleanDraft, parseEdits(reply.text), { clean });
        anchor?.onResult?.({ audioId, mode: clean ? "fix_clean" : "fix", applied: result.applied, rejected: result.rejected });
        return result;
      } catch (error) {
        log.warn("stream_gemini_polish_fallback_draft", { audio_id: audioId, error: String(error?.message ?? error) });
        return { text: cleanDraft, applied: [], rejected: 0 };
      }
    },

    /**
     * 用户改了贴进去的字：问模型哪些是听错了的专有名词（learn-prompt.mjs）。这一家不支持纯文字问答时是 null
     * @param {{ inserted: string, edited: string }} edit
     * @param {{ audioId?: string | null, signal?: AbortSignal }} [options]
     * @returns {Promise<{ term: string, heard: string }[] | null>}
     */
    async learn(edit, { audioId = null, signal } = {}) {
      if (!client.ask) return null;
      try {
        const reply = await metered("learn", audioId, () =>
          client.ask({ systemPrompt: LEARN_PROMPT, text: learnRequest(edit), signal: withTimeout(signal) }),
        );
        if (reply.problem) throw new LocalizedError(reply.problem);
        return wordsFromReply(reply.text);
      } catch (error) {
        throw described(error);
      }
    },
  };
}

/** 换格式花了多久记一笔：它算在用户等成品的时间里 */
async function timed(log, transcode) {
  const startedAt = performance.now();
  const converted = await transcode();
  log.info("audio_transcoded", { to: converted.mimeType, ms: Math.round(performance.now() - startedAt) });
  return converted;
}

/**
 * 按用户选的厂商和模型装出一个 refiner：清单里找到那一家，加载它的适配器，交给上面的共用流程。
 * @param {object} options
 * @param {{ provider: string, model: string }} options.choice
 * @param {string} options.apiKey
 * @param {string} [options.thinkingLevel] 只有 Gemini 用得上
 * @param {(record: object) => void} [options.onCall] 记账，见 createRefiner
 * @param {object} [options.anchor] 底稿纠错，见 createRefiner
 * @param {() => string} [options.fallbackModel] 主模型忙时的备用模型（现读，空 = 不降级），只有 Gemini 用得上
 */
export async function createModelRefiner({
  choice,
  apiKey,
  thinkingLevel,
  timeoutMs,
  log,
  onCall,
  anchor,
  fallbackModel,
  vertexLocation,
}) {
  const provider = findProvider(choice.provider);
  if (!provider) throw new LocalizedError(msg("key.unknownProvider", { id: choice.provider }));
  const adapter = await provider.load();
  return createRefiner({
    provider,
    client: adapter.createClient({ apiKey, model: choice.model, thinkingLevel, log, fallbackModel, vertexLocation }),
    audioTypes: adapter.AUDIO_TYPES,
    classify: adapter.classifyError,
    apiKey,
    timeoutMs,
    log,
    onCall,
    anchor,
  });
}

/**
 * 拿一次成品；里面夹着时间戳就重来一次，用第二次的结果。
 * 不直接把时间戳删掉，是因为他也可能真的说了钟点：重来一遍还有，就当是他说的。
 * 原版 2853 条成品里没有一条带这种写法，所以多出来的这一次请求几乎只落在写坏的成品上。
 *
 * @param {() => Promise<string>} generateOnce
 * @param {{ warn: (event: string, fields: object) => void }} log
 */
export async function generateClean(generateOnce, log) {
  const first = await generateOnce();
  if (!STRAY_TIMESTAMP.test(first)) return first;
  log.warn("refine_retry", { reason: "成品里夹着时间戳" });
  return generateOnce();
}
