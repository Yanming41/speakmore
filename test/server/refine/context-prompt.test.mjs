import assert from "node:assert/strict";
import { test } from "node:test";
import {
  CONTEXT_RULE,
  DICTIONARY_RULE,
  formatContext,
  formatDictionary,
  formatHints,
  formatRecent,
  limitScreenText,
  RECENT_RULE,
} from "../../../src/server/refine/context-prompt.mjs";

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

test("词典：一行一个词，有听错的写在括号里；空词典不出这一段", () => {
  assert.equal(formatDictionary([]), null);
  assert.equal(formatDictionary(null), null);
  const text = formatDictionary([{ term: "Pi agent", heard: ["派 agent", "派 Agent"] }, { term: "tars-pilot" }]);
  assert.equal(
    text,
    `<个人词典>\nPi agent（常被听成：派 agent、派 Agent）\ntars-pilot\n</个人词典>\n${DICTIONARY_RULE}`,
  );
});

test("上下文被拦下时词典照样交给模型；两样都没有时是 null", () => {
  assert.equal(formatHints({ context: { blocked: "app" }, dictionary: [] }), null);
  assert.match(formatHints({ context: { blocked: "app" }, dictionary: [{ term: "Pi" }] }), /^<个人词典>/);
});

test("前几次听写：编上号、先说的在前，跟着规矩；没有时不出这一段", () => {
  assert.equal(formatRecent([]), null);
  assert.equal(formatRecent(null), null);
  assert.equal(
    formatRecent(["用 Pi agent 跑一下", "好"]),
    `<前几次听写>\n1. 用 Pi agent 跑一下\n2. 好\n</前几次听写>\n${RECENT_RULE}`,
  );
});

test("三样一起时按 屏幕、前几次听写、词典 排", () => {
  const text = formatHints({ context: { app: "Discord" }, recent: ["上一句"], dictionary: [{ term: "Pi" }] });
  const order = ["<屏幕上下文>", "<前几次听写>", "<个人词典>"].map((tag) => text.indexOf(tag));
  assert.deepEqual(
    [...order].sort((a, b) => a - b),
    order,
  );
  assert.ok(order[0] >= 0);
});

test("屏幕文字上限：留离输入框最近的前面那段；0 时整项拿掉；不超的原样", () => {
  const context = { app: "Discord", screen_text: "近的远的" };
  assert.deepEqual(limitScreenText(context, 2), { app: "Discord", screen_text: "近的" });
  assert.deepEqual(limitScreenText(context, 0), { app: "Discord" });
  assert.equal(limitScreenText(context, 3000), context);
  assert.equal(limitScreenText(null, 10), null);
});
