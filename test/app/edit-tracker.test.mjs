import assert from "node:assert/strict";
import { test } from "node:test";
import { createEditTracker, insertedNow, notFoundShape } from "../../src/app/edit-tracker.mjs";

/**
 * 按顺序回放输入框的读数；时间只在 wait 里往前走，不真等。
 * reads 的第一项是贴完 200 ms 那次（mark），之后每秒一项；读完了就一直重复最后一项
 */
function harness(reads) {
  let clock = 0;
  let index = 0;
  const marks = [];
  const edits = [];
  const logs = [];
  let settle;
  const done = new Promise((resolve) => {
    settle = resolve;
  });
  const tracker = createEditTracker({
    readField: async ({ mark = false }) => {
      marks.push(mark);
      const read = reads[Math.min(index, reads.length - 1)];
      index += 1;
      return typeof read === "function" ? read() : read;
    },
    onEdited: (edit) => edits.push(edit),
    log: {
      info: (event, fields) => {
        logs.push({ event, ...fields });
        if (event === "edit_tracked" || event === "edit_track_skipped") settle();
      },
      warn: (event, fields) => logs.push({ event, ...fields }),
    },
    wait: async (ms) => {
      clock += ms;
    },
    now: () => clock,
  });
  return { tracker, marks, edits, logs, done, elapsed: () => clock };
}

const field = (value, extra = {}) => ({
  value,
  editable: true,
  same: true,
  enter: 0,
  bundle_id: "com.hnc.Discord",
  ...extra,
});

test("贴的那段被改了：停手 45 秒后结束，交出贴的和改后的", async () => {
  const h = harness([field("你好 派 agent 呢"), field("你好 派 agent 呢"), field("你好 Pi agent 呢")]);
  h.tracker.track({ audioId: "a1", inserted: "派 agent" });
  await h.done;
  assert.deepEqual(h.edits, [
    { audioId: "a1", inserted: "派 agent", edited: "Pi agent", reason: "track_timeout", app: "com.hnc.Discord" },
  ]);
  assert.equal(h.marks[0], true);
  // 第 2 轮（500 ms）改的，之后 45 秒没再改
  assert.equal(h.elapsed(), 200 + 500 + 45_000);
});

test("每改一次重新计时", async () => {
  const h = harness([field("ab"), field("aX"), field("aX"), field("aY")]);
  h.tracker.track({ audioId: "a1", inserted: "b" });
  await h.done;
  assert.equal(h.edits[0].edited, "Y");
  assert.equal(h.elapsed(), 200 + 750 + 45_000);
});

test("按了回车（发出去了、框被清空，即使残留后缀）就结束，并保留清空前改过的字", async () => {
  const h = harness([
    field("派 agent\ufeff\n"),
    field("Pi agent\ufeff\n", { enter: 1 }),
    field("\ufeff\n", { enter: 1 }),
  ]);
  h.tracker.track({ audioId: "a1", inserted: "派 agent" });
  await h.done;
  assert.equal(h.edits[0].edited, "Pi agent");
  assert.equal(h.edits[0].reason, "press_enter");
});

test("输入法按回车确认英文后输入框没清空：继续跟踪后续修改", async () => {
  const h = harness([
    field("先别麦"),
    field("先别windows", { enter: 1 }),
    field("先别windows", { enter: 1 }),
    field("先别windows", { enter: 1 }),
    field("先别windows", { enter: 1 }),
    field("先别windows", { enter: 1 }),
    field("先别windows", { enter: 1 }),
    field("先别windows再改mac", { enter: 1 }),
    field("先别windows再改mac", { enter: 2 }),
    field("", { enter: 2 }),
  ]);
  h.tracker.track({ audioId: "a1", inserted: "先别麦" });
  await h.done;
  assert.equal(h.edits[0].edited, "先别windows再改mac");
  assert.equal(h.edits[0].reason, "press_enter");
});

test("框被清空：比清空前最后一次读到的", async () => {
  const h = harness([field("派 agent"), field("Pi agent"), field("")]);
  h.tracker.track({ audioId: "a1", inserted: "派 agent" });
  await h.done;
  assert.equal(h.edits[0].edited, "Pi agent");
  assert.equal(h.edits[0].reason, "clear_input_box");
});

