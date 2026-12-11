import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { Worker } from "node:worker_threads";
import {
  app,
  BrowserWindow,
  clipboard,
  ipcMain,
  Menu,
  nativeImage,
  nativeTheme,
  safeStorage,
  screen,
  shell,
  systemPreferences,
  Tray,
} from "electron";
import { ALREADY_RUNNING_EXIT_CODE, startControlServer } from "../control.mjs";
import { createTranslator, LocalizedError, msg, problemOf, resolveLocale } from "../i18n/index.mjs";
import { alsoLogTo, log } from "../log.mjs";
import { chipOf, downloadSize, MODELS, makerOf, measuredOn, SOURCES, tagsOn } from "../models/catalog.mjs";
import { createLocalModels, freeBytesAt } from "../models/library.mjs";
import { presetsFor } from "../models/presets.mjs";
import { CHAT_VENDORS, formatChatChoice } from "../server/chat/vendors.mjs";
import { describeRoute, keyVendorOf, MODES } from "../server/modes.mjs";
import { formatModelChoice, PROVIDERS } from "../server/providers/index.mjs";
import { limitScreenText } from "../server/refine/context-prompt.mjs";
import { findVendor, VENDORS } from "../server/vendors.mjs";
import { adoptAppKeys } from "../storage/app-keys.mjs";
import { openDictionary } from "../storage/dictionary.mjs";
import { openHistory } from "../storage/history.mjs";
import { migrateLegacyData } from "../storage/legacy.mjs";
import { ensureHome, installedHomeOf, keyFile, oldAppKeyFile, resolvePaths } from "../storage/paths.mjs";
import { findSnapshots, newTerms } from "../storage/rime.mjs";
import { createStream3080Session, ping3080Health } from "../server/asr/stream-3080.mjs";
import {
  ACCELERATIONS,
  ANCHORS,
  DICTIONARY_HINTS,
  GEMINI_CLEANS,
  HOTKEY_IDS,
  hotkeyName,
  LIVE_S2WS,
  overridingEnv,
  patchSettings,
  RECENT_COUNTS,
  readVertexKeyFile,
  resolveSettings,
  routeOf,
  S2W_BACKENDS,
  SCREEN_TEXT_LIMITS,
  STREAM_MODES,
  saveSetting,
} from "../storage/settings.mjs";
import { toHex } from "../themes/color.mjs";
import { themeCss } from "../themes/contract.mjs";
import { findTheme, THEMES } from "../themes/index.mjs";
import { estimateTime } from "../usage/estimate.mjs";
import { insights } from "../usage/insights.mjs";
import { usageReport } from "../usage/report.mjs";
import { createDelivery } from "./delivery.mjs";
import { createEditTracker } from "./edit-tracker.mjs";
import { helperPaths, startHelper } from "./helper.mjs";
import { createKeyManager } from "./keys/key-manager.mjs";
import { createKeyStore } from "./keys/key-store.mjs";
import { describePlaza, loadPriceBook } from "./model-plaza.mjs";
import { createModeSwitch } from "./modes.mjs";
import { createRecentDictations } from "./recent-dictations.mjs";
import { startService } from "./service.mjs";
import { summarizeSetup, summaryAsText } from "./setup-state.mjs";
import { createSyncClient } from "./sync.mjs";

// 后台应用的主进程：两个窗口（悬浮条、主窗口）、菜单栏图标、原生小帮手、内置的听写服务，
// 以及页面和命令行要它代办的事。窗口用什么颜色由主题定（src/themes），这里负责把它交给每个窗口。
// 平时由 speakmore 命令启动（src/cli），也可以打成应用双击启动。
// 结构对应原版的"主进程 + 悬浮条 + 主窗口（hub）+ 键盘子进程"（targets/typeless/docs/03-process-architecture.md）。

/** 调试用：设了就连这个地址上单独启动的服务端，不启动内置的那个 */
const EXTERNAL_SERVER_URL = process.env.SPEAKMORE_SERVER_URL ?? null;
/** 是 speakmore 命令启动的：日志由它接到文件里，缺什么也由它在终端里说，这边不自己弹主窗口 */
const LAUNCHED_BY_CLI = process.env.SPEAKMORE_CLI === "1";

let PATHS;
let SETTINGS;
/** 启动时走哪条路线（server/modes.mjs）。之后切模式、换模型时当场换（keys.switchRoute），正在走的以 service.route 为准 */
let ROUTE;
/** 本机模型用不用显卡（设置里的 acceleration）。在设置里换了当场生效（service.setAcceleration） */
let acceleration;
// Windows 上从开始菜单、开机启动起的没有 SPEAKMORE_HOME：家目录照程序装在哪找回来（装在默认位置时两者一样）
if (process.platform === "win32" && !process.env.SPEAKMORE_HOME) {
  const home = installedHomeOf(process.execPath, existsSync);
  if (home) process.env.SPEAKMORE_HOME = home;
}

try {
  PATHS = resolvePaths(process.env);
  SETTINGS = resolveSettings({ file: PATHS.settingsFile, env: process.env });
  ROUTE = routeOf(SETTINGS);
  acceleration = SETTINGS.acceleration.value;
} catch (error) {
  // 路径或设置写错是使用上的问题，说一句人话就退出，不留一个按了热键没反应的进程
  console.error(error.message);
  process.exit(2);
}
/** 现在用哪个键。设置里可以当场换（setup:set-hotkey），换的时候重启小帮手 */
let hotkey = SETTINGS.hotkey.value;
/**
 * 启动时用谁家的 key：原生链路是收音频的那家，本地转写链路是润色的那家；数据隐私模式不用 key，是 null。
 * 正在用的以 keys.provider 为准
 */
const PROVIDER = keyVendorOf(ROUTE) ?? null;
/** 思考档位只有 Gemini 有；别家用不上时是 null，状态里也不报 */
const thinkingFor = (provider) => (provider?.thinkingLevels ? SETTINGS.thinking.value : null);
const WINDOWS = process.platform === "win32";
/** 模型页"上下文与流式引擎"能调的各项和各自选项 */
const CONTEXT_OPTIONS = {
  streamMode: STREAM_MODES,
  s2wBackend: S2W_BACKENDS,
  liveS2w: LIVE_S2WS,
  geminiClean: GEMINI_CLEANS,
  screenText: SCREEN_TEXT_LIMITS,
  recentCount: RECENT_COUNTS,
  dictionaryHint: DICTIONARY_HINTS,
  anchor: ANCHORS,
};
const STREAM_PRESETS = {
  "3080_gemini": {
    streamMode: "hybrid_2pass",
    s2wBackend: "gemini",
    liveS2w: "on",
    geminiClean: "off",
    anchor: "fix",
  },
  "3080_local": {
    streamMode: "hybrid_2pass",
    s2wBackend: "local_3080",
    liveS2w: "on",
    geminiClean: "off",
    anchor: "fix",
  },
  cloud_gemini: {
    streamMode: "gemini_direct",
    s2wBackend: "gemini",
    liveS2w: "off",
    geminiClean: "off",
    anchor: "off",
  },
};
const REALTIME_STREAM_MODES = new Set(["hybrid_2pass", "qwen3_bhpr", "chunked_vad", "paraformer"]);
/**
 * 菜单栏图标：印章上的五道声波。macOS 上文件名带 Template，系统按菜单栏的深浅反色，@2x 那张由系统自己挑；
 * Windows 的通知区域不会反色，用带颜色的应用图标，.ico 里各个尺寸都有（scripts/build/make-icon.sh）
 */
const TRAY_ICON = join(import.meta.dirname, "../../assets", WINDOWS ? "icon.ico" : "trayTemplate.png");
/** Windows 上窗口和任务栏的图标（macOS 上是应用包自己的图标） */
const WINDOW_ICON = join(import.meta.dirname, "../../assets/icon.ico");
/**
 * Windows 上标题栏藏起来以后，系统的最小化、最大化、关闭三个按钮叠在页面右上角这么高的一条里。
 * 和主窗口内容区最上面那条拖动区（hub.css 的 .content::before，2.75rem）一样高
 */
const CAPTION_HEIGHT = 44;
/** 关于里"在 GitHub 上看"打开的地方 */
const HOMEPAGE = "https://github.com/zephyr4123/speakmore";
/** 这台机器是哪类芯片：本地模型的实测按它挑（models/catalog.mjs 的 CHIPS） */
const CHIP = chipOf();
/** 主窗口的大小，照原版（targets/typeless 的 hub 窗口：1080×750，最小 988×685） */
const HUB_SIZE = { width: 1080, height: 750, minWidth: 988, minHeight: 685 };
/** 悬浮条的窗口。比条本身大一圈：上面要放一行提示，四周要留出阴影，报错时条会变宽变高 */
const BAR_SIZE = { width: 380, height: 124 };
/**
 * 系统设置里各项权限的页面。Windows 只有麦克风这一项：没有"输入监控""辅助功能"，
 * 小帮手装上钩子就能听键、能模拟按键（报上来的 listen、trusted 总是 true）
 */
const PRIVACY_PANES = WINDOWS
  ? { microphone: "ms-settings:privacy-microphone" }
  : {
      microphone: "x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone",
      listen: "x-apple.systempreferences:com.apple.preference.security?Privacy_ListenEvent",
      trusted: "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility",
    };

/**
 * 问一下麦克风权限。macOS 上没问过时会弹系统的授权框；Windows 没有这种框（在系统设置里统一开关），照实报现在的状态
 * @returns {Promise<boolean>} 能不能用
 */
async function askMicrophone() {
  if (WINDOWS) return systemPreferences.getMediaAccessStatus("microphone") === "granted";
  return systemPreferences.askForMediaAccess("microphone");
}

// Windows 认应用靠这个 id：任务栏把窗口归到一起、通知写谁发的。和 macOS 应用包的标识一样
if (WINDOWS) app.setAppUserModelId("com.zephyrxiang.speakmore");

// 所有东西都放在 paths.mjs 定的那一个目录里，命令行和这里用同一处。Electron 默认会按应用名在
// ~/Library/Application Support 下另开一个目录放 Chromium 的缓存和状态，把它也收进来，和我们的数据分开放
app.setPath("userData", PATHS.cacheDir);

/**
 * Windows 上装好的那一份：程序就在家目录的 runtime 里。没有单独的"应用"：命令行起的、开始菜单起的都是它，
 * 用的是同一套 key 和设置（不像 macOS 的 SpeakMore.app 有自己的一套权限）
 */
const INSTALLED_ON_WINDOWS =
  WINDOWS && process.execPath.toLowerCase().startsWith(`${PATHS.runtimeDir.toLowerCase()}\\`);
