import assert from "node:assert/strict";
import { test } from "node:test";
import {
  anchorRequest,
  anchorSystemPrompt,
  applyEdits,
  parseEdits,
} from "../../../src/server/refine/anchor-prompt.mjs";

test("清单：包在代码块里、前后有话都认；字段不对的条目丢掉；认不出时抛错", () => {
  const output = '好的：\n```json\n{"edits":[{"from":"派","to":"Pi","why":"屏幕上有"},{"from":1}]}\n```';
  assert.deepEqual(parseEdits(output), [{ from: "派", to: "Pi", why: "屏幕上有" }]);
  assert.deepEqual(parseEdits('{"edits":[]}'), []);
  assert.throws(() => parseEdits("没有改动"), /不是 JSON/);
  assert.throws(() => parseEdits('{"changes":[]}'), /没有 edits/);
});

test("按清单改：找得到原文的才改，按在底稿里的位置拼回去", () => {
  const result = applyEdits(
    "用派 agent 跑一下紫电路",
    [
      { from: "紫电路", to: "子电路", why: "词典" },
      { from: "派 agent", to: "Pi agent", why: "屏幕" },
      { from: "不存在", to: "x" },
    ],
    { clean: false },
  );
  assert.equal(result.text, "用Pi agent 跑一下子电路");
  assert.deepEqual(
    result.applied.map((e) => e.to),
    ["Pi agent", "子电路"],
  );
  assert.equal(result.rejected, 1);
});

test("只纠错那一档不能删字；长出一大截的改动丢掉（多半是在补没说的话）", () => {
  const draft = "嗯我们开会";
  assert.equal(applyEdits(draft, [{ from: "嗯", to: "" }], { clean: false }).text, draft);
  const grown = applyEdits(draft, [{ from: "开会", to: "开会，然后把上周的报告也一起过一遍吧" }], { clean: false });
  assert.equal(grown.text, draft);
  assert.equal(grown.rejected, 1);
});

test("纠错 + 删口头禅：可以删，删完收拾多出来的空格", () => {
  const result = applyEdits(
    "嗯 我们 那个 开会",
    [
      { from: "嗯", to: "" },
      { from: "那个 ", to: "" },
    ],
    { clean: true },
  );
  assert.equal(result.text, "我们 开会");
});

test("同一个片段出现两次：第二条改动落到下一处，不和第一条重叠", () => {
  const result = applyEdits(
    "派和派",
    [
      { from: "派", to: "Pi" },
      { from: "派", to: "Pi" },
    ],
    { clean: false },
  );
  assert.equal(result.text, "Pi和Pi");
});

test("提示词：两档不一样，底稿放在录音后面那句话里", () => {
  assert.notEqual(anchorSystemPrompt(true), anchorSystemPrompt(false));
  assert.match(anchorSystemPrompt(true), /空字符串/);
  assert.match(anchorRequest("底稿内容"), /<底稿>\n底稿内容\n<\/底稿>/);
});
