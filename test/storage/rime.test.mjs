import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { newTerms, parseDictWords, parseUserdb, pickWords, scanRime } from "../../src/storage/rime.mjs";

const USERDB = `# Rime user dictionary
#@/db_name\trime_ice
a \t啊\tc=11 d=0.04 t=3870
hou xun lian \t后训练\tc=2 d=0.1 t=3870
mei jie shang \t没接上\tc=1 d=0.1 t=3870
pi agent \tPi agent\tc=1 d=0.1 t=3870
shan diao \t删掉的\tc=-1 d=0.1 t=3870
`;

test("用户词库快照：每行取出词和上屏次数，跳过注释", () => {
  assert.deepEqual(parseUserdb(USERDB), [
    { term: "啊", commits: 11 },
    { term: "后训练", commits: 2 },
    { term: "没接上", commits: 1 },
    { term: "Pi agent", commits: 1 },
    { term: "删掉的", commits: -1 },
  ]);
});

test("原本的词库：文件头之后每行第一列", () => {
  const text = "# Rime dictionary\n---\nname: base\n...\n\n# 注释\n啊\ta\t10\n按钮\tan niu\t5\n";
  assert.deepEqual(parseDictWords(text), ["啊", "按钮"]);
});

test("挑词：原本词库里有的、删掉的、单字、只用过一次的纯汉字片段都不要；带字母的用过一次就要", () => {
  const known = new Set(["啊"]);
  assert.deepEqual(pickWords(parseUserdb(USERDB), known), ["后训练", "Pi agent"]);
  // 纯汉字太长的多半是句子片段
  assert.deepEqual(pickWords([{ term: "女儿那个人啊那个我", commits: 5 }], new Set()), []);
  // 英文按小写认原本的词库
  assert.deepEqual(pickWords([{ term: "Hello", commits: 3 }], new Set(["hello"])), []);
});

test("这次该加的：以前加过的（不分大小写）不再加，删掉的也就不会回来", () => {
  assert.deepEqual(newTerms(["后训练", "Pi agent", "SpeakMore"], ["pi AGENT", "后训练"]), ["SpeakMore"]);
});

let dir;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "speakmore-rime-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

test("整个扫一遍：读 sync 下的快照和各处的 *.dict.yaml", () => {
  mkdirSync(join(dir, "sync", "user-1"), { recursive: true });
  mkdirSync(join(dir, "cn_dicts"));
  writeFileSync(join(dir, "sync", "user-1", "rime_ice.userdb.txt"), USERDB);
  writeFileSync(join(dir, "cn_dicts", "base.dict.yaml"), "---\n...\n啊\ta\n后训练\thou xun lian\n");
  const result = scanRime(dir);
  assert.deepEqual(result.terms, ["Pi agent"]);
  assert.equal(result.snapshots, 1);
  assert.equal(result.userWords, 5);
  assert.ok(result.mtimeMs > 0);
});

test("没有鼠须管（没有 sync 目录）：什么都没有，不报错", () => {
  assert.deepEqual(scanRime(join(dir, "nope")), { terms: [], snapshots: 0, userWords: 0, mtimeMs: 0 });
});