/** 开机启动登记的是这个可执行文件加上程序目录（Windows 上没有应用包，要把参数也记下来） */
const LOGIN_ITEM = WINDOWS ? { path: process.execPath, args: [app.getAppPath()], name: "SpeakMore" } : {};

/**
 * 开机启动开着没有。Windows 上 openAtLogin 只认以 AppUserModelId 为名的那一项，我们写的名字是 SpeakMore，
 * 读回来永远是 false（真机上试过）：看 executableWillLaunchAtLogin，Run 里有指向这个程序、这些参数的一项，
 * 并且没在任务管理器里被停用
 */
function loginItemEnabled() {
  const settings = app.getLoginItemSettings(LOGIN_ITEM);
  return WINDOWS ? settings.executableWillLaunchAtLogin : settings.openAtLogin;
}

// 打成应用后没有终端，日志自己写文件。由命令启动时标准输出已经被接到同一个文件里了。
// Windows 上从开始菜单起的（不是命令行起的）也没有终端
if (app.isPackaged || (INSTALLED_ON_WINDOWS && !LAUNCHED_BY_CLI)) alsoLogTo(PATHS.logFile);

// 同一个家目录只跑一个。这里给的数据会随 second-instance 事件送到已经在运行的那一个手里
const isOnlyInstance = app.requestSingleInstanceLock({ byCli: LAUNCHED_BY_CLI });
if (!isOnlyInstance) {
  console.error("已经有一个在运行了");
  // 约定的退出码：启动它的 speakmore 命令据此知道"不是没起来，是有别的先起来了"，接着等那一个
  app.exit(ALREADY_RUNNING_EXIT_CODE);
}

const sourceDir = join(app.getAppPath(), "src");
const webPreferences = { preload: join(sourceDir, "preload", "preload.cjs"), sandbox: true, contextIsolation: true };
// 窗口里只放我们自己的页面。几个窗口共用一份预加载脚本：拖进窗口的文件、页面里的链接要是把窗口带走了，
// 那个页面也能调到存 key、读历史、读剪贴板这些接口。开新窗口同理
app.on("web-contents-created", (_event, contents) => {
  contents.on("will-navigate", (event, url) => {
    event.preventDefault();
    log.warn("navigation_blocked", { url: url.slice(0, 200) });
  });
  contents.setWindowOpenHandler(({ url }) => {
    log.warn("window_open_blocked", { url: url.slice(0, 200) });
    return { action: "deny" };
  });
});

// 不能写成顶层的 await app.whenReady()：Electron 要等主模块加载完才会就绪，
// 而顶层 await 让模块一直加载不完，两边互相等（Electron 44.7 实测如此）。
// 没抢到锁的那个正在退出，不往下走：家目录里的东西（进程号、控制通道）都是先到的那个的
if (isOnlyInstance) {
  app
    .whenReady()
    .then(main)
    .catch((error) => {
      // 启动失败时没有窗口可以报错，记下来并以非零码退出，不留一个什么都不干的进程
      log.error("startup_failed", { error: String(error?.stack ?? error) });
      app.exit(1);
    });
}

