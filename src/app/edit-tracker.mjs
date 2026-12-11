// 贴字之后的修改跟踪，照原版做（docs 见 targets/typeless/docs/06-context-capture-and-privacy.md 的"插入后的修改跟踪"，
// 原版是 main/index.js 的类 Bm）：
//   贴完 200 ms 读一次输入框，框能编辑、而且找得到刚贴的字才跟；记下贴的那段前后各是什么。
//   （原版找不到就不跟了；这里贴完 1.5 秒内每 300 ms 再找一次，有的应用落字慢）
//   之后每秒读一次整框。换了输入框、框被清空、按了回车（发出去了）、15 秒没再改，就结束。
//   结束时取出"贴的那段"现在变成了什么，和贴进去的不一样，就交给 onEdited（学词，见 server/refine/learn.mjs）。
// 原版把整框发到服务端；这里只在本机比，交给模型的只有贴的那一段和改后的那一段。

/** 贴完多久开始读：原版 200 ms，给目标应用把粘贴落进框里的时间 */
const START_DELAY_MS = 200;
/**
 * 贴完 200 ms 时框里还找不到贴的字，再隔多久读一次、最多等到贴完后多久。
 * Mac 上的日志里，跟踪有 66 次一开头就因为找不到贴的字放弃（成功跟上的是 121 次）；
 * 有的应用要过一会儿才把粘贴的字落进框里，所以先多读几次再放弃
 */
const FIND_RETRY_MS = 300;
const FIND_WITHIN_MS = 1_500;
const POLL_MS = 250;
/** 按回车后先再盯一小会儿看输入框是否真的发出清空/失焦，避免中文输入法回车确认英文时误断跟踪 */
const ENTER_SETTLE_MS = 1_250;
/** 多久没再改就结束。每改一次重新计时 */
const IDLE_MS = 45_000;
/** 不管还改不改，最长跟多久：一直开着的框（比如终端）不能让它永远跟下去 */
const LIMIT_MS = 180_000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * 贴进去的那一段现在变成了什么。前后两截（贴的时候框里原有的字）都还在原处才认得出来；认不出来是 null
 * @param {string} value 现在整框的字
 * @param {{ prefix: string, suffix: string }} around
 */
export function insertedNow(value, { prefix, suffix }) {
  if (value.length < prefix.length + suffix.length) return null;
  if (!value.startsWith(prefix) || !value.endsWith(suffix)) return null;
  return value.slice(prefix.length, value.length - suffix.length);
}

/**
 * 找不到贴的字时框里是什么样子，只有长度和是非，不含框里的字
 * @param {string} value 框里的字
 * @param {string} inserted 贴进去的字
 */
export function notFoundShape(value, inserted) {
  const squeeze = (text) => text.replace(/\s+/g, "");
  return {
    field_chars: value.length,
    inserted_chars: inserted.length,
    // 去掉空白后找得到：应用改了空格或换行（比如把换行变成空格）
    found_ignoring_space: squeeze(value).includes(squeeze(inserted)),
    // 开头那一截找得到：只落进去了一部分，或者后面被改了
    found_head: inserted.length >= 4 && value.includes(inserted.slice(0, Math.ceil(inserted.length / 2))),
  };
}

/**
 * @param {object} deps
 * @param {(options: { mark?: boolean }) => Promise<object | null>} deps.readField 小帮手的 field（helper.mjs）
 * @param {(edit: { audioId: string, inserted: string, edited: string, reason: string, app: string | null }) => void} deps.onEdited
 * @param {{ info: Function, warn: Function }} deps.log
 * @param {(ms: number) => Promise<void>} [deps.wait] 测试时换成不真等的
 * @param {() => number} [deps.now]
 */
