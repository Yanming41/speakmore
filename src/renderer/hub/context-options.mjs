import { t } from "../shared/i18n.mjs";
import { describeError } from "../shared/setup-text.mjs";

// 模型页"原生""润色"两类下面的"上下文"：整理时和录音一起交给模型的参考各交多少
// （屏幕文字上限、前几次听写几条、个人词典交不交）。存在设置里，下一次听写时主进程现读（app/main.mjs）。

const $ = (id) => document.getElementById(id);

/** 各项对应页面上哪个下拉框，选项怎么写 */
const FIELDS = {
  streamMode: { id: "context-stream-mode", label: (value) => t(`streamModes.${value}`) },
  s2wBackend: { id: "context-s2w-backend", label: (value) => t(`s2wBackends.${value}`) },
  liveS2w: { id: "context-live-s2w", label: (value) => t(`liveS2ws.${value}`) },
  geminiClean: { id: "context-gemini-clean", label: (value) => t(`geminiCleans.${value}`) },
  screenText: {
    id: "context-screen-text",
    label: (value) => (value === "0" ? t("screenTexts.off") : t("screenTexts.chars", { count: value })),
  },
  recentCount: {
    id: "context-recent-count",
    label: (value) => (value === "0" ? t("recentCounts.off") : t("recentCounts.some", { count: value })),
  },
  dictionaryHint: { id: "context-dictionary-hint", label: (value) => t(`dictionaryHints.${value}`) },
  anchor: { id: "context-anchor", label: (value) => t(`anchors.${value}`) },
};

const PRESET_MATCHERS = {
  "3080_gemini": (o) => o.streamMode?.value === "hybrid_2pass" && o.s2wBackend?.value === "gemini",
  "3080_local": (o) => o.streamMode?.value === "hybrid_2pass" && o.s2wBackend?.value === "local_3080",
  cloud_gemini: (o) => o.streamMode?.value === "gemini_direct",
};

/**
 * @param {{ refresh: () => Promise<object> }} options refresh：重新问主进程要一份状态，并让整个窗口跟着更新
 */
export function createContextOptions({ refresh }) {
  function showNote(message, tone = "") {
    $("context-note").textContent = t.text(message);
    $("context-note").dataset.tone = tone;
    $("context-note").hidden = !message;
  }

  for (const [name, { id }] of Object.entries(FIELDS)) {
    const el = $(id);
    if (!el) continue;
    el.addEventListener("change", async (event) => {
      showNote(null);
      try {
        const result = await window.speakmore.setContextOption(name, event.target.value);
        showNote(result.note ?? null);
      } catch (error) {
        showNote(t("plaza.context.failed", { reason: describeError(error) }), "problem");
      }
      await refresh();
    });
  }

  const presetButtons = Array.from(document.querySelectorAll("[data-stream-preset]"));
  for (const btn of presetButtons) {
    btn.addEventListener("click", async () => {
      const presetId = btn.dataset.streamPreset;
      showNote(null);
      try {
        await window.speakmore.applyStreamPreset(presetId);
        showNote(t("plaza.context.presetApplied", { name: btn.textContent.trim() }));
      } catch (error) {
        showNote(t("plaza.context.failed", { reason: describeError(error) }), "problem");
      }
      await refresh();
    });
  }

  const pingBtn = $("stream-ping-3080");
  if (pingBtn) {
    pingBtn.addEventListener("click", async () => {
      pingBtn.disabled = true;
      showNote(t("plaza.context.pingRunning"));
      try {
        const res = await window.speakmore.ping3080();
        if (res.ok) {
          showNote(t("plaza.context.pingOk", { ms: res.ms, version: res.data?.version || "ok" }));
        } else {
          showNote(t("plaza.context.pingFail", { reason: res.error || "unreachable" }), "problem");
        }
      } catch (error) {
        showNote(t("plaza.context.pingFail", { reason: describeError(error) }), "problem");
      } finally {
        pingBtn.disabled = false;
      }
    });
  }

  return {
    /** @param {object} setup getSetup 给的整份状态 */
    render(setup) {
      for (const [name, { id, label }] of Object.entries(FIELDS)) {
        const el = $(id);
        const entry = setup.contextOptions?.[name];
        if (!el || !entry) continue;
        const { value, choices } = entry;
        el.replaceChildren(...choices.map((choice) => new Option(label(choice), choice, false, choice === value)));
      }
      for (const btn of presetButtons) {
        const matcher = PRESET_MATCHERS[btn.dataset.streamPreset];
        const active = Boolean(matcher?.(setup.contextOptions ?? {}));
        btn.classList.toggle("primary", active);
      }
    },
  };
}