async function main() {
  app.dock?.hide();

  ensureHome(PATHS);
  // 记下进程号：万一卡住了不答话，speakmore stop 靠它找到这个进程。要赶在控制通道开始听之前写好，
  // 这样只要通道连得上，文件里记的就一定是通道那头的进程
  writeFileSync(PATHS.pidFile, `${process.pid}\n`);
  // 0.1 版的数据在别处。平时是 speakmore 命令在启动之前搬好的；直接双击应用启动时由这里搬
  await migrateLegacyData({ paths: PATHS, log });
  // 0.7.0 及以前 App 另存的那份 key 搬进 App 和命令行共用的文件
  adoptAppKeys({ paths: PATHS, log });

  const startedAt = new Date().toISOString();
  const history = openHistory(PATHS.historyDb);
  const dictionary = openDictionary(PATHS.dictionaryFile);
  const syncClient = createSyncClient({
    device: process.platform === "darwin" ? "mac" : "windows",
    history,
    dictionary,
    recordingsDir: PATHS.recordingsDir,
    stateFile: join(dirname(PATHS.historyDb), "sync-state.json"),
    getConfig: () => {
      const s = resolveSettings({ file: PATHS.settingsFile, env: process.env });
      return { url: s.syncUrl.value, token: s.syncToken.value };
    },
    log,
    onDictionaryMerged: () => hubWindow?.webContents.send("dictionary:changed"),
  });
  // 前几次听写的成品，下一次听写时一起交给模型（改过的记成改后的）
  const recentDictations = createRecentDictations();
  // 模型广场上的标价、推荐组合的月成本：各家的价目模块启动时加载一次
  const prices = await loadPriceBook();
  // 每家一把 key，各存一个文件。正在用的那家之外的也要在：speakmore key openai、model check 要用
  const keyStores = Object.fromEntries(
    VENDORS.map(({ id }) => [
      id,
      createKeyStore({ file: keyFile(PATHS, id), oldFile: oldAppKeyFile(PATHS, id), safeStorage }),
    ]),
  );
  /** 本地模型的状态一变，菜单栏和主窗口跟着更新。菜单栏建好之前变的不用管：建的时候读的就是最新的 */
  let localModelChanged = () => {};
  // 本机的模型库：下载、取消、删除都由用户点。下好了、删了，服务按路线装上或卸掉
  const localModels = createLocalModels({
    dir: PATHS.modelsDir,
    source: SETTINGS.modelSource.value,
    log,
    // 只在用户点了下载、取消、删除之后才会来，那时服务早就建好了
    onChange: () => {
      service?.modelsChanged();
      localModelChanged();
    },
  });
  // 每次调模型记一笔账，开着的历史窗口跟着更新花费（记账出错由整理流程写日志，不连累听写）
  const service = EXTERNAL_SERVER_URL
    ? null
    : await startService({
        log,
        route: ROUTE,
        modelsDir: PATHS.modelsDir,
        models: localModels,
        onModelCall: (call) => {
          history.addCall(call);
          historyChanged();
        },
        onLocalModel: () => localModelChanged(),
        captureContext: (audioId) => captureContext(audioId),
        // 影子转写：设置里填了转写服务的地址就交给它，结果存在录音旁边（Recordings/<audio_id>.shadow.json）。
        // 每次现读，改了马上生效；服务比 currentSettings 先建起来，所以这里直接读设置
        shadow: () => {
          const value = resolveSettings({ file: PATHS.settingsFile, env: process.env }).shadowAsr.value;
          return value === "off" ? null : value;
        },
        anchor: () => {
          const s = resolveSettings({ file: PATHS.settingsFile, env: process.env });
          return s.streamMode.value === "gemini_direct" ? "off" : s.anchor.value;
        },
        anchorUrl: () => {
          const value = resolveSettings({ file: PATHS.settingsFile, env: process.env }).anchorUrl.value;
          return value === "off" ? null : value;
        },
        fallbackModel: () => resolveSettings({ file: PATHS.settingsFile, env: process.env }).fallbackModel.value,
        vertexLocation: () => resolveSettings({ file: PATHS.settingsFile, env: process.env }).vertexLocation.value,
        onAnchor: ({ applied }) => {
          if (applied.length === 0) return;
          const changes = applied
            .map(({ from, to }) => `${from} → ${to === "" ? msg("anchorNotice.removed") : to}`)
            .join("；");
          // 等成品先贴进去，提示再出来，免得被"完成"那一下盖掉
          setTimeout(() => notify(msg("anchorNotice.applied", { count: applied.length, changes })), 600);
        },
        onShadow: ({ audioId, ...record }) => {
          try {
            mkdirSync(PATHS.recordingsDir, { recursive: true });
            writeFileSync(join(PATHS.recordingsDir, `${audioId}.shadow.json`), JSON.stringify(record));
          } catch (error) {
            log.warn("shadow_save_failed", { audio_id: audioId, error: String(error) });
          }
        },
        // 交不交、交几条都看设置（模型页的"上下文"），每次整理时现读
        dictionary: () => (currentSettings().dictionaryHint.value === "on" ? dictionary.forPrompt() : null),
        recent: () => {
          const count = Number(currentSettings().recentCount.value);
          return count > 0 ? recentDictations.list().slice(-count) : null;
        },
        acceleration,
      });
  const serverUrl = EXTERNAL_SERVER_URL ?? service.url;
  const e2e = process.env.SPEAKMORE_E2E_OUT ? await import("./e2e.mjs") : null;
  if (!e2e) syncClient.start();

  const keys = createKeyManager({
    service,
    provider: PROVIDER,
    keyStores,
    env: process.env,
    fileKeyFor: (id) =>
      id === "gemini"
        ? readVertexKeyFile(resolveSettings({ file: PATHS.settingsFile, env: process.env }).vertexKeyFile.value)
        : null,
    hasFileKey: (id) =>
      id === "gemini" && resolveSettings({ file: PATHS.settingsFile, env: process.env }).vertexKeyFile.value !== "off",
    log,
    onChange: () => setupChanged(),
    // 给不是正在用的那一家存 key 时拿哪条路线验证，由模式那一层说
    routeFor: (id) => modes.routeForVendor(id),
  });
  /** 切模式、换各模式里的模型（app/modes.mjs）。连着单独启动的服务端时这些都归那边，是 null */
  const modes = service
    ? createModeSwitch({ service, keys, models: localModels, settingsFile: PATHS.settingsFile, env: process.env, log })
    : null;
  /** 按键监听的小帮手：starting（还没报上来）/ running / stopped（退出了，或者根本没起来） */
  let helperState = "starting";
  /** 小帮手报上来的两项权限；它没在 running 时是 null */
  let helperPermissions = null;
  /** 控制通道，启动到后面才开；端到端测试时一直是 null */
  let control = null;
  /** 启动时对麦克风和 key 的检查做完了没有 */
  let startupChecked = false;
  let hubWindow = null;
  let onboardingWindow = null;
  /** 首次引导正在测快捷键：热键送到引导窗口，不去开悬浮条 */
  let hotkeyToOnboarding = false;

  // ---------- 界面语言 ----------

  /** 设置里的语言（system 是跟随系统）和这次实际用的那种。设置里改了当场换，不用重启 */
  let languageSetting = SETTINGS.language.value;
  let locale = resolveLocale(languageSetting, app.getPreferredSystemLanguages());
  /** 菜单栏用它；窗口里的页面各自按 locale 翻（预加载脚本一上来就同步来取） */
  let t = createTranslator(locale);
  ipcMain.on("locale:get", (event) => {
    event.returnValue = locale;
  });

  log.info("started", {
    version: app.getVersion(),
    hotkey,
    route: describeRoute(ROUTE),
    thinking: ROUTE.mode === "native" ? thinkingFor(PROVIDER) : null,
    theme: SETTINGS.theme.value,
    acceleration,
    language: languageSetting,
    locale,
    system_languages: app.getPreferredSystemLanguages(),
    home: PATHS.home,
    server_url: serverUrl,
    packaged: app.isPackaged,
    by_cli: LAUNCHED_BY_CLI,
    e2e: Boolean(e2e),
  });

  // ---------- 能不能用、还差什么 ----------

  /** 一家的名字，按界面语言写（文案 providers.<id>.name）；没有那一家（数据隐私模式）是 null */
  const vendorTitle = (vendor) => (vendor ? msg(`providers.${vendor.id}.name`) : null);

  /** 正在用的那一家：连着单独启动的服务端时是设置里那家（用哪个由那边定，这里只是个名字） */
  const provider = () => (service ? keys.provider : PROVIDER);

  const currentSetup = () => ({
    // 缺的是路线里另一家的 key（第一跳交给云端）时点名那一家。按界面语言写它的名字（阿里云百炼，不是日志里的 Bailian）
    providerName: vendorTitle(keys.current.vendor ?? provider()),
    key: keys.current,
    localModel: service?.localModel ?? null,
    helper: helperState,
    permissions: {
      microphone: systemPreferences.getMediaAccessStatus("microphone"),
      listen: helperPermissions?.listen ?? null,
      trusted: helperPermissions?.trusted ?? null,
    },
  });

  let offeredSettings = LAUNCHED_BY_CLI;
  /**
   * 还缺东西就打开首次引导，第一次启动的人不用猜下一步该干什么。只主动弹一次。
   * 由命令启动时不弹：那个人正看着终端，突然冒出一个窗口还会把他正要粘贴 key 的焦点抢走。
   * 几样检查是先后到的（key 要验证、小帮手要启动），都有了结论才判断，免得刚启动就误报。
   */
  function offerSettingsIfIncomplete() {
    const setup = currentSetup();
    if (offeredSettings || !startupChecked || setup.key.state === "checking" || setup.permissions.listen === null)
      return;
    const summary = summarizeSetup(setup);
    if (summary.missing.length === 0 && summary.degraded === null) return;
    offeredSettings = true;
    log.info("settings_offered", { missing: summary.missing, degraded: summary.degraded !== null });
    // 缺的是路线里另一家（第一跳交给的云端）的 key：首次引导只认正在用的那一家，在那里填会填错。去模型页的密钥表
    if (setup.key.vendor) showHub({ pane: "auto" });
    else showOnboarding();
  }

  /** 上面任何一样变了都调一次：菜单栏和主窗口跟着更新 */
  function setupChanged() {
    refreshTrayMenu();
    hubWindow?.webContents.send("setup:changed");
    onboardingWindow?.webContents.send("setup:changed");
  }

  // ---------- 主题 ----------

  let theme = findTheme(SETTINGS.theme.value);
  // 每个窗口的预加载脚本一上来就同步来取，赶在页面画出第一帧之前
  ipcMain.on("theme:get", (event) => {
    event.returnValue = themeCss(theme);
  });
  /** 重新读一遍设置里的主题，开着的窗口当场换。别的设置要重启才生效，主题不用 */
  function reloadTheme() {
    theme = findTheme(resolveSettings({ file: PATHS.settingsFile, env: process.env }).theme.value);
    const css = themeCss(theme);
    if (helperDrawsBar) helper.barColors(barColors());
    for (const window of BrowserWindow.getAllWindows()) window.webContents.send("theme:changed", css);
    recolorCaptionButtons();
    log.info("theme_changed", { theme: theme.id });
    return { theme: theme.id };
  }
  const windowColors = () => theme.window[nativeTheme.shouldUseDarkColors ? "dark" : "light"];
  /** 窗口还没画出页面时的底色：和页面的底一样，免得深色模式下先闪一下白 */
  const windowBackground = () => toHex(windowColors().bg);
  /** Windows 右上角那三个系统按钮：底透明（透出页面），符号用正文的颜色，跟着主题和深浅色换 */
  const captionButtons = () => ({ color: "#00000000", symbolColor: toHex(windowColors().ink), height: CAPTION_HEIGHT });
  /**
   * 主窗口和首次引导的标题栏：都藏起来，页面画到最顶上。macOS 的红绿灯放到 trafficLight 那里；
   * Windows 留下系统的三个按钮叠在右上角，再给窗口挂上图标（不然任务栏上是 Electron 的）
   */
  const frame = (trafficLight) =>
    WINDOWS
      ? { titleBarStyle: "hidden", titleBarOverlay: captionButtons(), icon: WINDOW_ICON }
      : { titleBarStyle: "hidden", trafficLightPosition: trafficLight };
  /** 换了主题、系统换了深浅色：Windows 上那三个按钮的颜色跟着换 */
  function recolorCaptionButtons() {
    if (!WINDOWS) return;
    for (const window of [hubWindow, onboardingWindow]) {
      if (window && !window.isDestroyed()) window.setTitleBarOverlay(captionButtons());
    }
  }
  nativeTheme.on("updated", recolorCaptionButtons);

  // ---------- 悬浮条 ----------
  // 状态机和录音在这个窗口的页面里（src/renderer/bar）。画在哪分两种：
  //   macOS：小帮手用 AppKit 原生画（native/main.swift 的"悬浮条"），像输入法的候选框那样压得住全屏应用。
  //          Electron 的窗口压不住（Discord 全屏时被盖住过，换面板类型、定时重钉都不稳），这时它一直藏着，
  //          页面把要画的样子和声波通过 bar:look / bar:wave 交过来，这里转给小帮手。
  //   Windows，或者小帮手不会画（老版本、没起来）：照旧显示这个窗口自己。

  function createBar() {
    const { workArea } = screen.getPrimaryDisplay();
    const bar = new BrowserWindow({
      ...BAR_SIZE,
      x: Math.round(workArea.x + (workArea.width - BAR_SIZE.width) / 2),
      // 贴着屏幕可用区域的底边。条离底边多远由 bar.css 定
      y: workArea.y + workArea.height - BAR_SIZE.height,
      show: false,
      frame: false,
      transparent: true,
      hasShadow: false,
      resizable: false,
      skipTaskbar: true,
      alwaysOnTop: true,
      // 不能抢焦点：焦点一旦离开用户正在用的输入框，文字就贴不进去了
      focusable: false,
      // 小帮手画条时这个窗口一直藏着：藏着的页面计时器会被放慢到一秒一次，声波就送不出去了
      webPreferences: { ...webPreferences, backgroundThrottling: false },
    });
    // 整个窗口都点不到，鼠标事件原样落到它下面的应用上。条上的两个按钮不靠这个窗口收点击：
    // 点击一旦落在我们的窗口上，系统就会把我们切到最前面（面板类型的窗口也一样，实测过），输入框照样丢焦点。
    // 所以点击是原生小帮手在事件到达任何窗口之前截下来的，见下面的 bar:capture
    bar.setIgnoreMouseEvents(true);
    bar.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    bar.setAlwaysOnTop(true, "screen-saver");
    bar.loadFile(join(sourceDir, "renderer", "bar", "bar.html"));
    return bar;
  }

  const bar = createBar();
  /** 给悬浮条的页面发消息。退出途中窗口已经销毁，这时再发会抛错 */
  const tellBar = (channel, payload) => {
    if (!bar.isDestroyed()) bar.webContents.send(channel, payload);
  };
  const notify = (message) => tellBar("notice", message);
  /** 悬浮条上方的操作提示开不开（设置里的 barHint，on / off）。每次现读：被环境变量盖着时是环境变量里的 */
  /** 现在的设置，每次现读：模型页、命令行改了马上生效 */
  const currentSettings = () => resolveSettings({ file: PATHS.settingsFile, env: process.env });
  const currentBarHint = () => resolveSettings({ file: PATHS.settingsFile, env: process.env }).barHint.value;
  /** 条现在在不在屏幕上（不管是谁画的） */
  let barShown = false;
  /** 条由小帮手原生画（它的 ready 里 bar 为 true） */
  let helperDrawsBar = false;
  /** 主题里悬浮条那一组颜色，交给小帮手画 */
  const barColors = () => Object.fromEntries(Object.entries(theme.bar).map(([name, value]) => [name, toHex(value)]));
  /** 告诉页面条由谁画：小帮手画时页面不用自己的窗口，改成把样子和声波交过来 */
  function setBarDrawer(native) {
    helperDrawsBar = native;
    if (native) {
      bar.hide();
      helper.barColors(barColors());
    }
    tellBar("bar:native", native);
  }
  ipcMain.on("bar:set-visible", (_event, visible) => {
    barShown = visible;
    if (visible) {
      if (!helperDrawsBar) bar.showInactive();
      return;
    }
    bar.hide();
    // 条不在屏幕上时什么都不该截着。页面自己会说"不截了"，这里再说一遍是保险：
    // 万一它漏说了，esc 会一直被吞掉，在哪个应用里都按不出来
    helper.release();
  });
  ipcMain.on("bar:look", (_event, look) => {
    if (helperDrawsBar) helper.bar(look);
  });
  ipcMain.on("bar:wave", (_event, heights) => {
    if (helperDrawsBar) helper.wave(heights);
  });
  // 页面崩了就更没人说"不截了"，条也没人收了
  bar.webContents.on("render-process-gone", (_event, details) => {
    log.error("bar_gone", { reason: details.reason });
    helper.release();
    if (helperDrawsBar) helper.bar({ view: "hidden", text: "", hint: [], controls: false });
  });
  // 听写进行中，页面让小帮手把 esc 和条上两个按钮的点击截下来（null 是不截了）。
  // 页面给的是按钮在窗口里的位置，小帮手要的是在屏幕上的位置；条是小帮手画的就只说是哪几个按钮
  ipcMain.on("bar:capture", (_event, regions) => {
    if (regions === null) {
      helper.release();
      return;
    }
    if (!Array.isArray(regions)) {
      log.error("bar_capture_invalid", { type: typeof regions });
      return;
    }
    if (helperDrawsBar) {
      helper.captureButtons(regions.map(({ id }) => id));
      return;
    }
    const origin = bar.getBounds();
    const onScreen = regions.map(({ id, x, y, width, height }) => {
      const rect = { x: origin.x + x, y: origin.y + y, width, height };
      // Windows 的鼠标钩子报的是物理像素，窗口的位置是按缩放换算过的：换成那块屏上的物理像素再交过去
      return { id, ...(WINDOWS ? screen.dipToScreenRect(bar, rect) : rect) };
    });
    // "点了按钮没反应"时先看这条：位置对不对得上屏幕上画的那两个圆
    log.info("bar_capture", { regions: onScreen });
    helper.capture(onScreen);
  });

  // ---------- 按键和贴字 ----------

  let helper = null;
  /** 小帮手会不会读上下文（ready 里的 context）：macOS 读辅助功能接口，Windows 读 UI 自动化；起不来时没有 */
  let helperReadsContext = false;
  /** 小帮手能不能每秒读输入框（修改跟踪要的 field 命令）：同上 */
  let helperReadsField = false;

  // 贴字后看用户有没有改（edit-tracker.mjs），改正了的专有名词交给模型认出来、记进词典
  const editTracker = createEditTracker({
    readField: (options) => helper.field(options),
    onEdited: (edit) => {
      recentDictations.edited(edit);
      saveEdited(edit);
      learnFromEdit(edit);
    },
    log,
  });

  // 改后的文字存进历史，方便事后对照"贴的"和"改成的"；存不进去不影响学词
  function saveEdited({ audioId, edited }) {
    try {
      if (!history.setEdited(audioId, edited)) log.info("edited_not_saved", { audio_id: audioId, why: "no_record" });
      else syncClient.trigger();
    } catch (error) {
      log.warn("edited_save_failed", { audio_id: audioId, error: String(error?.message ?? error) });
    }
  }

  async function learnFromEdit({ audioId, inserted, edited, reason }) {
    let words;
    try {
      words = await service?.learn({ inserted, edited }, { audioId });
    } catch (error) {
      log.warn("learn_failed", {
        audio_id: audioId,
        error: String(error?.detail ?? error?.message ?? error).slice(0, 300),
      });
      return;
    }
    if (!words) {
      log.info("learn_unavailable", { audio_id: audioId });
      return;
    }
    const added = [];
    for (const word of words) {
      try {
        if (dictionary.add(word.term, { heard: word.heard ? [word.heard] : [], source: "auto" }).added) {
          added.push(word.term);
        }
      } catch (error) {
        log.warn("dictionary_add_failed", { audio_id: audioId, error: String(error?.message ?? error) });
      }
    }
    // 只记个数：词是用户写的东西
    log.info("learned", { audio_id: audioId, reason, found: words.length, added: added.length });
    if (added.length === 0) return;
    notify(msg("dictionary.learned", { words: added.join("、") }));
    hubWindow?.webContents.send("dictionary:changed");
    syncClient.trigger();
  }

  /**
   * 开口时读一次屏幕上下文，交给整理用；读到的也存一份在录音旁边（Recordings/<audio_id>.context.json），
   * 以后拿同一段录音比"带不带上下文"时要用。设置里关了、小帮手不会读，都是 null
   */
  async function captureContext(audioId) {
    // 又开口了：上一次贴的字不再跟（原版换输入框、开始新听写都会收掉）
    editTracker.stop();
    const settings = currentSettings();
    if (settings.context.value !== "on" || !helperReadsContext || !helper) return null;
    const read = await helper.context();
    if (read === null) return null;
    // 屏幕上的字按设置的上限截（模型页的"上下文"）；存下来的、交给模型的都是截过的
    const context = limitScreenText(read, Number(settings.screenText.value));
    // 日志只记读到了哪些、花了多久，不记内容：屏幕上的字是用户的隐私
    log.info("context_captured", {
      audio_id: audioId,
      app: context.bundle_id ?? null,
      blocked: context.blocked ?? null,
      error: context.error ?? null,
      field: Boolean(context.field?.before || context.field?.after),
      screen_chars: context.screen_text?.length ?? 0,
      screen_chars_read: read.screen_text?.length ?? 0,
      ms: context.ms ?? null,
    });
    try {
      mkdirSync(PATHS.recordingsDir, { recursive: true });
      writeFileSync(join(PATHS.recordingsDir, `${audioId}.context.json`), JSON.stringify(context));
    } catch (error) {
      log.warn("context_save_failed", { audio_id: audioId, error: String(error) });
    }
    return context;
  }

  /** 每启动一个小帮手加一；旧的那个退出时发来的事件靠它认出来并丢掉 */
  let helperGeneration = 0;
  /** 小帮手截不截得住 esc 和点击（要辅助功能权限）。截不住时悬浮条不画那两个按钮 */
  let barControls = false;
  function setBarControls(enabled) {
    barControls = enabled;
    tellBar("bar:controls", enabled);
  }

  /**
   * @param {{ prompt: boolean }} options prompt：两项权限没给时让不让系统弹授权框。只在应用启动时弹一次；
   *   之后重新检查权限靠的是重启小帮手，那时再弹的话每查一次弹一次
   */
  function launchHelper({ prompt }) {
    const generation = ++helperGeneration;
    helperPermissions = null;
    helperReadsContext = false;
    helperReadsField = false;
    setBarDrawer(false);
    helperState = "starting";
    setBarControls(false);
    helper = startHelper(helperPaths(app.getAppPath()).binary, {
      args: ["--key", hotkey, ...(prompt ? [] : ["--no-prompt"])],
      onEvent: (event) => {
        if (generation === helperGeneration) onHelperEvent(event);
      },
      log,
    });
  }

  function onHelperEvent(event) {
    switch (event.event) {
      case "ready":
        helperState = "running";
        helperPermissions = { listen: event.listen, trusted: event.trusted };
        helperReadsContext = event.context === true;
        helperReadsField = event.field === true;
        setBarDrawer(event.bar === true);
        log.info("helper_ready", { ...helperPermissions, capture: event.capture });
        setBarControls(event.capture === true);
        setupChanged();
        offerSettingsIfIncomplete();
        break;
      case "hotkey":
      case "other_key": {
        // 首次引导正在测快捷键、人也正看着它：热键只送到引导窗口。
        // 切到别的应用了就照常听写，不然热键在哪都按不出来，还没有任何提示；
        // 悬浮条在屏幕上（切出去开了一段听写又切回来）时也给条，不然这一段停不下来
        if (event.event === "hotkey" && hotkeyToOnboarding && onboardingWindow?.isFocused() && !barShown) {
          log.info("key_event", { event: event.event, down: event.down, to: "onboarding" });
          onboardingWindow.webContents.send("onboarding:hotkey", { down: event.down });
          break;
        }
        // 热键不灵时先看这条日志有没有：没有就是小帮手没收到按键（权限或键选错了）
        log.info("key_event", { event: event.event, down: event.down });
        const { blocker } = summarizeSetup(currentSetup());
        if (blocker === null) tellBar("input", event);
        else if (event.event === "hotkey" && event.down) notify(blocker);
        break;
      }
      case "escape":
      case "click":
        // 只在听写进行中才会有：那时页面让小帮手把它们截下来了
        // 字段不能叫 event：日志这一条的名字就记在 event 里，会被盖掉
        log.info("bar_input", { input: event.event, id: event.id });
        tellBar("input", event);
        break;
      case "exit":
        helperState = "stopped";
        // 原生的条跟着小帮手没了：之后的提示（下面这句）由页面自己的窗口显示
        setBarDrawer(false);
        helperPermissions = null;
        setBarControls(false);
        log.error("helper_exited", { code: event.code, signal: event.signal });
        setupChanged();
        notify(msg("bar.helperStopped", { hotkey: hotkeyName(hotkey) }));
        break;
      case "bar_state": {
        // 小帮手的字段 level 是窗口层级，不能盖掉日志自己的 level
        const { event: name, level, ...rest } = event;
        log.info(name, { ...rest, ...(level === undefined ? {} : { window_level: level }) });
        break;
      }
      case "captured":
        // 原生画的条：小帮手按自己画的位置截了这几块。"点了按钮没反应"时先看这条
        log.info("bar_capture", { regions: event.regions });
        break;
      default:
        log.warn("helper_unknown_event", { event: event.event });
    }
  }

  // 端到端测试时不启动小帮手：不听真键盘，也绝不往用户当前的窗口里贴字
  if (e2e) helper = e2e.fakeHelper;
  else launchHelper({ prompt: true });

  // ---------- 鼠须管的用户词库 → 个人词典 ----------
  // 打字时自己组出来的词，挑出输入法原本词库里没有的，加进个人词典（storage/rime.mjs）。每次启动看一遍，
  // 快照没变就不扫。以前加过的不再加：用户在词典页删掉的不会回来

  const RIME_DIR = join(homedir(), "Library", "Rime");
  const SQUIRREL = "/Library/Input Methods/Squirrel.app/Contents/MacOS/Squirrel";
  /** 等鼠须管把快照写完。--sync 只是通知正在运行的鼠须管去同步，写文件是它那边异步做的 */
  const RIME_SYNC_WAIT_MS = 5_000;

  /** 上次看的是哪份快照、加过哪些词。文件坏了抛错：当成空的会把删掉的词又加回来 */
  function readRimeState() {
    if (!existsSync(PATHS.rimeStateFile)) return { mtimeMs: 0, imported: [] };
    const state = JSON.parse(readFileSync(PATHS.rimeStateFile, "utf8"));
    if (typeof state?.mtimeMs !== "number" || !Array.isArray(state.imported)) {
      throw new Error(`鼠须管导入记录格式不对：${PATHS.rimeStateFile}`);
    }
    return state;
  }
  function writeRimeState(state) {
    const temp = `${PATHS.rimeStateFile}.tmp`;
    writeFileSync(temp, `${JSON.stringify(state, null, 2)}\n`);
    renameSync(temp, PATHS.rimeStateFile);
  }
  /** 原本的词库有几百万词，扫一遍要几秒：放到 worker 里，不卡主进程 */
  function scanRimeInWorker() {
    return new Promise((resolve, reject) => {
      const worker = new Worker(new URL("../storage/rime-worker.mjs", import.meta.url), {
        workerData: { rimeDir: RIME_DIR },
      });
      worker.once("message", (reply) => (reply.ok ? resolve(reply.result) : reject(new Error(reply.error))));
      worker.once("error", reject);
      worker.once("exit", (code) => {
        if (code !== 0) reject(new Error(`扫鼠须管词库的 worker 退出了，退出码 ${code}`));
      });
    });
  }
  /** 让鼠须管写一份最新的快照，和它菜单里的"同步用户数据"一样。平时快照只在用户点同步时才更新 */
  async function syncSquirrel() {
    if (!existsSync(SQUIRREL)) return;
    await new Promise((resolve) => {
      execFile(SQUIRREL, ["--sync"], { timeout: 10_000 }, (error) => {
        // 同步不了就用已有的快照，照样导
        if (error) log.warn("rime_sync_failed", { error: String(error.message) });
        resolve();
      });
    });
    await new Promise((resolve) => setTimeout(resolve, RIME_SYNC_WAIT_MS));
  }
  async function importFromRime() {
    if (!existsSync(RIME_DIR)) {
      log.info("rime_import_skipped", { why: "no_rime_dir" });
      return;
    }
    await syncSquirrel();
    const state = readRimeState();
    const { files, mtimeMs } = findSnapshots(RIME_DIR);
    if (files.length === 0) {
      log.info("rime_import_skipped", { why: "no_snapshot" });
      return;
    }
    if (mtimeMs <= state.mtimeMs) {
      log.info("rime_import_skipped", { why: "unchanged" });
      return;
    }
    const scanned = await scanRimeInWorker();
    const fresh = newTerms(scanned.terms, state.imported);
    const { added, skipped } = dictionary.addMany(fresh, { source: "rime" });
    writeRimeState({ mtimeMs: scanned.mtimeMs, imported: [...state.imported, ...fresh] });
    // 只记个数：词是用户打的东西
    log.info("rime_imported", {
      snapshots: scanned.snapshots,
      user_words: scanned.userWords,
      picked: scanned.terms.length,
      added,
      skipped,
    });
    if (added > 0) hubWindow?.webContents.send("dictionary:changed");
  }
  if (process.platform === "darwin" && !e2e) {
    importFromRime().catch((error) => log.warn("rime_import_failed", { error: String(error?.stack ?? error) }));
  }

  // ---------- 页面要主进程代办的事 ----------

  const delivery = createDelivery({
    recordingsDir: PATHS.recordingsDir,
    history,
    paste: (text) => helper.paste(text),
    writeClipboard: (text) => clipboard.writeText(text),
    log,
  });
  function historyChanged() {
    hubWindow?.webContents.send("history:changed");
  }

  /**
   * 页面调用主进程。出错时 Electron 只把 message 带给页面，problem 丢了，而 LocalizedError 的 message 是英文：
   * 这种错在这边按界面语言翻好再抛（比如设置文件坏了时改热键，中文界面要说中文）
   */
  function handle(channel, listener) {
    ipcMain.handle(channel, async (...args) => {
      try {
        return await listener(...args);
      } catch (error) {
        if (error instanceof LocalizedError) throw new Error(t.text(error.problem), { cause: error });
        throw error;
      }
    });
  }

  handle("config:get", () => ({
    serverUrl,
    hotkey,
    barControls,
    barHint: currentBarHint(),
    micDevice: currentSettings().micDevice.value,
  }));
  // 设置页选麦克风：存下来，下一次开口时悬浮条现读
  handle("setup:set-mic-device", (_event, deviceId) => {
    saveSetting(PATHS.settingsFile, "micDevice", String(deviceId ?? ""));
    log.info("mic_device_changed", { system_default: !deviceId });
    const variable = overridingEnv("micDevice", process.env);
    return variable === null ? {} : { note: msg("notes.envRemove", { variable }) };
  });
  // 条由谁画：页面加载完自己来问一次。小帮手常常比页面先起来，那时发的 bar:native 页面还没在听，会丢
  handle("bar:native-get", () => helperDrawsBar);
  handle("dictation:deliver", async (_event, payload) => {
    const startedPaste = performance.now();
    const result = await delivery.completed(payload);
    const pasteMs = Math.round(performance.now() - startedPaste);
    try {
      const preStages = service?.takeStages?.(payload.audioId) ?? [];
      history.setStages(payload.audioId, [...preStages, { kind: "paste", ms: pasteMs }]);
    } catch (error) {
      log.warn("stage_timings_save_failed", { audio_id: payload.audioId, error: String(error) });
    }
    // 只记长度：成品是用户说的话，不进日志
    log.info("delivered", { audio_id: payload.audioId, text_length: payload.text.length, notice: result.notice });
    // 贴成了才跟：贴不进去时文字在剪贴板里，框里没有可比的
    const learn = resolveSettings({ file: PATHS.settingsFile, env: process.env }).learn.value === "on";
    if (result.notice === null && payload.text) recentDictations.add({ audioId: payload.audioId, text: payload.text });
    if (result.notice === null && payload.text && learn && helperReadsField && !e2e) {
      editTracker.track({ audioId: payload.audioId, inserted: payload.text });
    }
    historyChanged();
    syncClient.trigger();
    e2e?.onFinished({ delivered: payload.text, notice: result.notice });
    return result;
  });
  const activeStreams = new Map();
  handle("stream:start", async (_event, audioId) => {
    const settings = currentSettings();
    const mode = settings.streamMode.value;
    const anchorUrl = settings.anchorUrl.value;
    if (!REALTIME_STREAM_MODES.has(mode) || !anchorUrl || anchorUrl === "off") {
      return { active: false };
    }
    const dict = settings.dictionaryHint.value === "on" ? dictionary.forPrompt() : null;
    const recentCount = Number(settings.recentCount.value);
    const recent = recentCount > 0 ? recentDictations.list().slice(-recentCount) : null;
    const contextPromise = captureContext(audioId).catch(() => null);
    const earlyContext = await Promise.race([
      contextPromise,
      new Promise((resolve) => setTimeout(() => resolve(null), 350)),
    ]);
    const anchorCtx = service?.buildAnchorContext?.(earlyContext, dict) ?? "";
    const session = createStream3080Session({
      baseUrl: anchorUrl,
      engine: mode,
      context: anchorCtx,
      app: earlyContext?.app ?? "",
      title: earlyContext?.window ?? "",
      liveS2w: settings.liveS2w.value === "on",
    });
    const ok = await session.start();
    if (!ok) {
      log.warn("stream_3080_start_failed", { audio_id: audioId, mode, url: anchorUrl });
      return { active: false };
    }
    activeStreams.set(audioId, {
      session,
      mode,
      contextPromise,
      dict,
      recent,
      s2wBackend: settings.s2wBackend.value,
      geminiClean: settings.geminiClean.value === "on",
      startedAt: performance.now(),
    });
    log.info("stream_3080_started", { audio_id: audioId, mode, s2w_backend: settings.s2wBackend.value });
    return { active: true, mode };
  });
  handle("stream:pcm", async (_event, audioId, pcmBuffer) => {
    const entry = activeStreams.get(audioId);
    if (!entry) return { liveText: "", revisionsCount: 0, failed: true };
    const buf = Buffer.isBuffer(pcmBuffer) ? pcmBuffer : Buffer.from(pcmBuffer);
    return entry.session.pushPcm(buf);
  });
  handle("stream:cancel", (_event, audioId) => {
    const entry = activeStreams.get(audioId);
    if (entry) {
      entry.session.cancel();
      activeStreams.delete(audioId);
    }
  });
  handle("stream:finish", async (_event, audioId, tailPcm) => {
    const entry = activeStreams.get(audioId);
    activeStreams.delete(audioId);
    if (!entry) return { fallback: true };
    const tailBuf = tailPcm ? (Buffer.isBuffer(tailPcm) ? tailPcm : Buffer.from(tailPcm)) : Buffer.alloc(0);
    const localS2wMode = entry.s2wBackend === "local_3080" ? "local" : "off";
    const res = await entry.session.finish(tailBuf, { s2wMode: localS2wMode });
    if (!res || !res.draftText) {
      log.warn("stream_3080_finish_fallback", { audio_id: audioId, mode: entry.mode });
      return { fallback: true };
    }
    service?.pushStage?.(audioId, {
      kind: "anchor_asr",
      ms: res.tailAsrMs,
      mode: entry.mode,
      engine: res.engine,
      revisions: res.revisionsCount,
      steps: res.stepsCount,
    });
    service?.recordAnchorCall?.({
      audioId,
      mode: entry.mode,
      draft: res.draftText,
      ms: res.totalFinishMs,
      source: "remote_stream",
    });
    let finalText = res.draftText;
    if (entry.s2wBackend === "local_3080") {
      finalText = res.refinedText || res.draftText;
      service?.pushStage?.(audioId, { kind: "local_s2w", ms: res.s2wMs });
    } else if (entry.s2wBackend === "gemini" && service?.polishDraftText) {
      const ctx = await entry.contextPromise;
      const tPolish = performance.now();
      try {
        const polished = await service.polishDraftText(res.draftText, {
          clean: entry.geminiClean,
          audioId,
          context: ctx,
          dictionary: entry.dict,
          recent: entry.recent,
        });
        const polishMs = Math.round(performance.now() - tPolish);
        finalText = polished.text || res.draftText;
        service?.pushStage?.(audioId, {
          kind: "gemini_polish",
          ms: polishMs,
          clean: entry.geminiClean,
          applied: polished.applied?.length ?? 0,
        });
        if (polished.applied?.length > 0) {
          const changes = polished.applied
            .map(({ from, to }) => `${from} → ${to === "" ? msg("anchorNotice.removed") : to}`)
            .join("；");
          setTimeout(() => notify(msg("anchorNotice.applied", { count: polished.applied.length, changes })), 600);
        }
      } catch (error) {
        log.warn("stream_gemini_polish_failed", { audio_id: audioId, error: String(error) });
        finalText = res.draftText;
      }
    }
    log.info("stream_3080_finished", {
      audio_id: audioId,
      mode: entry.mode,
      s2w_backend: entry.s2wBackend,
      tail_asr_ms: res.tailAsrMs,
      s2w_ms: res.s2wMs,
      revisions: res.revisionsCount,
    });
    return {
      fallback: false,
      text: finalText,
      draft: res.draftText,
      mode: entry.mode,
      s2wBackend: entry.s2wBackend,
      revisionsCount: res.revisionsCount,
    };
  });

  handle("dictation:failed", (_event, payload) => {
    delivery.failed(payload);
    log.warn("dictation_failed", { audio_id: payload.audioId, error: payload.error });
    historyChanged();
    syncClient.trigger();
    e2e?.onFinished({ failed: payload.error });
  });
  handle("history:list", () => history.list({ withStages: true }));
  handle("dictionary:list", () => dictionary.list());
  handle("dictionary:add", (_event, term, heard) => {
    if (!Array.isArray(heard) || heard.some((h) => typeof h !== "string")) throw new TypeError("heard 要是一组文字");
    const r = dictionary.add(term, { heard, source: "manual" });
    syncClient.trigger();
    return r;
  });
  handle("dictionary:remove", (_event, term) => {
    if (typeof term !== "string") throw new TypeError("要删的词不是文字");
    const r = dictionary.remove(term);
    syncClient.trigger();
    return r;
  });
  handle("dictionary:import", (_event, text) => {
    if (typeof text !== "string") throw new TypeError("导入的内容不是文字");
    const r = dictionary.importCsv(text);
    syncClient.trigger();
    return r;
  });
  handle("usage:report", () => usageReport(history, { now: new Date() }));
  handle("insights:get", () => insights(history.dictations(), { now: new Date() }));
  handle("app:info", () => ({ version: app.getVersion(), hotkey }));
  handle("app:open-homepage", () => shell.openExternal(HOMEPAGE));
  handle("clipboard:write", (_event, text) => {
    if (typeof text !== "string") throw new TypeError("要复制的不是文字");
    clipboard.writeText(text);
  });

  // ---------- 主窗口的设置要主进程代办的事 ----------

  handle("setup:get", () => {
    const setup = currentSetup();
    return {
      ...setup,
      summary: summarizeSetup(setup),
      // 叫什么由页面按界面语言写，这里只给 id
      hotkey: { value: hotkey, choices: HOTKEY_IDS },
      theme: { value: theme.id, choices: THEMES.map(({ id }) => id) },
      barHint: currentBarHint(),
      micDevice: currentSettings().micDevice.value,
      contextOptions: Object.fromEntries(
        Object.entries(CONTEXT_OPTIONS).map(([name, choices]) => [
          name,
          { value: currentSettings()[name].value, choices },
        ]),
      ),
      streamUrls: {
        anchorUrl: currentSettings().anchorUrl.value,
        syncUrl: currentSettings().syncUrl.value,
      },
      language: { value: languageSetting, locale },
      // 开机启动登记的是"这个应用"；从终端启动时登记上去的会是 Electron 本身，所以只在装成应用后开放
      openAtLogin: {
        supported: app.isPackaged || INSTALLED_ON_WINDOWS,
        enabled: loginItemEnabled(),
      },
      home: PATHS.home,
      version: app.getVersion(),
      // 正在用 key 的那一家；数据隐私模式不用 key，是 null
      provider: provider() ? describeVendor(provider()) : null,
      ...describeModes(),
      // 侧栏"模型"一页：三排货架和密钥表（model-plaza.mjs）
      plaza: describePlazaNow(),
      // 连着单独启动的服务端时用哪种模式、哪家由那边定，这里换不了
      switchable: Boolean(service),
    };
  });

  /** 模型广场按现在的设置、key、本机模型的状态拼出来 */
  function describePlazaNow() {
    const settings = resolveSettings({ file: PATHS.settingsFile, env: process.env });
    let freeBytes = null;
    try {
      freeBytes = freeBytesAt(PATHS.modelsDir);
    } catch (error) {
      log.warn("disk_space_unknown", { error: String(error) });
    }
    return describePlaza({
      mode: service?.route.mode ?? ROUTE.mode,
      chosen: {
        native: settings.model.value,
        transcriber: settings.transcriber.value,
        privateTranscriber: settings.privateTranscriber.value,
        polish: settings.polish.value,
        customUrl: settings.customUrl.value,
      },
      keys: service ? keys.sources() : {},
      status: Object.fromEntries(MODELS.map(({ id }) => [id, localModels.status(id)])),
      chip: CHIP,
      freeBytes,
      prices,
      routes: Object.fromEntries(MODES.map(({ id }) => [id, routeOrProblem(settings, id)])),
      presets: presetsFor(CHIP).map((preset) => ({
        preset,
        route: routeOrProblem(settings, preset.mode, preset.settings),
      })),
      at: estimateTime(new Date()),
      anchor: { mode: settings.anchor.value, url: settings.anchorUrl.value },
    });
  }

  /**
   * 某种方式按设置（再换上 changes 那几项）走的路线；拼不出路线时（比如自定义服务没写模型名）交出原因，
   * 首页的选单、模型页的推荐组合照实说
   */
  function routeOrProblem(settings, mode, changes = {}) {
    try {
      return routeOf(patchSettings(settings, changes), mode);
    } catch (error) {
      return { problem: problemOf(error) };
    }
  }

  /** 设置里要的一家的说明，带着它的 key 在哪（env / stored / null，不解密） */
  function describeVendor(found) {
    const sources = service ? keys.sources() : {};
    return {
      id: found.id,
      name: found.name,
      keyEnv: found.keyEnv,
      key: sources[found.id] ?? null,
      hasKeyPage: Boolean(found.keyPage),
      defaultModel: found.defaultModel ?? null,
      // 能挑的模型：{ id, name, maker }
      models: found.models ?? [],
    };
  }

  /**
   * 三种模式各自的设置：正在用的是哪种，native 选了哪个模型，local 两跳各选了什么，private 选了哪个本机模型。
   * 没在用的那种模式也要列：设置里可以先改好它，切过去时就用上
   */
  function describeModes() {
    const settings = resolveSettings({ file: PATHS.settingsFile, env: process.env });
    let freeBytes = null;
    try {
      freeBytes = freeBytesAt(PATHS.modelsDir);
    } catch (error) {
      log.warn("disk_space_unknown", { error: String(error) });
    }
    return {
      mode: { value: service?.route.mode ?? ROUTE.mode, choices: MODES.map(({ id }) => id) },
      native: { model: settings.model.value, providers: PROVIDERS.map(describeVendor) },
      private: { transcriber: settings.privateTranscriber.value },
      local: {
        transcriber: settings.transcriber.value,
        transcribers: MODELS.map((model) => ({
          id: model.id,
          name: model.name,
          // 出自哪家，界面按它配图标
          maker: makerOf(model),
          license: model.license.name,
          bytes: downloadSize(model),
          // 下好了没有、正在下到哪、下过一半的有多少、上次为什么没下下来
          ...localModels.status(model.id),
          tags: tagsOn(model, CHIP),
          // 在这类芯片上的实测，跑得快的在前；没测过是空的
          measured: measuredOn(model, CHIP),
        })),
        chip: CHIP,
        // 模型目录那块磁盘还剩多少，查不了是 null
        freeBytes,
        // 本地模型从哪下：哪种模式里都能换
        source: { value: settings.modelSource.value, choices: SOURCES.map(({ id }) => id) },
        // 本机模型用不用显卡：正在用的那个（被环境变量盖着时是环境变量里的）
        acceleration: { value: acceleration, choices: ACCELERATIONS },
        polish: settings.polish.value,
        customUrl: settings.customUrl.value,
        vendors: CHAT_VENDORS.map(describeVendor),
      },
    };
  }

  /** 这几件事归模式那一层管；连着单独启动的服务端时做不了 */
  const viaModes = (action) => (modes ? action(modes) : { ok: false, problem: msg("key.externalModel") });

  // 设置里和 speakmore key 存 key、删 key，走的是同一处。
  // 给别家存 key 时可以带上要一起换成的设置（changes），拿它们验证：自定义服务没有默认模型，要连模型名一起给
  handle("setup:save-key", (_event, value, id, changes) =>
    keys.save(value, {
      provider: id ?? keys.provider?.id,
      ...(id && changes && modes ? { route: modes.routeForVendor(id, changes) } : {}),
    }),
  );
  handle("setup:forget-key", (_event, id) => keys.forget({ provider: id ?? keys.provider?.id }));
  // 设置里的"检查"：哪种模式里都能查，按页面上选的（还没换过去的）设置查
  handle("setup:check-model", (_event, mode, changes) => viaModes((m) => m.check(mode, changes ?? {})));
  // 模式这一层，和各模式里的模型：分开的几件事
  // 切模式时可以连带那种模式自己的设置（changes），比如第一次进 local 就用自定义服务。
  // 选了就当场换上，还差什么（key、下载）记在状态里，不拦着（app/modes.mjs）
  handle("setup:set-mode", (_event, mode, changes) => viaModes((m) => m.switchMode(mode, changes ?? {})));
  handle("setup:set-model", (_event, model) => viaModes((m) => m.setModel(model)));
  handle("setup:set-transcriber", (_event, id) => viaModes((m) => m.setTranscriber(id)));
  handle("setup:set-polish", (_event, polish, customUrl) =>
    viaModes((m) => m.setPolish(polish, customUrl === undefined ? {} : { customUrl })),
  );
  // 本机模型：下载、取消、删除都由用户点；正在用的不能删（模式那一层管）
  handle("setup:download-model", (_event, id) => localModels.download(id));
  handle("setup:cancel-download", (_event, id) => {
    localModels.cancel(id);
    return { ok: true };
  });
  handle("setup:delete-model", (_event, id) => viaModes((m) => m.removeModel(id)));
  // 检查本机模型：按界面语言念一句交给它转
  handle("setup:check-transcriber", (_event, id) => viaModes((m) => m.checkTranscriber(id, { locale })));
  handle("setup:read-clipboard", () => clipboard.readText());
  handle("setup:open-key-page", (_event, id) => {
    // 自定义服务没有申请 key 的页面
    const { keyPage } = findVendor(id) ?? provider() ?? {};
    if (!keyPage) throw new TypeError(`${id} 没有申请 key 的页面`);
    return shell.openExternal(keyPage);
  });

  handle("setup:open-privacy", async (_event, permission) => {
    if (!Object.hasOwn(PRIVACY_PANES, permission)) throw new TypeError(`不认识的权限：${permission}`);
    // 麦克风从没问过时，系统设置的列表里还没有这个应用，要先让系统弹一次授权框（只有 macOS 有这种框）
    if (
      !WINDOWS &&
      permission === "microphone" &&
      systemPreferences.getMediaAccessStatus("microphone") === "not-determined"
    ) {
      await systemPreferences.askForMediaAccess("microphone");
      setupChanged();
      return;
    }
    await shell.openExternal(PRIVACY_PANES[permission]);
  });
  /** 两项系统权限是小帮手启动时查的，授权之后要重启它才看得到。它停了的话，这也是把它重新拉起来的办法 */
  function recheckPermissions() {
    if (!e2e) {
      helper.stop();
      launchHelper({ prompt: false });
    }
    setupChanged();
  }
  /** 启动时没连上网、先用着的 key，在后台再验一次。不等结果：没网时一等就是几十秒 */
  function reverifyKeyInBackground() {
    keys.reverify().catch((error) => log.error("key_reverify_failed", { error: String(error?.stack ?? error) }));
  }
  handle("setup:recheck", () => {
    recheckPermissions();
    reverifyKeyInBackground();
  });
  handle("setup:set-open-at-login", (_event, enabled) => {
    if (!app.isPackaged && !INSTALLED_ON_WINDOWS) throw new Error("从终端启动时不能设置开机启动");
    app.setLoginItemSettings({ ...LOGIN_ITEM, openAtLogin: Boolean(enabled) });
    log.info("open_at_login", { enabled: Boolean(enabled) });
    setupChanged();
  });
  handle("setup:set-hotkey", (_event, wanted) => setHotkey(wanted));
  handle("setup:set-theme", (_event, wanted) => {
    saveSetting(PATHS.settingsFile, "theme", wanted);
    reloadTheme();
    setupChanged();
    // 和热键一样：被环境变量盖着时，存是存下了，眼前不会变，要交代一句
    const variable = overridingEnv("theme", process.env);
    return variable === null ? {} : { note: msg("notes.envRemove", { variable }) };
  });
  handle("setup:set-model-source", (_event, wanted) => {
    saveSetting(PATHS.settingsFile, "modelSource", wanted);
    reloadModelSource();
    const variable = overridingEnv("modelSource", process.env);
    return variable === null ? {} : { note: msg("notes.envRemove", { variable }) };
  });
  handle("setup:set-acceleration", (_event, wanted) => {
    saveSetting(PATHS.settingsFile, "acceleration", wanted);
    acceleration = resolveSettings({ file: PATHS.settingsFile, env: process.env }).acceleration.value;
    log.info("acceleration_changed", { acceleration });
    // 装着本机模型的话按新的设置重装一遍
    service?.setAcceleration(acceleration);
    setupChanged();
    const variable = overridingEnv("acceleration", process.env);
    return variable === null ? {} : { note: msg("notes.envRemove", { variable }) };
  });
  // 模型页"上下文与流式引擎"各项：存下来就行，下一次听写时现读
  handle("setup:set-context-option", (_event, name, wanted) => {
    if (!Object.hasOwn(CONTEXT_OPTIONS, name)) throw new Error(`not a context option: ${name}`);
    saveSetting(PATHS.settingsFile, name, wanted);
    log.info("context_option_changed", { name, value: currentSettings()[name].value });
    setupChanged();
    const variable = overridingEnv(name, process.env);
    return variable === null ? {} : { note: msg("notes.envRemove", { variable }) };
  });
  handle("setup:apply-stream-preset", (_event, presetId) => {
    const preset = Object.hasOwn(STREAM_PRESETS, presetId) ? STREAM_PRESETS[presetId] : null;
    if (!preset) throw new Error(`unknown stream preset: ${presetId}`);
    for (const [k, v] of Object.entries(preset)) saveSetting(PATHS.settingsFile, k, v);
    log.info("stream_preset_applied", { preset: presetId });
    setupChanged();
    return { ok: true, preset: presetId };
  });
  handle("setup:ping-3080", async () => {
    const anchorUrl = currentSettings().anchorUrl.value;
    if (!anchorUrl || anchorUrl === "off") return { ok: false, error: "anchorUrl is off" };
    return ping3080Health(anchorUrl);
  });
  handle("setup:set-stream-urls", (_event, payload = {}) => {
    if (typeof payload.anchorUrl === "string") {
      const v = payload.anchorUrl.trim() || "off";
      saveSetting(PATHS.settingsFile, "anchorUrl", v);
    }
    if (typeof payload.syncUrl === "string") {
      const v = payload.syncUrl.trim() || "off";
      saveSetting(PATHS.settingsFile, "syncUrl", v);
    }
    log.info("stream_urls_changed", {
      anchor_url: currentSettings().anchorUrl.value,
      sync_url: currentSettings().syncUrl.value,
    });
    setupChanged();
    return { ok: true };
  });
  handle("setup:sync-rime-now", async () => {
    const script = join(import.meta.dirname, "../../scripts/sync_rime_hub.py");
    if (!existsSync(script)) return { ok: false, error: "sync_rime_hub.py not found" };
    const pyCandidates = WINDOWS ? ["python", "py"] : ["/opt/homebrew/bin/python3", "/usr/bin/python3", "python3"];
    const py = pyCandidates.find((c) => !c.startsWith("/") || existsSync(c)) ?? "python3";
    return new Promise((resolve) => {
      execFile(py, [script], { timeout: 90_000, windowsHide: true }, (error, stdout, stderr) => {
        const out = String(stdout ?? "").trim();
        const err = String(stderr ?? "").trim();
        if (error) {
          log.warn("rime_sync_failed", { error: error.message });
          resolve({ ok: false, error: err || error.message, output: out });
          return;
        }
        log.info("rime_sync_done", { lines: out.split(/\r?\n/).length });
        resolve({ ok: true, output: out.split(/\r?\n/).slice(-2).join(" · ") || "ok" });
      });
    });
  });
  // 悬浮条上方的操作提示开不开：存下来，开着的悬浮条当场跟着变
  handle("setup:set-bar-hint", (_event, wanted) => {
    saveSetting(PATHS.settingsFile, "barHint", wanted);
    const barHint = currentBarHint();
    log.info("bar_hint_changed", { barHint });
    tellBar("bar:hint", barHint);
    setupChanged();
    const variable = overridingEnv("barHint", process.env);
    return variable === null ? {} : { note: msg("notes.envRemove", { variable }) };
  });
  handle("setup:set-language", (_event, wanted) => {
    saveSetting(PATHS.settingsFile, "language", wanted);
    // 是在设置的"通用"那一页换的：主窗口换好语言后回到这一页
    reloadLanguage({ hubTarget: { pane: "general" } });
    const variable = overridingEnv("language", process.env);
    return variable === null ? {} : { note: msg("notes.envRemove", { variable }) };
  });

  /**
   * 重新读一遍设置里的下载源，交给模型库：正在下的从新的源接着下，以后的下载也用它。不用重启
   * @returns {{ modelSource: string }} 实际用的那个（被环境变量盖着时是环境变量里的）
   */
  function reloadModelSource() {
    const { value } = resolveSettings({ file: PATHS.settingsFile, env: process.env }).modelSource;
    localModels.setSource(value);
    setupChanged();
    return { modelSource: value };
  }

  /**
   * 重新读一遍设置里的语言，变了就当场换：菜单栏重画，主窗口和首次引导重新加载（页面上的字都按新的语言写），
   * 悬浮条换掉翻译，下一句提示就是新的语言。不用重启
   * @param {{ hubTarget?: object }} [options] 主窗口重新加载后去哪一页；不给就留在原地
   */
  function reloadLanguage({ hubTarget } = {}) {
    languageSetting = resolveSettings({ file: PATHS.settingsFile, env: process.env }).language.value;
    const next = resolveLocale(languageSetting, app.getPreferredSystemLanguages());
    if (next !== locale) {
      locale = next;
      t = createTranslator(locale);
      refreshTrayMenu();
      tellBar("locale:changed", locale);
      if (hubWindow !== null) {
        if (hubTarget) hubWindow.loadFile(join(sourceDir, "renderer", "hub", "hub.html"), { query: hubTarget });
        else hubWindow.webContents.reload();
      }
      if (onboardingWindow) {
        // 重新加载后从头开始：正停在测快捷键那一步的话，热键别再交给它，到那一步时它会再要
        hotkeyToOnboarding = false;
        onboardingWindow.webContents.reload();
      }
      log.info("language_changed", { language: languageSetting, locale });
    }
    return { language: languageSetting, locale };
  }

  /**
   * 当场换热键：记进设置，重启小帮手让它听新的键，悬浮条的提示、菜单栏跟着换。不用重启整个应用
   * @returns {{ note?: object }} 有话要交代时（被环境变量盖着）带一句（msg）
   */
  function setHotkey(wanted) {
    if (!HOTKEY_IDS.includes(wanted)) throw new TypeError(`不认识的热键：${wanted}`);
    saveSetting(PATHS.settingsFile, "hotkey", wanted);
    if (wanted !== hotkey) {
      hotkey = wanted;
      log.info("hotkey_changed", { hotkey });
      // 和重新检查权限一样：先停旧的再起新的，旧的那个退出时的事件靠代数作废
      if (!e2e) {
        helper.stop();
        launchHelper({ prompt: false });
      }
      tellBar("bar:hotkey", hotkey);
      historyChanged();
      setupChanged();
    }
    const variable = overridingEnv("hotkey", process.env);
    return variable === null ? {} : { note: msg("notes.envNextLaunch", { variable }) };
  }

  // ---------- 菜单栏、主窗口和首次引导 ----------

  /**
   * 打开主窗口（已经开着就亮出来），可以顺带指定去哪一页。
   * @param {{ route?: "home" | "history", pane?: string }} [target] pane：设置里的哪一页，"auto" 是还差东西的那一页
   */
  function showHub(target = {}) {
    if (hubWindow === null) {
      hubWindow = createHub(target);
    } else if (target.route || target.pane) {
      hubWindow.webContents.send("hub:navigate", target);
    }
    hubWindow.show();
    // 这是个没有程序坞图标的应用，不主动要一下焦点的话窗口会开在别的应用后面
    app.focus({ steal: true });
  }

  function createHub(target) {
    const window = new BrowserWindow({
      ...HUB_SIZE,
      title: "SpeakMore",
      backgroundColor: windowBackground(),
      // 和原版一样把标题栏藏起来，红绿灯放进侧栏的左上角
      ...frame({ x: 26, y: 24 }),
      webPreferences,
    });
    // 第一次打开时去哪一页写在地址里：页面加载完之前发消息是收不到的
    const query = Object.fromEntries(Object.entries(target).filter(([, value]) => value));
    window.loadFile(join(sourceDir, "renderer", "hub", "hub.html"), { query });
    window.on("focus", () => {
      // 切回来时重读一遍：窗口开着过了夜，"今天"要换成新的一天；用户去系统设置里改完权限再切回来，状态跟着刷新
      window.webContents.send("history:changed");
      window.webContents.send("setup:changed");
    });
    window.on("closed", () => {
      hubWindow = null;
    });
    return window;
  }

  /** 首次引导（原版的 onboarding 窗口）：和主窗口一样大，红绿灯的位置照原版 */
  function showOnboarding() {
    if (onboardingWindow === null) {
      onboardingWindow = new BrowserWindow({
        ...HUB_SIZE,
        title: "SpeakMore",
        backgroundColor: windowBackground(),
        ...frame({ x: 20, y: 16 }),
        webPreferences,
      });
      onboardingWindow.loadFile(join(sourceDir, "renderer", "onboarding", "onboarding.html"));
      onboardingWindow.on("focus", () => {
        // 用户多半是去系统设置里打开了开关再切回来：两项权限要重启小帮手才看得到。
        // 都给了就不重启，免得测快捷键、说话时小帮手平白断一下
        const { listen, trusted } = helperPermissions ?? {};
        if (listen !== true || trusted !== true) recheckPermissions();
        else setupChanged();
      });
      onboardingWindow.on("closed", () => {
        onboardingWindow = null;
        hotkeyToOnboarding = false;
      });
      // 页面崩了就没人说"测完了"
      onboardingWindow.webContents.on("render-process-gone", (_event, details) => {
        log.error("onboarding_gone", { reason: details.reason });
        hotkeyToOnboarding = false;
      });
    }
    onboardingWindow.show();
    app.focus({ steal: true });
  }

  ipcMain.on("onboarding:capture-hotkey", (_event, capturing) => {
    hotkeyToOnboarding = capturing === true;
  });
  handle("onboarding:finish", () => {
    log.info("onboarding_finished");
    onboardingWindow?.close();
    showHub({ route: "home" });
  });

  /** 菜单栏、双击图标要打开 SpeakMore 时：引导还没走完就回到引导，走完了是主窗口 */
  const showMain = () => (onboardingWindow ? showOnboarding() : showHub());

  const trayIcon = nativeImage.createFromPath(TRAY_ICON);
  const tray = new Tray(trayIcon);
  tray.setToolTip("SpeakMore");
  // 图标读不出来时菜单栏上会是空的一格，找不到入口。退回写两个字，并记下来
  if (trayIcon.isEmpty()) {
    log.error("tray_icon_missing", { path: TRAY_ICON });
  }

  function refreshTrayMenu() {
    if (trayIcon.isEmpty()) tray.setTitle(t("tray.fallbackTitle"));
    const summary = summarizeSetup(currentSetup());
    const headline = summary.ready
      ? t("tray.ready", { keycap: t(`hotkeys.${hotkey}.keycap`) })
      : summary.missing.length > 0
        ? t("tray.missing", { items: t.list(summary.missing) })
        : t("tray.preparing");
    tray.setContextMenu(
      Menu.buildFromTemplate([
        { label: headline, enabled: false },
        ...(summary.degraded ? [{ label: t.text(summary.degraded), enabled: false }] : []),
        { type: "separator" },
        // 下面几项照原版菜单栏的菜单（tray_menu__*）
        { label: t("tray.open"), click: () => showHub({ route: "home" }) },
        { label: t("tray.history"), click: () => showHub({ route: "history" }) },
        { type: "separator" },
        { label: t("tray.settings"), accelerator: "CmdOrCtrl+,", click: () => showHub({ pane: "general" }) },
        { type: "separator" },
        { label: t("tray.version", { version: app.getVersion() }), enabled: false },
        { label: t("tray.quit"), accelerator: "CmdOrCtrl+Q", click: () => app.quit() },
      ]),
    );
  }
  // Windows 上点通知区域的图标是打开主窗口（右键才是菜单），macOS 上点它就是菜单
  if (WINDOWS) tray.on("click", () => showMain());
  refreshTrayMenu();
  localModelChanged = () => setupChanged();

  // 没有窗口时也继续待在菜单栏里
  app.on("window-all-closed", () => {});
  // 已经开着时又启动了一次。双击图标来的：把主窗口亮出来，让人知道它在哪。
  // speakmore 命令来的（两条命令同时启动，后到的那个）：那个人正看着终端，不弹窗口
  app.on("second-instance", (_event, _argv, _cwd, additionalData) => {
    if (!additionalData?.byCli) showMain();
  });
  app.on("before-quit", () => {
    rmSync(PATHS.pidFile, { force: true });
    // 先让小帮手的事件作废：它接下来的退出是我们自己关的，不该再报"按键监听停了"
    helperGeneration++;
    helper.stop();
    history.close();
    localModels.close();
    // 应用正在退出，这两样关不干净也不拦着；记一笔方便排查
    service?.close().catch((error) => log.warn("service_close_failed", { error: String(error) }));
    control?.close().catch((error) => log.warn("control_close_failed", { error: String(error) }));
  });

  // ---------- 命令行要主进程代办的事 ----------

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  /** 等小帮手把两项权限报上来，或者确定它起不来；最多等 3 秒 */
  async function helperReported() {
    for (let waited = 0; helperState === "starting" && waited < 3_000; waited += 50) await sleep(50);
  }

  /** 命令行说了它用哪种语言就按它的翻，没说（0.5 及以前的命令行）就按界面的 */
  const translatorFor = (wanted) => (wanted ? createTranslator(wanted) : t);
  /** 回给命令行的结果里那句 problem 翻成字：命令行（含旧版本的）和 --json 的读者都只认字 */
  const withProblemText = (result, say) => {
    if (!result) return result;
    const translated = { ...result };
    if (result.problem) translated.problem = say.text(result.problem);
    if (result.note) translated.note = say.text(result.note);
    return translated;
  };

  /** 交给命令行的状态。要给人看的话都按 say 的语言翻成字，原因见 summaryAsText */
  function describeStatus(say) {
    const setup = currentSetup();
    const route = service?.route ?? null;
    const native = route?.mode === "native";
    return {
      pid: process.pid,
      version: app.getVersion(),
      startedAt,
      // 启动时要等 key 验证完、麦克风的授权框有了回应，才算准备好
      starting: !startupChecked,
      hotkey,
      // 0.5 及以前的命令行靠它说热键叫什么
      hotkeyLabel: say(`hotkeys.${hotkey}.name`),
      // 连着单独启动的服务端时，用哪个模型由那边定
      provider: service ? (keys.provider?.id ?? null) : null,
      // 每家的 key 在哪。装成应用的那个各存各的，命令行要靠这一项才知道
      keys: service ? keys.sources() : null,
      // 哪种模式、各用什么。model、thinking 只说 native 的：0.6 及以前的命令行把 model 当收音频的那家来读
      mode: route?.mode ?? null,
      model: native ? formatModelChoice(route.model) : null,
      thinking: native ? thinkingFor(keys.provider) : null,
      // local 的第一跳、private 的那一个本机模型
      transcriber: route?.mode === "local" || route?.mode === "private" ? route.transcriber : null,
      polish: route?.mode === "local" ? formatChatChoice(route.polish) : null,
      theme: theme.id,
      acceleration,
      // 设置里的语言（system 是跟随系统）和实际用的那种
      language: languageSetting,
      locale,
      // 装成应用的和命令启动的，权限和 key 各是一套：命令行据此决定该不该代它重启
      packaged: app.isPackaged,
      ...setup,
      key: withProblemText(setup.key, say),
      localModel: setup.localModel && withProblemText(setup.localModel, say),
      // 每个本机模型下好了没有、正在下到哪（命令行看下载进度用）
      localModels: localModels.list().map((model) => withProblemText(model, say)),
      summary: summaryAsText(summarizeSetup(setup), say),
    };
  }

  // 端到端测试不开控制通道：它自己驱动整个流程，没有命令行参与
  control = e2e
    ? null
    : await startControlServer({
        socketPath: PATHS.controlSocket,
        log,
        handlers: {
          /** recheck：把会自己变的几样重新看一遍再回答（用户刚去系统设置里改过、网刚连上时用） */
          async status({ recheck = false, locale: wanted }) {
            if (recheck) {
              const denied = Object.values(helperPermissions ?? {}).includes(false);
              if (denied || helperState === "stopped") recheckPermissions();
              reverifyKeyInBackground();
            }
            await helperReported();
            return describeStatus(translatorFor(wanted));
          },
          // provider 不给就是正在用的那一家（0.3 的命令行不给）。changes：要一起换成的设置（先存 key 再切模式、
          // 换模型时给），拿它们验证；自定义服务没有默认模型，不给就验证不了
          "set-key": async ({ key, provider, changes, locale: wanted }) => {
            const say = translatorFor(wanted);
            let route;
            try {
              route = provider && changes && modes ? modes.routeForVendor(provider, changes) : undefined;
            } catch (error) {
              return { ok: false, problem: say.text(problemOf(error)) };
            }
            return withProblemText(await keys.save(key, { provider, route }), say);
          },
          // 模式这一层，和各模式里的模型。都是当场换，不用重启
          "set-mode": async ({ mode, changes, locale: wanted }) =>
            withProblemText(await viaModes((m) => m.switchMode(mode, changes ?? {})), translatorFor(wanted)),
          "set-model": async ({ model, locale: wanted }) =>
            withProblemText(await viaModes((m) => m.setModel(model)), translatorFor(wanted)),
          "set-transcriber": async ({ transcriber, locale: wanted }) =>
            withProblemText(await viaModes((m) => m.setTranscriber(transcriber)), translatorFor(wanted)),
          "set-polish": async ({ polish, customUrl, locale: wanted }) =>
            withProblemText(
              await viaModes((m) => m.setPolish(polish, customUrl === undefined ? {} : { customUrl })),
              translatorFor(wanted),
            ),
          "forget-key": ({ provider } = {}) => keys.forget({ provider }),
          // native 的模型、local 第二跳的润色，各查各的
          "check-model": async ({ model, locale: wanted }) =>
            withProblemText(await viaModes((m) => m.check("native", { model })), translatorFor(wanted)),
          // 某种模式按改后的设置能不能用（云端的第一跳、数据隐私模式）
          "check-mode": async ({ mode, changes, locale: wanted }) =>
            withProblemText(await viaModes((m) => m.check(mode, changes ?? {})), translatorFor(wanted)),
          "check-polish": async ({ polish, customUrl, locale: wanted }) =>
            withProblemText(
              await viaModes((m) => m.check("local", customUrl === undefined ? { polish } : { polish, customUrl })),
              translatorFor(wanted),
            ),
          "reload-theme": reloadTheme,
          "reload-language": () => reloadLanguage(),
          "reload-model-source": () => reloadModelSource(),
          // 本机模型：下载在后台下，进度看 status 的 localModels
          "download-model": async ({ id, locale: wanted }) =>
            withProblemText(await localModels.download(id), translatorFor(wanted)),
          "cancel-download": ({ id }) => {
            localModels.cancel(id);
            return { ok: true };
          },
          "delete-model": async ({ id, locale: wanted }) =>
            withProblemText(await viaModes((m) => m.removeModel(id)), translatorFor(wanted)),
          // 念的那句跟着命令行的语言走
          "check-transcriber": async ({ id, locale: wanted }) =>
            withProblemText(
              await viaModes((m) => m.checkTranscriber(id, { locale: wanted ?? locale })),
              translatorFor(wanted),
            ),
          // 命令行的名字沿用窗口还分开时的叫法：show-settings 打开设置里还差东西的那一页，
          // 第一次启动时命令行会带上 onboarding，打开首次引导
          "show-settings": ({ onboarding = false }) => (onboarding ? showOnboarding() : showHub({ pane: "auto" })),
          "show-history": () => showHub({ route: "history" }),
          // 先把这次的回答发出去再退出
          quit: () => void setImmediate(() => app.quit()),
        },
      });

  // ---------- 启动时的检查 ----------

  const keyLoaded = keys.loadAtStartup();
  if (e2e) {
    const loaded = await keyLoaded;
    if (loaded.state !== "ready")
      throw new Error(`端到端测试需要能用的 key：${t.text(loaded.problem) || loaded.state}`);
    await e2e.run({
      bar,
      history,
      localModel: () => service?.localModel,
      downloadModel: (id) => localModels.download(id),
      quit: (code) => app.exit(code),
    });
    return;
  }

  const granted = await askMicrophone();
  log.info("microphone_access", { granted });
  await keyLoaded;
  startupChecked = true;
  setupChanged();
  offerSettingsIfIncomplete();
  // 已经开着时又去双击应用图标，系统不会再起一个，而是"重新打开"这一个：同样把主窗口亮出来。
  // 等启动检查做完才挂上，免得把启动本身也当成一次重新打开
  app.on("activate", showMain);
}
