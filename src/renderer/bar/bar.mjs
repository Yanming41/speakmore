// 悬浮条：把按键和点击喂给状态机，按状态机给出的动作去录音、上传、交付。
// 画面不在这里：该是什么样子由 bar-view.mjs 算，画出来由 bar-ui.mjs 管。

import { LocalizedError, msg, problemOf } from "../../i18n/index.mjs";
import { keycapOf, localize, setLocale, t } from "../shared/i18n.mjs";
import { createBarUi } from "./bar-ui.mjs";
import { viewOf } from "./bar-view.mjs";
import { Action, initialState, LONG_PRESS_MS, Phase, transition } from "./machine.mjs";
import { startRecording } from "./recorder.mjs";
import { VoiceSocket } from "./voice-socket.mjs";

/** 原版的单次录音上限：9 分钟 */
const MAX_DURATION_MS = 540_000;

// 页面的 lang 跟着界面语言：提示是 aria-live 的，读屏软件按它挑用哪种语言念
localize();
const { serverUrl, hotkey: initialHotkey, barControls, barHint } = await window.speakmore.config();
/** 现在的热键（id）。提示里写它的短名字，按界面语言写 */
let hotkey = initialHotkey;
const voice = new VoiceSocket(serverUrl);
const ui = createBarUi({
  document,
  host: {
    setVisible: window.speakmore.setBarVisible,
    capture: window.speakmore.captureBarInput,
    look: window.speakmore.sendBarLook,
    wave: window.speakmore.sendBarWave,
  },
  keycap: keycapOf(hotkey),
  t,
});
ui.setControls(barControls);
ui.setHintShown(barHint === "on");
window.speakmore.onBarHint((value) => ui.setHintShown(value === "on"));
window.speakmore.onHotkeyChanged((next) => {
  hotkey = next;
  ui.setKeycap(keycapOf(hotkey));
});
// 设置里换了语言：悬浮条不重新加载（可能正在听写），换掉翻译，下一句就是新的语言
window.speakmore.onLocaleChanged((locale) => {
  setLocale(locale);
  ui.setTranslator(t, t.text(state.message));
  ui.setKeycap(keycapOf(hotkey));
});

let state = initialState;
/** 正在进行的那一次：{ audioId, recording, cancelled } */
let session = null;
let holdTimer = null;
let maxDurationTimer = null;

function dispatch(event) {
  const previous = state;
  const result = transition(state, event);
  state = result.state;
  // 状态没动（比如空闲时松开热键）就不重画
  if (state !== previous) ui.show(viewOf(state, previous.phase), t.text(state.message));
  for (const action of result.actions) ACTIONS[action]();
}

const ACTIONS = {
  [Action.START]: start,
  [Action.CANCEL]: cancel,
  [Action.STOP]: stop,
  [Action.ARM_HOLD_TIMER]: () => {
    holdTimer = setTimeout(() => dispatch({ type: "LONG_HOLD" }), LONG_PRESS_MS);
  },
  [Action.CLEAR_HOLD_TIMER]: () => clearTimeout(holdTimer),
};

/** 一个错误给人看的那句话：一句 msg（到画出来时才按界面语言翻），或者现成的字 */
const describe = problemOf;

function start() {
  const current = { audioId: crypto.randomUUID(), recording: null, cancelled: false, streaming: false };
  session = current;
  (async () => {
    const [, { micDevice }, streamInfo] = await Promise.all([
      voice.begin(current.audioId),
      window.speakmore.config(),
      window.speakmore.streamStart?.(current.audioId).catch(() => ({ active: false })) ?? Promise.resolve({ active: false }),
    ]);
    current.streaming = Boolean(streamInfo?.active);
    const recording = await startRecording({
      deviceId: micDevice,
      onChunk: (chunk) => voice.sendChunk(chunk),
      onPcm: current.streaming
        ? (pcmBuffer) => {
            if (current.cancelled) return;
            window.speakmore
              .streamPcm?.(current.audioId, pcmBuffer)
              .then((res) => {
                if (!current.cancelled && res?.liveText) ui.setLivePreview(res.liveText, res.revisionsCount ?? 0);
              })
              .catch(() => {});
          }
        : undefined,
      onLevel: ui.level,
      onError: (error) => dispatch({ type: "FAILED", message: describe(error) }),
    });
    // 等麦克风的这一小段时间里用户可能已经取消了
    if (current.cancelled) {
      recording.cancel();
      if (current.streaming) window.speakmore.streamCancel?.(current.audioId).catch(() => {});
      return;
    }
    current.recording = recording;
    maxDurationTimer = setTimeout(() => dispatch({ type: "MAX_DURATION" }), MAX_DURATION_MS);
    dispatch({ type: "MIC_READY" });
    if (current.streaming) ui.setLivePreview("⚡ 3080 流式中…", 0);
  })().catch((error) => {
    console.error("开始录音失败", error);
    if (!current.cancelled) dispatch({ type: "FAILED", message: describeStartError(error) });
  });
}

