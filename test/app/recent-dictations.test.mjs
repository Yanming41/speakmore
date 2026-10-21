import assert from "node:assert/strict";
import { test } from "node:test";
import { createRecentDictations } from "../../src/app/recent-dictations.mjs";

test("最多留 3 条，先说的在前；空的不记", () => {
  const recent = createRecentDictations({ now: () => 0 });
  for (const text of ["一", "二", "  ", "三", "四"]) recent.add({ audioId: text, text });
  assert.deepEqual(recent.list(), ["二", "三", "四"]);
});

test("超过 10 分钟的不算连着说", () => {
  let clock = 0;
  const recent = createRecentDictations({ now: () => clock });
  recent.add({ audioId: "a", text: "早的" });
  clock = 9 * 60_000;
  recent.add({ audioId: "b", text: "近的" });
  clock = 10 * 60_000 + 1;
  assert.deepEqual(recent.list(), ["近的"]);
});

test("贴进去后改过：记成改后的；只改了其中一段时只换那段", () => {
  const recent = createRecentDictations({ now: () => 0 });
  recent.add({ audioId: "a", text: "用派 agent 跑一下" });
  recent.add({ audioId: "b", text: "派 agent 好用" });
  recent.edited({ audioId: "a", inserted: "用派 agent 跑一下", edited: "用 Pi agent 跑一下" });
  recent.edited({ audioId: "b", inserted: "派 agent", edited: "Pi agent" });
  recent.edited({ audioId: "nope", inserted: "x", edited: "y" });
  assert.deepEqual(recent.list(), ["用 Pi agent 跑一下", "Pi agent 好用"]);
});
