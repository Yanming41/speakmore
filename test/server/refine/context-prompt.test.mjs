import assert from "node:assert/strict";
import { test } from "node:test";
import { CONTEXT_RULE, formatContext } from "../../../src/server/refine/context-prompt.mjs";

test("没读到、读出错、被拦下时不给模型任何上下文", () => {
  assert.equal(formatContext(null), null);
  assert.equal(formatContext(undefined), null);
  assert.equal(formatContext({ error: "not_trusted" }), null);
  assert.equal(formatContext({ app: "1Password", blocked: "app" }), null);
  assert.equal(formatContext({}), null);
});

test("应用、窗口、网址、光标前后、选中、屏幕上的字都写进去，最后跟着规矩", () => {
  const text = formatContext({
    app: "Google Chrome",
    window_title: "Pi agent 文档",
    url: "https://example.com/pi",
    field: { role: "AXTextArea", before: "我在用", after: "写代码", selected: "旧的" },
    screen_text: "Pi agent\ntars-pilot",
  });
  assert.match(text, /^<屏幕上下文>\n应用：Google Chrome（窗口：Pi agent 文档）/);
  assert.match(text, /网址：https:\/\/example\.com\/pi/);
  assert.match(text, /输入框里光标前的文字：\n我在用/);
  assert.match(text, /输入框里光标后的文字：\n写代码/);
  assert.match(text, /选中的文字（用户的话可能是要替换它）：\n旧的/);
  assert.match(text, /窗口里看得见的文字：\nPi agent\ntars-pilot/);
  assert.ok(text.endsWith(`</屏幕上下文>\n${CONTEXT_RULE}`));
});

test("密码框只报类型，不报内容", () => {
  const text = formatContext({ app: "Safari", field: { role: "AXTextField", secure: true } });
  assert.equal(text, `<屏幕上下文>\n应用：Safari\n</屏幕上下文>\n${CONTEXT_RULE}`);
});
