// 录音过程中每秒读一次屏幕上下文，整理时用最新读到的那份。照原版做（docs/06-context-capture-and-privacy.md：
// 录音过程中采集、经 replace_audio_context 发给服务端，后一份替换前一份）：
// 用户可能边说边翻页、切到别的聊天，开口那一刻的屏幕不一定是说完时的样子。
//
// 读得慢时（一次可能要几百毫秒）不叠着读：上一次还没回来，这一秒就跳过。
// 读不到（null）不替换：留着上一份能用的。被拦下（密码管理器、网银）不是 null，照样替换，不能拿旧的屏幕去用。

/** 多久读一次。原版 1 秒 */
export const POLL_MS = 1_000;
/**
 * 多久没收到录音就不读了。客户端取消录音时不告诉服务端（下一次开口才知道），不能一直读下去；
 * 录音每 3 秒送一段（renderer/bar/recorder.mjs 的 CHUNK_MS），隔 7 秒还没有就是不录了
 */
export const IDLE_MS = 7_000;

/**
 * @param {object} options
 * @param {(audioId: string) => Promise<object | null>} options.capture 读一次（server.mjs 的 captureContext）
 * @param {{ warn: Function }} options.log
 * @param {number} [options.intervalMs]
 * @param {number} [options.idleMs]
 * @param {() => number} [options.now]
 */
export function createContextPoller({ capture, log, intervalMs = POLL_MS, idleMs = IDLE_MS, now = Date.now }) {
  /** audio_id → { latest: Promise, reading: boolean, timer, seenAt } */
  const polls = new Map();

  /** 读一次；出错记一笔当成读不到，从不 reject */
  const read = (audioId) =>
    Promise.resolve()
      .then(() => capture(audioId))
      .catch((error) => {
        log.warn("context_failed", { audio_id: audioId, error: String(error?.message ?? error) });
        return null;
      });

  function stop(audioId) {
    const poll = polls.get(audioId);
    if (!poll) return null;
    clearInterval(poll.timer);
    polls.delete(audioId);
    return poll;
  }

  return {
    /** 开口了：马上读一次，之后每秒一次，直到 finish 或 drop */
    start(audioId) {
      stop(audioId);
      const first = read(audioId);
      const poll = { latest: first, reading: true, timer: null, seenAt: now() };
      first.then(() => {
        poll.reading = false;
      });
      poll.timer = setInterval(() => {
        // 好一会儿没收到录音了：多半是取消了。不读了，读过的留着，万一还是说完了照样用
        if (now() - poll.seenAt > idleMs) {
          clearInterval(poll.timer);
          return;
        }
        if (poll.reading) return;
        poll.reading = true;
        read(audioId).then((context) => {
          poll.reading = false;
          // 已经说完了（finish 拿走了）的就不再改
          if (context !== null && polls.get(audioId) === poll) poll.latest = Promise.resolve(context);
        });
      }, intervalMs);
      polls.set(audioId, poll);
    },

    /** 收到了一段录音：还在说，接着读 */
    alive(audioId) {
      const poll = polls.get(audioId);
      if (poll) poll.seenAt = now();
    },

    /**
     * 说完了：不再读，交出最新的那份。第一次还没读完就等它；之后正在读的那次不等，免得拖慢整理
     * @returns {Promise<object | null>}
     */
    finish(audioId) {
      return stop(audioId)?.latest ?? Promise.resolve(null);
    },

    /** 这次录音不要了（取消、没收到音频、连接断了） */
    drop(audioId) {
      stop(audioId);
    },

    /** 连接断了：全部停掉 */
    dropAll() {
      for (const audioId of [...polls.keys()]) stop(audioId);
    },
  };
}