test("换了输入框就结束；没改过就不交", async () => {
  const h = harness([field("派 agent"), field("别处", { same: false })]);
  h.tracker.track({ audioId: "a1", inserted: "派 agent" });
  await h.done;
  assert.deepEqual(h.edits, []);
  assert.equal(h.logs.find((l) => l.event === "edit_tracked").reason, "switch_input_box");
});

test("贴的前后原有的字被动了，认不出贴的那段：不交", async () => {
  const h = harness([field("前 派 agent 后"), field("整段重写了")]);
  h.tracker.track({ audioId: "a1", inserted: "派 agent" });
  await h.done;
  assert.deepEqual(h.edits, []);
  assert.equal(h.logs.find((l) => l.event === "edit_tracked").found, false);
});

test("框不能编辑、是密码框、找不到贴的字、读不到：不跟", async () => {
  for (const [read, why] of [
    [field("派 agent", { editable: false }), "not_editable"],
    [{ secure: true, enter: 0 }, "secure"],
    [field("别的字"), "inserted_not_found"],
    [{ error: "no_focused_element", enter: 0 }, "no_focused_element"],
    [null, "no_reply"],
  ]) {
    const h = harness([read]);
    h.tracker.track({ audioId: "a1", inserted: "派 agent" });
    await h.done;
    assert.deepEqual(h.edits, []);
    assert.equal(h.logs.find((l) => l.event === "edit_track_skipped").why, why);
  }
});

test("又开始听写了：正在跟的那次在下一次读之前收掉，已经改了的照样交", async () => {
  let tracker;
  const h = harness([
    field("派 agent"),
    () => {
      tracker.stop();
      return field("Pi agent");
    },
  ]);
  tracker = h.tracker;
  h.tracker.track({ audioId: "a1", inserted: "派 agent" });
  await h.done;
  assert.equal(h.edits[0].edited, "Pi agent");
  assert.equal(h.edits[0].reason, "new_dictation");
});

test("又开始听写了：如果刚好清空前没来得及再读，仍取上一次快照", async () => {
  const h = harness([field("派 agent"), field("Pi agent"), field("")]);
  h.tracker.track({ audioId: "a1", inserted: "派 agent" });
  await h.done;
  assert.equal(h.edits[0].edited, "Pi agent");
  assert.equal(h.edits[0].reason, "clear_input_box");
});

test("贴的那段现在是什么：前后两截都还在原处才认得出", () => {
  assert.equal(insertedNow("前X后", { prefix: "前", suffix: "后" }), "X");
  assert.equal(insertedNow("前后", { prefix: "前", suffix: "后" }), "");
  assert.equal(insertedNow("后", { prefix: "前", suffix: "后" }), null);
  assert.equal(insertedNow("前X", { prefix: "前", suffix: "后" }), null);
});

test("贴完一开始框里还没有贴的字，过一会儿落进来了：照样跟，记一笔来得晚", async () => {
  const h = harness([
    field("前 "),
    field("前 "),
    field("前 派 agent"),
    field("前 Pi agent"),
    field("前 Pi agent", { enter: 1 }),
  ]);
  h.tracker.track({ audioId: "a1", inserted: "派 agent" });
  await h.done;
  assert.deepEqual(h.marks.slice(0, 3), [true, true, true]);
  assert.deepEqual(
    h.logs.find((l) => l.event === "edit_track_found_late"),
    {
      event: "edit_track_found_late",
      audio_id: "a1",
      attempts: 3,
      ms: 800,
    },
  );
  assert.equal(h.edits[0].edited, "Pi agent");
});

test("1.5 秒内一直找不到：放弃，日志只记长度和样子", async () => {
  const h = harness([field("派  agent 后")]);
  h.tracker.track({ audioId: "a1", inserted: "派 agent" });
  await h.done;
  const skipped = h.logs.find((l) => l.event === "edit_track_skipped");
  assert.equal(skipped.why, "inserted_not_found");
  assert.equal(skipped.attempts, 5);
  assert.equal(skipped.ms, 1400);
  assert.equal(skipped.found_ignoring_space, true);
  assert.ok(!JSON.stringify(skipped).includes("agent"));
});

test("找不到时的样子：去掉空白找得到、只找得到开头", () => {
  assert.deepEqual(notFoundShape("今天 开会", "今天开会"), {
    field_chars: 5,
    inserted_chars: 4,
    found_ignoring_space: true,
    found_head: true,
  });
  assert.equal(notFoundShape("别的字", "今天开会").found_head, false);
});
