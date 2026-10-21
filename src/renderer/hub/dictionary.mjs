import { $ } from "../shared/dom.mjs";
import { t } from "../shared/i18n.mjs";
import { toast } from "./toast.mjs";

// 个人词典一页：列出词、自己加一个、删一个、从 CSV 导入。词存在主进程那边（storage/dictionary.mjs），
// 听写时交给模型；从修改里学到的词由主进程加进来，再通知这里刷新（dictionary:changed）。

const errorText = (error) => (error instanceof Error ? error.message : String(error));

export function createDictionary() {
  const list = $("dictionary-words");
  const empty = $("dictionary-empty");
  const problem = $("dictionary-error");
  const rowTemplate = $("dictionary-row");

  function showError(text) {
    problem.textContent = text;
    problem.hidden = false;
  }

  function render(words) {
    problem.hidden = true;
    empty.hidden = words.length > 0;
    list.hidden = words.length === 0;
    list.replaceChildren(
      ...words.map((word) => {
        const node = rowTemplate.content.firstElementChild.cloneNode(true);
        node.querySelector(".word-term").textContent = word.term;
        node.querySelector(".word-heard").textContent = word.heard?.length
          ? t("dictionary.heard", { heard: word.heard.join("、") })
          : "";
        node.querySelector(".word-source").textContent = word.source === "manual" ? "" : t(`dictionary.${word.source}`);
        node.querySelector(".remove").addEventListener("click", async () => {
          try {
            await window.speakmore.removeWord(word.term);
            await refresh();
          } catch (error) {
            showError(t("dictionary.failed", { reason: errorText(error) }));
          }
        });
        return node;
      }),
    );
  }

  async function refresh() {
    try {
      render(await window.speakmore.listWords());
    } catch (error) {
      showError(t("dictionary.loadError", { reason: errorText(error) }));
    }
  }

  $("dictionary-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const term = $("dictionary-term").value.trim();
    if (!term) return;
    const heard = $("dictionary-heard")
      .value.split(/[,，、]/)
      .map((h) => h.trim())
      .filter(Boolean);
    try {
      await window.speakmore.addWord(term, heard);
      $("dictionary-term").value = "";
      $("dictionary-heard").value = "";
      await refresh();
    } catch (error) {
      showError(t("dictionary.failed", { reason: errorText(error) }));
    }
  });

  const file = $("dictionary-file");
  $("dictionary-import").addEventListener("click", () => file.click());
  file.addEventListener("change", async () => {
    const [chosen] = file.files;
    file.value = "";
    if (!chosen) return;
    try {
      const result = await window.speakmore.importWords(await chosen.text());
      toast(t("dictionary.imported", result));
      await refresh();
    } catch (error) {
      showError(t("dictionary.failed", { reason: errorText(error) }));
    }
  });

  return { refresh };
}
