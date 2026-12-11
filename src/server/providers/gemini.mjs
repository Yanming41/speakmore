import { GoogleGenAI } from "@google/genai";
import { msg } from "../../i18n/index.mjs";
import { quote } from "./errors.mjs";
import { cacheMissing, createPromptCache } from "./gemini-cache.mjs";
import { costOf } from "./prices/gemini.mjs";

const VERTEX_EXPRESS_KEY = /^AQ\.[A-Za-z0-9_-]{20,}$/;

/**
 * 识别 Gemini 的认证方式：
 *  - GCP Service Account JSON（{"type":"service_account",...}）→ Vertex AI OAuth
 *  - "vertex:<key>" 或 AQ. 开头的 Express API key → Vertex AI Express Mode
 *  - 普通 API key → Gemini Developer API（AI Studio）
 */
export function parseVertexCredential(apiKey, { location = "global", project = "" } = {}) {
  const raw = String(apiKey ?? "").trim();
  if (raw.startsWith("{")) {
    try {
      const credentials = JSON.parse(raw);
      if (
        credentials &&
        typeof credentials === "object" &&
        credentials.type === "service_account" &&
        typeof credentials.project_id === "string" &&
        credentials.project_id &&
        typeof credentials.client_email === "string" &&
        credentials.client_email &&
        typeof credentials.private_key === "string" &&
        credentials.private_key
      ) {
        return {
          mode: "service_account",
          project: project || credentials.project_id,
          location: location || credentials.vertex_location || "global",
          credentials,
        };
      }
    } catch {
      // 不是合法 JSON，按普通 key 处理（会由上层拒掉）
    }
  }
  if (/^vertex:/i.test(raw)) {
    return { mode: "express", apiKey: raw.slice("vertex:".length).trim() };
  }
  if (VERTEX_EXPRESS_KEY.test(raw)) {
    return { mode: "express", apiKey: raw };
  }
  return { mode: "api_key", apiKey: raw };
}

export function createGeminiSdk(apiKey, { location, project, Client = GoogleGenAI } = {}) {
  const parsed = parseVertexCredential(apiKey, { location, project });
  if (parsed.mode === "service_account") {
    return new Client({
      vertexai: true,
      project: parsed.project,
      location: parsed.location,
      googleAuthOptions: { credentials: parsed.credentials },
    });
  }
  if (parsed.mode === "express") {
    return new Client({ vertexai: true, apiKey: parsed.apiKey });
  }
  return new Client({ apiKey: parsed.apiKey });
}

// Gemini 的适配器：一次请求同时完成识别和整理，录音原样交过去。
// 原版服务端内部怎么做的看不到；选一步到位，是因为只需要一家服务、一次请求。

/**
 * 悬浮条录的 WebM、原版的 Ogg 都直接收。实测 7 块首尾相接的链式 Ogg 也能从头识别到尾。
 * WAV 也收：评测把各种来源的录音统一洗成 16 kHz 的 WAV（bench/），云端和本地模型吃的是同一份
 */
export const AUDIO_TYPES = ["audio/ogg", "audio/webm", "audio/wav"];

const QUIET = { info() {}, warn() {}, error() {} };

/** 对面忙不过来：503（high demand）、500、429 限流。这几种过一会儿再发多半就好；key、模型名这类问题重发没用 */
export function isOverloaded(error) {
  const status = Number(error?.status ?? error?.code);
  if (status === 503 || status === 500 || status === 429) return true;
  return /"code":\s*(503|500|429)\b|UNAVAILABLE|RESOURCE_EXHAUSTED|high demand/.test(String(error?.message ?? ""));
}

const RETRY_DELAYS_MS = [700, 1800];

/** 一次请求最多等多久。界面只等 20 秒，主模型卡住（不报错也不回话）时得留出时间给备用模型 */
const ATTEMPT_TIMEOUT_MS = 9000;

const sleep = (ms, signal) =>
  new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });

