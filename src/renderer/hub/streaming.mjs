import { t } from "../shared/i18n.mjs";
import { describeError } from "../shared/setup-text.mjs";

// 侧栏「流式识别」页：对标手机端 SpeakMoreSettingsActivity 的详细卡片控制面板。
// 全部选项读写同一份 settings.json，与模型页下方的简化下拉框实时同步，改动后下一次说话即生效。

const $ = (id) => document.getElementById(id);

const PRESETS = ["3080_gemini", "3080_local", "cloud_gemini"];
const PRESET_MATCHERS = {
  "3080_gemini": (o) => o.streamMode?.value === "hybrid_2pass" && o.s2wBackend?.value === "gemini",
  "3080_local": (o) => o.streamMode?.value === "hybrid_2pass" && o.s2wBackend?.value === "local_3080",
  cloud_gemini: (o) => o.streamMode?.value === "gemini_direct",
};
const STREAM_MODES = ["hybrid_2pass", "qwen3_bhpr", "chunked_vad", "paraformer", "off", "gemini_direct"];
const S2W_BACKENDS = ["gemini", "local_3080", "off"];

/**
 * @param {{ refresh: () => Promise<object> }} options
 */
export function createStreaming({ refresh }) {
  const statusEl = $("streaming-status");
  const presetsWrap = $("streaming-presets");
  const modesWrap = $("streaming-modes");
  const polishesWrap = $("streaming-polishes");
  const liveS2wEl = $("streaming-live-s2w");
  const geminiCleanEl = $("streaming-gemini-clean");
  const anchorUrlEl = $("streaming-anchor-url");
  const syncUrlEl = $("streaming-sync-url");
  const saveUrlsBtn = $("streaming-save-urls");
  const pingBtn = $("streaming-ping-3080");
  const syncRimeBtn = $("streaming-sync-rime");

  let urlsInitialized = false;

  function showStatus(message, tone = "") {
    if (!statusEl) return;
    statusEl.textContent = message ? t.text(message) : "";
    statusEl.dataset.tone = tone;
    statusEl.hidden = !message;
  }

  function makeChoiceButton({ title, desc, role, checkedAttr, onClick }) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "stream-choice";
    if (role) btn.setAttribute("role", role);
    btn.setAttribute(checkedAttr, "false");
    const head = document.createElement("span");
    head.className = "stream-choice-head";
    if (role === "radio") {
      const dot = document.createElement("span");
      dot.className = "stream-radio-dot";
      dot.setAttribute("aria-hidden", "true");
      head.append(dot);
    }
    const label = document.createElement("span");
    label.textContent = title;
    head.append(label);
    const body = document.createElement("p");
    body.className = "stream-choice-desc";
    body.textContent = desc;
    btn.append(head, body);
    btn.addEventListener("click", onClick);
    return btn;
  }

  const presetNodes = new Map();
  if (presetsWrap) {
    for (const id of PRESETS) {
      const btn = makeChoiceButton({
        title: t(`streaming.presets.${id}.title`),
        desc: t(`streaming.presets.${id}.desc`),
        checkedAttr: "aria-pressed",
        onClick: async () => {
          showStatus(null);
          try {
            await window.speakmore.applyStreamPreset(id);
            showStatus(t("plaza.context.presetApplied", { name: t(`streaming.presets.${id}.title`) }));
          } catch (error) {
            showStatus(t("plaza.context.failed", { reason: describeError(error) }), "problem");
          }
          await refresh();
        },
      });
      presetNodes.set(id, btn);
      presetsWrap.append(btn);
    }
  }

  const modeNodes = new Map();
  if (modesWrap) {
    for (const id of STREAM_MODES) {
      const btn = makeChoiceButton({
        title: t(`streaming.modes.${id}.title`),
        desc: t(`streaming.modes.${id}.desc`),
        role: "radio",
        checkedAttr: "aria-checked",
        onClick: async () => {
          showStatus(null);
          try {
            const res = await window.speakmore.setContextOption("streamMode", id);
            showStatus(res.note ?? null);
          } catch (error) {
            showStatus(t("plaza.context.failed", { reason: describeError(error) }), "problem");
          }
          await refresh();
        },
      });
      modeNodes.set(id, btn);
      modesWrap.append(btn);
    }
  }

  const polishNodes = new Map();
  if (polishesWrap) {
    for (const id of S2W_BACKENDS) {
      const btn = makeChoiceButton({
        title: t(`streaming.polishes.${id}.title`),
        desc: t(`streaming.polishes.${id}.desc`),
        role: "radio",
        checkedAttr: "aria-checked",
        onClick: async () => {
          showStatus(null);
          try {
            const res = await window.speakmore.setContextOption("s2wBackend", id);
            showStatus(res.note ?? null);
          } catch (error) {
            showStatus(t("plaza.context.failed", { reason: describeError(error) }), "problem");
          }
          await refresh();
        },
      });
      polishNodes.set(id, btn);
      polishesWrap.append(btn);
    }
  }

  if (liveS2wEl) {
    liveS2wEl.addEventListener("change", async (event) => {
      showStatus(null);
      try {
        const res = await window.speakmore.setContextOption("liveS2w", event.target.checked ? "on" : "off");
        showStatus(res.note ?? null);
      } catch (error) {
        showStatus(t("plaza.context.failed", { reason: describeError(error) }), "problem");
      }
      await refresh();
    });
  }

  if (geminiCleanEl) {
    geminiCleanEl.addEventListener("change", async (event) => {
      showStatus(null);
      try {
        const res = await window.speakmore.setContextOption("geminiClean", event.target.checked ? "on" : "off");
        showStatus(res.note ?? null);
      } catch (error) {
        showStatus(t("plaza.context.failed", { reason: describeError(error) }), "problem");
      }
      await refresh();
    });
  }

  if (saveUrlsBtn) {
    saveUrlsBtn.addEventListener("click", async () => {
      saveUrlsBtn.disabled = true;
      showStatus(null);
      try {
        await window.speakmore.setStreamUrls({
          anchorUrl: anchorUrlEl?.value ?? "",
          syncUrl: syncUrlEl?.value ?? "",
        });
        showStatus(t("streaming.urlsSaved"));
      } catch (error) {
        showStatus(t("plaza.context.failed", { reason: describeError(error) }), "problem");
      } finally {
        saveUrlsBtn.disabled = false;
      }
      await refresh();
    });
  }

  if (pingBtn) {
    pingBtn.addEventListener("click", async () => {
      pingBtn.disabled = true;
      showStatus(t("plaza.context.pingRunning"));
      try {
        const res = await window.speakmore.ping3080();
        if (res.ok) {
          showStatus(res.summary || t("plaza.context.pingOk", { ms: res.ms, version: res.data?.version || "ok" }));
        } else {
          showStatus(t("plaza.context.pingFail", { reason: res.error || "unreachable" }), "problem");
        }
      } catch (error) {
        showStatus(t("plaza.context.pingFail", { reason: describeError(error) }), "problem");
      } finally {
        pingBtn.disabled = false;
      }
    });
  }

  if (syncRimeBtn) {
    syncRimeBtn.addEventListener("click", async () => {
      syncRimeBtn.disabled = true;
      showStatus(t("streaming.syncRimeRunning"));
      try {
        const res = await window.speakmore.syncRimeNow();
        if (res.ok) {
          showStatus(t("streaming.syncRimeOk", { detail: res.output || "ok" }));
        } else {
          showStatus(t("streaming.syncRimeFail", { reason: res.error || "failed" }), "problem");
        }
      } catch (error) {
        showStatus(t("streaming.syncRimeFail", { reason: describeError(error) }), "problem");
      } finally {
        syncRimeBtn.disabled = false;
      }
    });
  }

  return {
    render(setup) {
      const opts = setup.contextOptions ?? {};
      for (const [id, btn] of presetNodes.entries()) {
        const active = Boolean(PRESET_MATCHERS[id]?.(opts));
        btn.setAttribute("aria-pressed", String(active));
      }
      const curMode = opts.streamMode?.value ?? "off";
      for (const [id, btn] of modeNodes.entries()) {
        btn.setAttribute("aria-checked", String(id === curMode));
      }
      const curPolish = opts.s2wBackend?.value ?? "gemini";
      for (const [id, btn] of polishNodes.entries()) {
        btn.setAttribute("aria-checked", String(id === curPolish));
      }
      if (liveS2wEl) liveS2wEl.checked = (opts.liveS2w?.value ?? "on") === "on";
      if (geminiCleanEl) geminiCleanEl.checked = (opts.geminiClean?.value ?? "off") === "on";
      if (!urlsInitialized && setup.streamUrls) {
        if (anchorUrlEl) anchorUrlEl.value = setup.streamUrls.anchorUrl === "off" ? "" : setup.streamUrls.anchorUrl;
        if (syncUrlEl) syncUrlEl.value = setup.streamUrls.syncUrl === "off" ? "" : setup.streamUrls.syncUrl;
        urlsInitialized = true;
      }
    },
  };
}
