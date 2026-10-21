// 贴字之后的修改跟踪，照原版做（docs 见 targets/typeless/docs/06-context-capture-and-privacy.md 的"插入后的修改跟踪"，
// 原版是 main/index.js 的类 Bm）：
//   贴完 200 ms 读一次输入框，框能编辑、而且找得到刚贴的字才跟；记下贴的那段前后各是什么。
//   之后每秒读一次整框。换了输入框、框被清空、按了回车（发出去了）、15 秒没再改，就结束。
//   结束时取出"贴的那段"现在变成了什么，和贴进去的不一样，就交给 onEdited（学词，见 server/refine/learn.mjs）。
// 原版把整框发到服务端；这里只在本机比，交给模型的只有贴的那一段和改后的那一段。

/** 贴完多久开始读：原版 200 ms，给目标应用把粘贴落进框里的时间 */
const START_DELAY_MS = 200;
const POLL_MS = 1_000;
/** 多久没再改就结束。每改一次重新计时，和原版一样 */
const IDLE_MS = 15_000;
/** 不管还改不改，最长跟多久：一直开着的框（比如终端）不能让它永远跟下去 */
const LIMIT_MS = 120_000;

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
    const first = await readField({ mark: true });
    const skip = (why) => log.info("edit_track_skipped", { audio_id: audioId, why });
    if (!first) return skip("no_reply");
    if (first.error || first.blocked) return skip(first.error ?? `blocked_${first.blocked}`);
    if (first.secure) return skip("secure");
    if (!first.editable) return skip("not_editable");
    const value = first.value ?? "";
    // 贴进去的字在框里找不到（应用把它改了样、或者根本没贴进这个框）就没法比
    const at = value.lastIndexOf(inserted);
    if (at < 0) return skip("inserted_not_found");

    const around = { prefix: value.slice(0, at), suffix: value.slice(at + inserted.length) };
    const startedAt = now();
    let last = value;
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
        reason = "lost_focus";
        break;
      }
      if (!field.same) {
        reason = "switch_input_box";
        break;
      }
      const text = field.value ?? "";
      // 清空了：多半是发出去了。比的是清空之前最后一次读到的
      if (text === "") {
        reason = "clear_input_box";
        break;
      }
      if (text !== last) {
        last = text;
        changedAt = now();
      }
      if (field.enter > first.enter) {
        reason = "press_enter";
        break;
      }
      if (now() - changedAt >= IDLE_MS) {
        reason = "track_timeout";
        break;
      }
    }

    const edited = insertedNow(last, around);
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