/**
 * 2.5 系列不认 thinkingLevel，只认 thinkingBudget（0 = 不思考）；
 * 3.7 / 3.8 系列与 Pro 不接受 MINIMAL，传 MINIMAL 时降一格改用 LOW
 */
const thinkingFor = (model, thinkingLevel) => {
  if (/^gemini-2\.5/.test(model)) return { thinkingBudget: 0 };
  if (thinkingLevel === "MINIMAL" && /^gemini-(3\.[78]|3\.1-pro|4)/.test(model)) {
    return { thinkingLevel: "LOW" };
  }
  return { thinkingLevel };
};

/**
 * @param {object} options
 * @param {string} options.apiKey
 * @param {string} options.model
 * @param {string} options.thinkingLevel
 * @param {{ info: Function, warn: Function, error: Function }} [options.log]
 * @param {() => string} [options.fallbackModel] 主模型一直忙时改用的备用模型，现读；空字符串 = 不降级
 * @param {number[]} [options.retryDelaysMs] 忙时重试前各等多久，测试时换成 0
 * @param {number} [options.attemptTimeoutMs] 每次请求最多等多久，到点没回话当作主模型卡住
 * @param {() => Date} [options.now] 测试时换成固定的
 * @param {GoogleGenAI} [options.sdk] 测试时换成假的
 */
