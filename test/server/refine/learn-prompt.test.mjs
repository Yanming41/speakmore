import assert from "node:assert/strict";
import { test } from "node:test";
import { wordsFromReply } from "../../../src/server/refine/learn-prompt.mjs";

test("回话里的词：去掉空的、修掉两头空白；裹着代码块也认", () => {
  assert.deepEqual(
    wordsFromReply('```json\n{"words":[{"term":" Pi agent ","heard":"派 agent"},{"term":""},{"heard":"x"}]}\n```'),
    [{ term: "Pi agent", heard: "派 agent" }],
  );
  assert.deepEqual(wordsFromReply('{"words":[]}'), []);
});

test("看不懂的回话抛错，不当成没有词", () => {
  assert.throws(() => wordsFromReply("好的"));
  assert.throws(() => wordsFromReply('{"terms":[]}'), /没有 words/);
});
