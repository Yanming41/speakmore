import assert from "node:assert/strict";
import { test } from "node:test";
import { createContextPoller } from "../../src/server/context-poller.mjs";

const quiet = { warn() {} };
/** 让排着的 then 都跑完 */
const settle = () => new Promise((resolve) => setImmediate(resolve));

/** 每读一次回下一份；读完了一直回最后一份 */
function capturing(replies) {
  const calls = [];
  const capture = async (audioId) => {
    calls.push(audioId);
    const reply = replies[Math.min(calls.length - 1, replies.length - 1)];
    if (reply instanceof Error) throw reply;
    return typeof reply === "function" ? reply() : reply;
  };
  return { calls, capture };
}

test("开口马上读一次，之后每秒一次；说完交出最新的那份", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const { calls, capture } = capturing([{ n: 1 }, { n: 2 }, { n: 3 }]);
  const poller = createContextPoller({ capture, log: quiet });
  poller.start("a1");
  await settle();
  assert.equal(calls.length, 1);
  t.mock.timers.tick(1_000);
  await settle();
  t.mock.timers.tick(1_000);
  await settle();
  assert.equal(calls.length, 3);
  assert.deepEqual(await poller.finish("a1"), { n: 3 });
  // 说完就不再读了
  t.mock.timers.tick(5_000);
  await settle();
  assert.equal(calls.length, 3);
});

test("读不到（null）、读出错都不替换，留着上一份；被拦下的照样替换", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const { capture } = capturing([{ n: 1 }, null, new Error("卡住了"), { blocked: "app" }]);
  const poller = createContextPoller({ capture, log: quiet });
  poller.start("a1");
  await settle();
  for (let i = 0; i < 2; i++) {
    t.mock.timers.tick(1_000);
    await settle();
  }
  assert.deepEqual(await poller.finish("a1"), { n: 1 });
  poller.start("a2");
  await settle();
  t.mock.timers.tick(1_000);
  await settle();
  assert.deepEqual(await poller.finish("a2"), { blocked: "app" });
});

test("上一次还没读完，这一秒跳过，不叠着读", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  let release;
  const slow = new Promise((resolve) => {
    release = resolve;
  });
  const { calls, capture } = capturing([{ n: 1 }, () => slow]);
  const poller = createContextPoller({ capture, log: quiet });
  poller.start("a1");
  await settle();
  for (let i = 0; i < 3; i++) {
    t.mock.timers.tick(1_000);
    await settle();
  }
  assert.equal(calls.length, 2);
  // 说完时正在读的那次不等
  assert.deepEqual(await poller.finish("a1"), { n: 1 });
  release({ n: 2 });
});

test("第一次还没读完就说完了：等第一次", async () => {
  let release;
  const poller = createContextPoller({
    capture: () =>
      new Promise((resolve) => {
        release = resolve;
      }),
    log: quiet,
  });
  poller.start("a1");
  const result = poller.finish("a1");
  await settle();
  release({ n: 1 });
  assert.deepEqual(await result, { n: 1 });
});

test("不要了的、没开始过的：finish 是 null，drop 之后不再读", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const { calls, capture } = capturing([{ n: 1 }]);
  const poller = createContextPoller({ capture, log: quiet });
  assert.equal(await poller.finish("nope"), null);
  poller.start("a1");
  poller.drop("a1");
  t.mock.timers.tick(3_000);
  await settle();
  assert.equal(calls.length, 1);
  assert.equal(await poller.finish("a1"), null);
});

test("好一会儿没收到录音（客户端取消了不说）就不读了；收到录音会续上", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  let clock = 0;
  const { calls, capture } = capturing([{ n: 1 }, { n: 2 }]);
  const poller = createContextPoller({ capture, log: quiet, idleMs: 7_000, now: () => clock });
  poller.start("a1");
  await settle();
  for (let i = 0; i < 12; i++) {
    clock += 1_000;
    if (i === 5) poller.alive("a1");
    t.mock.timers.tick(1_000);
    await settle();
  }
  // 第 6 秒收到过一段录音，之后到第 13 秒才算没录了；这 12 秒里只读到第 12 秒那次
  assert.equal(calls.length, 1 + 12);
  for (let i = 0; i < 5; i++) {
    clock += 1_000;
    t.mock.timers.tick(1_000);
    await settle();
  }
  assert.equal(calls.length, 1 + 13);
  assert.deepEqual(await poller.finish("a1"), { n: 2 });
});
