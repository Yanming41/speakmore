import { t } from "../shared/i18n.mjs";
import { describeError } from "../shared/setup-text.mjs";

// 模型页"原生""润色"两类下面的"上下文"：整理时和录音一起交给模型的参考各交多少
// （屏幕文字上限、前几次听写几条、个人词典交不交）。存在设置里，下一次听写时主进程现读（app/main.mjs）。

const $ = (id) => document.getElementById(id);

/** 各项对应页面上哪个下拉框，选项怎么写 */
const FIELDS = {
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
    $(id).addEventListener("change", async (event) => {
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

  return {
    /** @param {object} setup getSetup 给的整份状态 */
    render(setup) {
      for (const [name, { id, label }] of Object.entries(FIELDS)) {
        const { value, choices } = setup.contextOptions[name];
        $(id).replaceChildren(...choices.map((choice) => new Option(label(choice), choice, false, choice === value)));
      }
    },
  };
}