export function createClient({
  apiKey,
  model,
  thinkingLevel,
  log = QUIET,
  fallbackModel = () => "",
  vertexLocation = () => process.env.GOOGLE_CLOUD_LOCATION || "global",
  retryDelaysMs = RETRY_DELAYS_MS,
  attemptTimeoutMs = ATTEMPT_TIMEOUT_MS,
  now = () => new Date(),
  sdk,
}) {
  const location =
    String((typeof vertexLocation === "function" ? vertexLocation() : vertexLocation) ?? "").trim() || "global";
  const client = sdk ?? createGeminiSdk(apiKey, { location });
  const promptCache = createPromptCache({ caches: client.caches, model, now, log });

  /**
   * 对面忙或卡住时的两道保险：
   *  - 忙（503 等）：在主模型上等一小会儿重发，最多两次；
   *  - 卡住（一次请求 attemptTimeoutMs 内没回话）：重发多半还是卡，直接换备用模型。
   * 都不行就换备用模型发一次。备用也失败时抛主模型的那个错，用户看到的还是主模型的问题，不被备用的另一种错带偏
   * @param {(useModel: string, isFallback: boolean, attemptSignal: AbortSignal | undefined) => Promise<{ model: string, response: object }>} attempt
   * @param {AbortSignal} [signal] 调用方的（用户取消、总超时）：它到了就不再重试
   */
  async function resilient(attempt, signal) {
    const withLimit = () => {
      const limit = AbortSignal.timeout(attemptTimeoutMs);
      return signal ? AbortSignal.any([signal, limit]) : limit;
    };
    const failures = [];
    let failure;
    for (let tried = 0; ; tried++) {
      const t0 = performance.now();
      try {
        const result = await attempt(model, false, withLimit());
        return { ...result, failures };
      } catch (error) {
        if (signal?.aborted) throw error;
        const hung = error?.name === "AbortError" || error?.name === "TimeoutError";
        if (!hung && !isOverloaded(error)) throw error;
        failures.push({ model, reason: hung ? "timeout" : "error", latencyMs: Math.round(performance.now() - t0) });
        failure = error;
        if (hung) {
          log.warn("model_hung", { model, after_ms: attemptTimeoutMs });
          break;
        }
        if (tried >= retryDelaysMs.length) break;
        log.warn("model_retry", { model, attempt: tried + 1, error: String(error?.message ?? error).slice(0, 160) });
        await sleep(retryDelaysMs[tried], signal);
        if (signal?.aborted) throw error;
      }
    }
    const backup = String(fallbackModel() ?? "").trim();
    if (!backup || backup === model) throw failure;
    try {
      const result = await attempt(backup, true, withLimit());
      log.warn("model_fallback", { from: model, to: backup });
      return { ...result, failures };
    } catch (error) {
      log.warn("model_fallback_failed", { to: backup, error: String(error?.message ?? error).slice(0, 160) });
      throw failure;
    }
  }

  return {
    /** 开口说话时调：把提示词缓存建好或者往后续（gemini-cache.mjs）。返回这一次花的钱，没做什么时是 null */
    prepare({ systemPrompt }) {
      return promptCache.prepare(systemPrompt);
    },

    /**
     * 最小的请求：只要 1 个 token。key 无效、模型名或档位写错都会在这里暴露。
     * 只要 1 个 token 时它说"没有正常结束"（MAX_TOKENS），这不算失败
     */
    async ping({ signal }) {
      const response = await client.models.generateContent({
        model,
        contents: "1",
        config: { maxOutputTokens: 1, thinkingConfig: thinkingFor(model, thinkingLevel), abortSignal: signal },
      });
      return { usage: replyOf(response, { model, at: now() }).usage };
    },

    /**
     * 只有文字的一问一答，回 JSON。学词用（refine/learn-prompt.mjs）：量小、不常有，不走提示词缓存
     * @returns {Promise<{ text: string | null | undefined, problem: object | null, usage: object }>}
     */
    async ask({ systemPrompt, text, signal }) {
      const {
        model: used,
        response,
        failures,
      } = await resilient(
        async (useModel, _isFallback, attemptSignal) => ({
          model: useModel,
          response: await client.models.generateContent({
            model: useModel,
            contents: [{ role: "user", parts: [{ text }] }],
            config: {
              systemInstruction: systemPrompt,
              responseMimeType: "application/json",
              thinkingConfig: thinkingFor(useModel, thinkingLevel),
              abortSignal: attemptSignal,
            },
          }),
        }),
        signal,
      );
      const reply = replyOf(response, { model: used, at: now() });
      return failures?.length ? { ...reply, failures } : reply;
    },

    /**
     * 有能用的提示词缓存就带上它（这时不能再写 systemInstruction，实测 400），没有就照原样发。
     * 缓存在那边已经没了的话，这一次照原样再发一遍
     * @returns {Promise<{ text: string | null | undefined, problem: object | null, usage: object }>} 见 replyOf
     */
    async generate({ audio, mimeType, systemPrompt, reminder, context = null, signal }) {
      // 不设 temperature。设成 0 时，60 条真实录音里有 10 条成品是坏的（开头多出一个不相干的外文词、
      // 只出了开头一小截、中间一长串下划线），去掉这个设置后同一批降到 5 条，截断和下划线没再出现。
      const send = (prompt, useModel, attemptSignal) =>
        client.models.generateContent({
          model: useModel,
          contents: [
            {
              role: "user",
              parts: [
                // 屏幕上下文放在录音前面：先知道场合和屏幕上的词，再听
                ...(context ? [{ text: context }] : []),
                { inlineData: { mimeType, data: audio.toString("base64") } },
                { text: reminder },
              ],
            },
          ],
          config: { ...prompt, thinkingConfig: thinkingFor(useModel, thinkingLevel), abortSignal: attemptSignal },
        });
      const {
        model: used,
        response,
        failures,
      } = await resilient(async (useModel, isFallback, attemptSignal) => {
        // 提示词缓存是按主模型建的，备用模型用不了，照原样带上提示词
        const cached = isFallback ? null : promptCache.nameFor(systemPrompt);
        if (cached === null) {
          return {
            model: useModel,
            response: await send({ systemInstruction: systemPrompt }, useModel, attemptSignal),
          };
        }
        try {
          return { model: useModel, response: await send({ cachedContent: cached }, useModel, attemptSignal) };
        } catch (error) {
          if (!cacheMissing(error)) throw error;
          promptCache.forget(cached);
          return {
            model: useModel,
            response: await send({ systemInstruction: systemPrompt }, useModel, attemptSignal),
          };
        }
      }, signal);
      const reply = replyOf(response, { model: used, at: now() });
      return failures?.length ? { ...reply, failures } : reply;
    },
  };
}

