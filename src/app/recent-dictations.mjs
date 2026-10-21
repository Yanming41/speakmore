// 最近几次听写的成品，下一次听写时交给模型当参考（server/refine/context-prompt.mjs 的 formatRecent）。
// 语音输入多半是连着说的：上一句提过的人名、项目名，这一句多半还会说；屏幕上不一定看得到
// （输入框发完就清空了，终端、游戏里读不到字）。原版没有这一项，是 SpeakMore 自己加的。
//
// 记的是用户最后留下的版本：贴进去后改过的（修改跟踪读到的，app/edit-tracker.mjs），就换成改后的，
// 用户纠正过的写法下一句就会沿用。只放在内存里：只要最近 10 分钟的，重启丢了也无所谓。

/** 多久以前的就不算"连着说"了 */
export const RECENT_WINDOW_MS = 10 * 60_000;
/** 最多带几条 */
export const RECENT_MAX = 3;

/**
 * @param {{ now?: () => number, windowMs?: number, max?: number }} [options]
 */
export function createRecentDictations({ now = Date.now, windowMs = RECENT_WINDOW_MS, max = RECENT_MAX } = {}) {
  /** 先说的在前：{ audioId, text, at } */
  let entries = [];

  const fresh = () => entries.filter((entry) => now() - entry.at <= windowMs);

  return {
    /** 一次听写的成品贴出去了 */
    add({ audioId, text }) {
      if (!text?.trim()) return;
      entries = [...fresh(), { audioId, text, at: now() }].slice(-max);
    },

    /** 用户把贴进去的那段改了（edit-tracker.mjs 的 onEdited）：记成改后的 */
    edited({ audioId, inserted, edited }) {
      const entry = entries.find((item) => item.audioId === audioId);
      if (!entry || !edited?.trim()) return;
      // 贴进去的就是整段成品；万一不是（收尾时改过空白之类），只换掉那一段
      entry.text = entry.text === inserted ? edited : entry.text.replace(inserted, edited);
    },

    /** 交给模型的：最近 10 分钟内的，最多 3 条，先说的在前 */
    list() {
      return fresh().map(({ text }) => text);
    },
  };
}
