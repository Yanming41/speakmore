import { localize, t } from "../shared/i18n.mjs";
import { createContextOptions } from "./context-options.mjs";
import { createDictionary } from "./dictionary.mjs";
import { createHistory } from "./history.mjs";
import { createHome } from "./home.mjs";
import { createModePicker } from "./mode-picker.mjs";
import { createModels } from "./models.mjs";
import { createPresetPicker } from "./preset-picker.mjs";
import { createSettings, fixTarget } from "./settings.mjs";
import { createStreaming } from "./streaming.mjs";

// 主窗口：对应原版的 hub.html。左边侧栏切换首页、流式识别、模型、历史记录和词典，设置是盖在上面的玻璃对话框。
// 选哪种识别方式在首页标题旁的选单里（mode-picker.mjs），各种方式里用的模型在模型页换：两边能互相跳。
// 模型页标题旁是推荐组合（preset-picker.mjs）：方式和模型一起换成一套。
// 数据都在主进程：有新记录、记了新的账时它通知这里重读；能不能用、还差什么变了时也一样。

const $ = (id) => document.getElementById(id);
const ROUTES = ["home", "streaming", "models", "history", "dictionary"];

// 页面上写死的字先按界面语言填上，下面各块再画自己的
localize();

const home = createHome();
const streaming = createStreaming({ refresh: refreshSetup });
const history = createHistory();
const dictionary = createDictionary();
const settings = createSettings({ refresh: refreshSetup });
const models = createModels({
  refresh: refreshSetup,
  pickMode: () => {
    navigate("home");
    $("mode-picker").showPopover();
  },
});
const contextOptions = createContextOptions({ refresh: refreshSetup });
const presetPicker = createPresetPicker({
  refresh: refreshSetup,
  configureKey: (platform) => {
    navigate("models");
    models.show({ tab: "keys", platform });
  },
});
const modePicker = createModePicker({
  refresh: refreshSetup,
  configure: ({ tab, platform }) => {
    navigate("models");
    models.show({ tab, platform });
  },
  openStreaming: () => navigate("streaming"),
});

/** 最近一次拿到的状态：横幅、设置对话框都按它画 */
let setup = null;

function navigate(route) {
  const name = ROUTES.includes(route) ? route : "home";
  for (const page of document.querySelectorAll(".page")) page.hidden = page.dataset.route !== name;
  for (const item of document.querySelectorAll(".nav-item")) {
    if (item.dataset.route === name) item.setAttribute("aria-current", "page");
    else item.removeAttribute("aria-current");
  }
  document.querySelector(".content").scrollTop = 0;
  document.querySelector(".content").removeAttribute("data-scrolled");
  if (name === "models") models.shown();
  if (name === "home") home.shown();
  // 记在地址里：换语言时页面重新加载，回到的还是这一页。打开时带的 pane 也一并去掉，免得重新加载时设置又弹出来
  window.history.replaceState(null, "", `?route=${name}`);
}

/**
 * 顶上那一条：还差什么才能用，或者能用但打了折扣。准备中、都齐了时不出现。
 * 差的是这种识别方式要的东西（key、本机模型）时，除了去补，也能直接换一种方式：哪种方式都随时能换
 */
function renderBanner(current) {
  const { summary } = current;
  const banner = $("banner");
  const wayIncomplete =
    ["missing", "unreadable", "rejected"].includes(current.key.state) ||
    ["missing", "failed"].includes(current.localModel?.state);
  $("banner-switch").hidden = !(summary.missing.length > 0 && wayIncomplete && current.switchable);
  if (summary.missing.length > 0) {
    banner.dataset.tone = "problem";
    $("banner-text").textContent = t("hub.missing", { items: t.list(summary.missing) });
  } else if (summary.degraded !== null) {
    banner.dataset.tone = "soft";
    $("banner-text").textContent = t.text(summary.degraded);
  } else {
    banner.hidden = true;
    return;
  }
  banner.hidden = false;
}

async function refreshSetup() {
  setup = await window.speakmore.getSetup();
  renderBanner(setup);
  settings.render(setup);
  streaming.render(setup);
  models.render(setup);
  contextOptions.render(setup);
  modePicker.render(setup);
  presetPicker.render(setup);
  return setup;
}

async function refreshData() {
  try {
    const [rows, usage, insights, app] = await Promise.all([
      window.speakmore.listHistory(),
      window.speakmore.usageReport(),
      window.speakmore.insights(),
      window.speakmore.appInfo(),
    ]);
    home.render({ insights, usage, app });
    history.render({ rows, app });
  } catch (error) {
    console.error("读历史失败", error);
    history.showError(error instanceof Error ? error.message : String(error));
  }
}

// ---------- 用户的操作 ----------

for (const item of document.querySelectorAll(".nav-item")) {
  item.addEventListener("click", () => navigate(item.dataset.route));
}
$("open-settings").addEventListener("click", () => settings.open("general"));
$("open-about").addEventListener("click", () => settings.open("about"));
/** 补上还差的东西：缺 key 去模型一页的密钥表，缺权限去设置的权限页 */
function openFix() {
  const target = setup ? fixTarget(setup) : { pane: "general" };
  if (target.route) {
    navigate(target.route);
    models.show({ tab: target.tab });
  } else settings.open(target.pane);
}
$("banner-action").addEventListener("click", openFix);
$("banner-switch").addEventListener("click", () => {
  navigate("home");
  $("mode-picker").showPopover();
});
// 往下滚了，最上面那条拖窗口的地方变成玻璃
const content = document.querySelector(".content");
content.addEventListener("scroll", () => content.toggleAttribute("data-scrolled", content.scrollTop > 4), {
  passive: true,
});

// ---------- 主进程来的 ----------

window.speakmore.onHistoryChanged(refreshData);
window.speakmore.onDictionaryChanged(() => dictionary.refresh());
window.speakmore.onSetupChanged(refreshSetup);
// 菜单栏、命令行要打开某一页（"显示历史记录"、"设置…"）
window.speakmore.onNavigate(({ route, pane }) => {
  if (route) navigate(route);
  if (pane === "auto") openFix();
  else if (pane) settings.open(pane);
});

// 第一次打开时要去哪一页，主进程写在地址里
const params = new URLSearchParams(location.search);
navigate(params.get("route") ?? "home");
await Promise.all([refreshSetup(), refreshData(), dictionary.refresh()]);
if (params.get("pane") === "auto") openFix();
else if (params.get("pane")) settings.open(params.get("pane"));