export function createEditTracker({ readField, onEdited, log, wait = sleep, now = () => Date.now() }) {
  /** 正在跟的那一次；又贴了一次字时旧的那次就该收了 */
  let current = 0;

  async function run(run, { audioId, inserted }) {
    await wait(START_DELAY_MS);
    if (run !== current) return;
    const skip = (why, extra = {}) => log.info("edit_track_skipped", { audio_id: audioId, why, ...extra });
    let first;
    let at = -1;
    let waited = START_DELAY_MS;
    let attempts = 0;
    for (;;) {
      first = await readField({ mark: true });
      attempts += 1;
      if (!first) return skip("no_reply");
      if (first.error || first.blocked) return skip(first.error ?? `blocked_${first.blocked}`);
      if (first.secure) return skip("secure");
      if (!first.editable) return skip("not_editable");
      at = (first.value ?? "").lastIndexOf(inserted);
      if (at >= 0 || waited + FIND_RETRY_MS > FIND_WITHIN_MS) break;
      await wait(FIND_RETRY_MS);
      waited += FIND_RETRY_MS;
      if (run !== current) return;
    }
    const value = first.value ?? "";
    // 贴进去的字在框里找不到（应用把它改了样、或者根本没贴进这个框）就没法比。
    // 日志只记长度和样子，不记字，用来分清是贴得慢、被改了空白，还是根本没贴进这个框
    if (at < 0) return skip("inserted_not_found", { attempts, ms: waited, ...notFoundShape(value, inserted) });
    if (attempts > 1) log.info("edit_track_found_late", { audio_id: audioId, attempts, ms: waited });

    const around = { prefix: value.slice(0, at), suffix: value.slice(at + inserted.length) };
    const startedAt = now();
    let last = value;
    let lastNonEmptyEdited = null;
    let baselineEnter = first.enter ?? 0;
    let enterPendingAt = null;
    let changedAt = startedAt;
    let reason = "track_limit";

    while (now() - startedAt < LIMIT_MS) {
      await wait(POLL_MS);
      if (run !== current) {
        reason = "new_dictation";
        break;
      }
      const field = await readField({});
      if (!field || field.error) {
        reason = enterPendingAt !== null ? "press_enter" : "lost_focus";
        break;
      }
      if (!field.same) {
        reason = enterPendingAt !== null ? "press_enter" : "switch_input_box";
        break;
      }
      const text = field.value ?? "";
      // 清空了：多半是发出去了。比的是清空之前最后一次读到的
      if (text === "") {
        reason = enterPendingAt !== null ? "press_enter" : "clear_input_box";
        break;
      }
      const snap = insertedNow(text, around);
      // Discord 等编辑器清空后仍可能留着后缀空白（如 \ufeff\n），刚按完回车遇到这种情况也算发出
      if (enterPendingAt !== null && snap !== null && snap.trim() === "") {
        reason = "press_enter";
        break;
      }
      if (snap !== null && snap.trim() !== "") {
        lastNonEmptyEdited = snap;
      }
      if (text !== last) {
        last = text;
        changedAt = now();
      }
      if ((field.enter ?? 0) > baselineEnter) {
        if (enterPendingAt === null) {
          enterPendingAt = now();
        } else if (now() - enterPendingAt >= ENTER_SETTLE_MS) {
          // 回车后输入框依然在原位且内容还在：多半是输入法回车上屏英文或换行，放过这一次回车继续跟
          baselineEnter = field.enter;
          enterPendingAt = null;
        }
      }
      if (enterPendingAt === null && now() - changedAt >= IDLE_MS) {
        reason = "track_timeout";
        break;
      }
    }

    let edited = insertedNow(last, around);
    if (
      (reason === "press_enter" || reason === "clear_input_box") &&
      (edited === null || edited.trim() === "") &&
      lastNonEmptyEdited !== null
    ) {
      edited = lastNonEmptyEdited;
    }
    // 只记长度和结局，不记字：框里是用户写的东西
    log.info("edit_tracked", {
      audio_id: audioId,
      reason,
      found: edited !== null,
      changed: edited !== null && edited !== inserted,
      ms: now() - startedAt,
    });
    if (edited === null || edited === inserted || edited.trim() === "") return;
    onEdited({ audioId, inserted, edited, reason, app: first.bundle_id || null });
  }

  return {
    /**
     * 字刚贴进去：开始跟。上一次还在跟的话它会在下一次读之前收掉
     * @param {{ audioId: string, inserted: string }} paste
     */
    track(paste) {
      current += 1;
      run(current, paste).catch((error) =>
        log.warn("edit_track_failed", { audio_id: paste.audioId, error: String(error) }),
      );
    },
    /** 新的一次听写开始了：正在跟的那次收掉（下一次读之前） */
    stop() {
      current += 1;
    },
  };
}