/** 用量里某一类输入（AUDIO、TEXT…）有多少 token */
const tokensOf = (details, modality) => details?.find((detail) => detail.modality === modality)?.tokenCount ?? 0;

/**
 * Gemini 的回话 → 模型的原文、用不了的原因、这一次的用量。
 * 用不了的回话（被拦下、被截断）也收了钱，所以不在这里抛错：用量照样带回去记账，由调用方报错。
 * 用量的字段对着实测的回话写的：promptTokenCount 含音频和命中缓存的，candidatesTokenCount 不含思考的，
 * 没有的项（不思考时没有 thoughtsTokenCount）就是 0。
 * @param {{ model: string, at: Date }} request 请求的型号、什么时候调的。按回话报的型号（modelVersion）算钱：
 *   停用的型号会被转给别的（实测请求 gemini-3.5-flash，回话的是 gemini-3.6-flash）。回话报的型号查不到价
 *   （比如带了后缀的变体名）时退回去按请求的型号算，总比说不知道强
 * @returns {{ text: string | null | undefined, problem: object | null, usage: object }} problem 是一句 msg
 */
export function replyOf(response, { model, at }) {
  const meta = response.usageMetadata ?? {};
  const audio = tokensOf(meta.promptTokensDetails, "AUDIO");
  const cachedAudio = tokensOf(meta.cacheTokensDetails, "AUDIO");
  const input = meta.promptTokenCount ?? 0;
  const cached = meta.cachedContentTokenCount ?? 0;
  const thinking = meta.thoughtsTokenCount ?? 0;
  const output = (meta.candidatesTokenCount ?? 0) + thinking;
  const billed = response.modelVersion ?? model;
  const tokens = { text: input - audio, audio, cachedText: cached - cachedAudio, cachedAudio, output };
  const usage = {
    model: billed,
    inputTokens: input,
    audioTokens: audio,
    cachedTokens: cached,
    outputTokens: output,
    thinkingTokens: thinking,
    costUsd: costOf(billed, tokens, at) ?? costOf(model, tokens, at),
  };

  const blockReason = response.promptFeedback?.blockReason;
  // 被截断或被拦下的半截文字不能当成品贴出去
  const finishReason = response.candidates?.[0]?.finishReason;
  const problem = blockReason
    ? msg("model.blocked", { provider: "Gemini", reason: blockReason })
    : finishReason && finishReason !== "STOP"
      ? msg("model.unfinished", { provider: "Gemini", reason: finishReason })
      : null;
  return { text: problem ? null : response.text, problem, usage };
}

/** Gemini 的报错是一整段 JSON：{"error":{"code":503,"message":"…","status":"UNAVAILABLE"}}。不是这种形状时是 null */
function geminiError(detail) {
  try {
    const { error } = JSON.parse(detail);
    return typeof error?.message === "string" ? error : null;
  } catch {
    return null;
  }
}

/**
 * 认 Gemini 自己的报错（都是实测到的：假 key、写错的模型名、它偶尔回的 503）。不认得的返回 null。
 * @param {unknown} _error
 * @param {string} detail 抹掉 key 之后的报错原文
 */
export function classifyError(_error, detail) {
  if (/API key not valid|API_KEY_INVALID|invalid_grant|Invalid JWT|DECODER routines::unsupported/i.test(detail)) {
    return { kind: "key", problem: msg("model.keyInvalid") };
  }
  const gemini = geminiError(detail);
  if (gemini === null) return null;
  const said = quote(gemini.message);
  if (gemini.code >= 500 || gemini.code === 429) {
    return { kind: "unavailable", problem: msg("model.unavailable", { provider: "Gemini", said }) };
  }
  if (gemini.code === 401 || gemini.status === "UNAUTHENTICATED") {
    return { kind: "key", problem: msg("model.keyInvalid") };
  }
  return { kind: "other", problem: msg("model.rejected", { provider: "Gemini", said }) };
}