function describeStartError(error) {
  if (error?.name === "NotAllowedError") return msg("bar.noMicPermission");
  if (error?.name === "NotFoundError") return msg("bar.noMicrophone");
  return describe(error);
}

function cancel() {
  clearTimeout(maxDurationTimer);
  ui.setLivePreview("");
  if (!session) return;
  session.cancelled = true;
  session.recording?.cancel();
  if (session.streaming) window.speakmore.streamCancel?.(session.audioId).catch(() => {});
  session = null;
  voice.abandon();
}

async function stop() {
  clearTimeout(maxDurationTimer);
  ui.setLivePreview("");
  const current = session;
  session = null;
  let recorded = null;
  try {
    recorded = await current.recording.stop();
    if (!recorded.hadSignal) {
      if (current.streaming) window.speakmore.streamCancel?.(current.audioId).catch(() => {});
      voice.abandon();
      throw new LocalizedError(msg("bar.noSignal"));
    }
    let text = null;
    if (current.streaming) {
      const streamed = await window.speakmore
        .streamFinish?.(current.audioId, recorded.tailPcm)
        .catch(() => ({ fallback: true }));
      if (streamed && !streamed.fallback && streamed.text) {
        text = streamed.text;
        voice.abandon();
      }
    }
    if (text === null) {
      text = await voice.finish({ durationSeconds: recorded.durationSeconds });
    }
    const { notice } = await window.speakmore.deliver({
      audioId: current.audioId,
      text,
      durationSeconds: recorded.durationSeconds,
      audio: await recorded.blob.arrayBuffer(),
    });
    dispatch({ type: "RESULT", message: notice });
  } catch (error) {
    console.error("这次听写失败", error);
    const message = describe(error);
    // 录音还在的话交给主进程存下来，失败了话也不会白说。历史里记的是这一刻界面上的那句话
    if (recorded) {
      await window.speakmore
        .reportFailure({
          audioId: current.audioId,
          error: t.text(message),
          durationSeconds: recorded.durationSeconds,
          audio: await recorded.blob.arrayBuffer(),
        })
        .catch((saveError) => console.error("失败记录没有存上", saveError));
    }
    dispatch({ type: "FAILED", message });
  }
}

// ---------- 来自主进程的事件 ----------

/** 小帮手报上来的事 → 状态机的事件。click 的 id 是条上被点的那个按钮 */
const INPUT_EVENTS = {
  hotkey: (event) => (event.down ? "KEY_DOWN" : "KEY_UP"),
  other_key: () => "OTHER_KEY",
  escape: () => "USER_CANCEL",
  click: (event) => ({ cancel: "USER_CANCEL", confirm: "USER_CONFIRM" })[event.id],
};

window.speakmore.onInput((event) => {
  const type = Object.hasOwn(INPUT_EVENTS, event.event) ? INPUT_EVENTS[event.event](event) : undefined;
  if (type === undefined) {
    console.warn("不认识的输入事件", event);
    return;
  }
  dispatch({ type });
});

window.speakmore.onBarControls(ui.setControls);
// 先听着变化，再问一次现在的：小帮手可能在这个页面加载完之前就起来了，那时发的通知收不到
window.speakmore.onBarNative(ui.setNative);
ui.setNative(await window.speakmore.barNative());

window.speakmore.onNotice((message) => {
  // 权限之类的提醒只在空闲时显示，不打断正在进行的听写
  if (state.phase !== Phase.IDLE && state.phase !== Phase.ERROR) return;
  state = { ...state, message };
  ui.show(viewOf(state, state.phase), t.text(message));
});
