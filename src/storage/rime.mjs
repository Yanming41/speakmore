import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { TERM_MAX } from "./dictionary.mjs";

// 从鼠须管（Rime）的用户词库里挑词，加进个人词典（dictionary.mjs，来路记成 rime）。
// 打字时自己组出来、输入法原本的词库里没有的词，多半是专有名词、行话，正是语音最容易认错的。
//
// 读的是 Rime "同步用户数据"写出的快照：<Rime 目录>/sync/<用户 id>/<方案>.userdb.txt，一行一个词：
//   编码 \t 词 \t c=上屏次数 d=… t=…
// 正在用的用户词库是 LevelDB（<方案>.userdb/），鼠须管开着时锁着，不碰它。
// 输入法原本的词库是 Rime 目录、cn_dicts/、en_dicts/ 里的 *.dict.yaml，"..." 之后一行一个词。

/** 只上屏过一次的、纯汉字的，多半是整句里顺手组出来的片段（"没接上""弹出来了"），不要 */
const MIN_COMMITS = 2;
/** 纯汉字超过这么多字的也多半是句子片段 */
const MAX_HAN = 6;

/**
 * 用户词库快照里的词
 * @param {string} text <方案>.userdb.txt 的内容
 * @returns {{ term: string, commits: number }[]}
 */
export function parseUserdb(text) {
  const words = [];
  for (const line of text.split(/\r?\n/)) {
    if (line === "" || line.startsWith("#")) continue;
    const [, term, meta = ""] = line.split("\t");
    if (!term) continue;
    // c 是上屏次数；删掉的词 c 是负的
    const commits = Number(/(?:^|\s)c=(-?\d+)/.exec(meta)?.[1] ?? 0);
    words.push({ term: term.trim(), commits });
  }
  return words;
}

/**
 * 一个 *.dict.yaml 里收的词：文件头（到 "..." 那一行为止）之后，每行第一列
 * @param {string} text
 * @returns {string[]}
 */
export function parseDictWords(text) {
  const header = text.search(/^\.\.\.\s*$/m);
  const body = header < 0 ? text : text.slice(header);
  const words = [];
  for (const line of body.split(/\r?\n/)) {
    if (line === "" || line.startsWith("#") || line.startsWith("...")) continue;
    const term = line.split("\t")[0].trim();
    if (term) words.push(term);
  }
  return words;
}

/**
 * 挑出值得交给语音模型的词：输入法原本的词库里没有，而且像个"词"
 * @param {{ term: string, commits: number }[]} userWords
 * @param {Set<string>} known 输入法原本的词库（英文按小写）
 * @returns {string[]}
 */
export function pickWords(userWords, known) {
  const picked = new Set();
  for (const { term, commits } of userWords) {
    if (commits < 1 || term.length < 2 || term.length > TERM_MAX) continue;
    if (known.has(term) || known.has(term.toLowerCase())) continue;
    // 带字母或数字的（"Pi agent""3D打印"）上屏一次也算；纯汉字的要用过几次、而且不长
    const pureHan = /^\p{Script=Han}+$/u.test(term);
    if (pureHan && (commits < MIN_COMMITS || term.length > MAX_HAN)) continue;
    picked.add(term);
  }
  return [...picked];
}

/**
 * 最新的那份用户词库快照（有几个方案时每个都算）
 * @param {string} rimeDir
 * @returns {{ files: string[], mtimeMs: number }} 没有快照时 files 是空的
 */
export function findSnapshots(rimeDir) {
  const syncDir = join(rimeDir, "sync");
  let users;
  try {
    users = readdirSync(syncDir);
  } catch (error) {
    if (error.code === "ENOENT") return { files: [], mtimeMs: 0 };
    throw error;
  }
  const files = [];
  let mtimeMs = 0;
  for (const user of users) {
    const dir = join(syncDir, user);
    if (!statSync(dir).isDirectory()) continue;
    for (const name of readdirSync(dir)) {
      if (!name.endsWith(".userdb.txt")) continue;
      const file = join(dir, name);
      files.push(file);
      mtimeMs = Math.max(mtimeMs, statSync(file).mtimeMs);
    }
  }
  return { files, mtimeMs };
}

/** 输入法原本的词库：Rime 目录和 cn_dicts/、en_dicts/ 里所有的 *.dict.yaml */
function knownWords(rimeDir) {
  const known = new Set();
  for (const dir of [rimeDir, join(rimeDir, "cn_dicts"), join(rimeDir, "en_dicts")]) {
    let names;
    try {
      names = readdirSync(dir);
    } catch (error) {
      if (error.code === "ENOENT") continue;
      throw error;
    }
    for (const name of names) {
      if (!name.endsWith(".dict.yaml")) continue;
      for (const word of parseDictWords(readFileSync(join(dir, name), "utf8"))) {
        known.add(word);
        known.add(word.toLowerCase());
      }
    }
  }
  return known;
}

/**
 * 整个扫一遍：读快照、读原本的词库、挑词。原本的词库有几百万词，要几秒，放在 worker 里跑（rime-worker.mjs）
 * @param {string} rimeDir
 * @returns {{ terms: string[], snapshots: number, userWords: number, mtimeMs: number }}
 */
export function scanRime(rimeDir) {
  const { files, mtimeMs } = findSnapshots(rimeDir);
  if (files.length === 0) return { terms: [], snapshots: 0, userWords: 0, mtimeMs: 0 };
  const userWords = files.flatMap((file) => parseUserdb(readFileSync(file, "utf8")));
  return {
    terms: pickWords(userWords, knownWords(rimeDir)),
    snapshots: files.length,
    userWords: userWords.length,
    mtimeMs,
  };
}

/**
 * 这次该加进词典的：挑出来的词里，上次没加过的。上次加过、后来被用户在词典页删掉的不再加回去
 * @param {string[]} terms 这次挑出来的
 * @param {string[]} imported 以前加过的（存在 rimeStateFile 里）
 */
export function newTerms(terms, imported) {
  const seen = new Set(imported.map((term) => term.toLocaleLowerCase()));
  return terms.filter((term) => !seen.has(term.toLocaleLowerCase()));
}
