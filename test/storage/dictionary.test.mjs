import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { openDictionary, parseCsv } from "../../src/storage/dictionary.mjs";

let dir;
let file;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "speakmore-dictionary-"));
  file = join(dir, "data", "dictionary.json");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const at = () => new Date("2026-10-21T08:00:00.000Z");

test("没有文件时是空的；加了以后存进文件，新加的排前面", () => {
  const dictionary = openDictionary(file, { now: at });
  assert.deepEqual(dictionary.list(), []);
  assert.deepEqual(dictionary.add("Pi agent", { heard: ["派 agent"], source: "auto" }), { added: true });
  dictionary.add("tars-pilot", { source: "manual" });
  assert.deepEqual(
    dictionary.list().map((word) => word.term),
    ["tars-pilot", "Pi agent"],
  );
  const saved = JSON.parse(readFileSync(file, "utf8"));
  assert.equal(saved.version, 1);
  assert.deepEqual(saved.words[0], {
    term: "Pi agent",
    heard: ["派 agent"],
    source: "auto",
    createdAt: "2026-10-21T08:00:00.000Z",
  });
});

test("同一个词（不分大小写）不重复，听错的说法并进去；和词本身一样的说法不算", () => {
  const dictionary = openDictionary(file, { now: at });
  dictionary.add("Pi agent", { heard: ["派 agent"], source: "auto" });
  assert.deepEqual(dictionary.add("pi agent", { heard: ["派 Agent", "PI AGENT"], source: "manual" }), { added: false });
  const [word] = dictionary.list();
  assert.equal(word.source, "auto");
  assert.deepEqual(word.heard, ["派 agent", "派 Agent"]);
});

test("空词、太长的词不收", () => {
  const dictionary = openDictionary(file);
  assert.throws(() => dictionary.add("  ", { source: "manual" }), TypeError);
  assert.throws(() => dictionary.add("字".repeat(41), { source: "manual" }), RangeError);
});

test("删词不分大小写", () => {
  const dictionary = openDictionary(file);
  dictionary.add("Pi agent", { source: "manual" });
  assert.deepEqual(dictionary.remove("PI AGENT"), { removed: 1 });
  assert.deepEqual(dictionary.list(), []);
});

test("CSV 导入：跳过表头和空行，逗号后面是听错的说法；已有的并进去", () => {
  assert.deepEqual(parseCsv('term,heard\n"Pi agent",派 agent\n\ntars-pilot\n'), [
    { term: "Pi agent", heard: ["派 agent"] },
    { term: "tars-pilot", heard: [] },
  ]);
  const dictionary = openDictionary(file);
  dictionary.add("tars-pilot", { source: "auto" });
  assert.deepEqual(dictionary.importCsv("Pi agent,派 agent\ntars-pilot,塔斯\n"), { added: 1, merged: 1 });
});

test("交给模型的新加的优先，带上听错的说法", () => {
  const dictionary = openDictionary(file);
  dictionary.add("A", { source: "manual" });
  dictionary.add("B", { heard: ["比"], source: "auto" });
  assert.deepEqual(dictionary.forPrompt(), [
    { term: "B", heard: ["比"] },
    { term: "A", heard: [] },
  ]);
});

test("文件坏了时抛错，不当成空词典覆盖掉", () => {
  const dictionary = openDictionary(file);
  dictionary.add("A", { source: "manual" });
  writeFileSync(file, "{ 坏了");
  assert.throws(() => dictionary.list());
  assert.throws(() => dictionary.add("B", { source: "manual" }));
  assert.equal(readFileSync(file, "utf8"), "{ 坏了");
});

test("一次加一批（从鼠须管来的）：新加了几个、几个不像词跳过了；已经有的不动来路", () => {
  const dictionary = openDictionary(file);
  dictionary.add("Pi agent", { source: "manual" });
  assert.deepEqual(dictionary.addMany(["pi agent", "后训练", "  ", "后训练"], { source: "rime" }), {
    added: 1,
    skipped: 1,
  });
  assert.deepEqual(
    dictionary.list().map(({ term, source }) => ({ term, source })),
    [
      { term: "后训练", source: "rime" },
      { term: "Pi agent", source: "manual" },
    ],
  );
});
