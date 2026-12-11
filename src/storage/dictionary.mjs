import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

// 个人词典：听写时交给模型认词（server/refine/context-prompt.mjs 的 formatDictionary）。
// 词有三个来路：用户在词典页自己加的（manual），从贴字后的修改里学到的（auto，app/edit-tracker.mjs），
// 和从鼠须管的用户词库里挑的（rime，storage/rime.mjs）。
// 原版的词典在服务端（/user/dictionary/*），这里放在本机一个 JSON 文件里，词不多，整个读写就够。
//
//   { "version": 1, "words": [{ "term": "Pi agent", "heard": ["派 agent"], "source": "auto", "createdAt": "…" }] }

/** 一个词最长多少字。再长就不是"词"了，多半是整句改写 */
export const TERM_MAX = 40;
/** 交给模型的最多多少个。词典再大，提示词也不能跟着无限长 */
export const PROMPT_WORDS = 200;

const sameTerm = (a, b) => a.toLocaleLowerCase() === b.toLocaleLowerCase();

/** 词典导入：一行一个词；逗号后面跟的是它常被听成的样子（可以没有）。第一行是表头 term 时跳过 */
export function parseCsv(text) {
  const rows = [];
  for (const line of text.split(/\r?\n/)) {
    const [term, ...heard] = line.split(",").map((cell) => cell.trim().replace(/^"(.*)"$/, "$1"));
    if (!term || (rows.length === 0 && /^term$/i.test(term))) continue;
    rows.push({ term, heard: heard.filter(Boolean) });
  }
  return rows;
}

/**
 * @param {string} file paths.mjs 的 dictionaryFile
 * @param {{ now?: () => Date }} [options]
 */
export function openDictionary(file, { now = () => new Date() } = {}) {
  /** 文件坏了时抛错，不当成空词典：当成空的再写一次，用户的词就没了 */
  const read = () => {
    if (!existsSync(file)) return [];
    const data = JSON.parse(readFileSync(file, "utf8"));
    if (!Array.isArray(data?.words)) throw new Error(`词典文件格式不对：${file}`);
    return data.words;
  };
  /** 先写临时文件再换名：写到一半断电也不会留下半个文件 */
  const write = (words) => {
    mkdirSync(dirname(file), { recursive: true });
    const temp = `${file}.tmp`;
    writeFileSync(temp, `${JSON.stringify({ version: 1, words }, null, 2)}\n`);
    renameSync(temp, file);
  };
  const check = (term) => {
    if (typeof term !== "string" || term.trim() === "") throw new TypeError("词是空的");
    if (term.trim().length > TERM_MAX) throw new RangeError(`词太长了（最多 ${TERM_MAX} 个字）`);
    return term.trim();
  };

  /**
   * 加一个词。已经有了（不分大小写）就把新的"听成"并进去，来路以先有的为准
   * @returns {{ added: boolean }} added：是新词
   */
  function addTo(words, rawTerm, { heard = [], source }) {
    const term = check(rawTerm);
    const misheard = heard.map((h) => h.trim()).filter((h) => h && !sameTerm(h, term));
    const existing = words.find((word) => sameTerm(word.term, term));
    if (existing) {
      existing.heard = [...new Set([...(existing.heard ?? []), ...misheard])];
      return { added: false };
    }
    words.push({ term, heard: [...new Set(misheard)], source, createdAt: now().toISOString() });
    return { added: true };
  }

  return {
    /** 新加的在前 */
    list() {
      return read().toReversed();
    },
    /**
     * @param {string} term
     * @param {{ heard?: string[], source: "manual" | "auto" }} options
     */
    add(term, options) {
      const words = read();
      const result = addTo(words, term, options);
      write(words);
      return result;
    },
    /**
     * 一次加一批（从鼠须管来的，storage/rime.mjs）。空的、太长的跳过，报个数
     * @param {string[]} terms
     * @param {{ source: string }} options
     * @returns {{ added: number, skipped: number }}
     */
    addMany(terms, { source }) {
      const words = read();
      let added = 0;
      let skipped = 0;
      for (const term of terms) {
        if (typeof term !== "string" || term.trim() === "" || term.trim().length > TERM_MAX) {
          skipped += 1;
          continue;
        }
        if (addTo(words, term, { source }).added) added += 1;
      }
      if (added > 0) write(words);
      return { added, skipped };
    },
    remove(term) {
      const words = read();
      const kept = words.filter((word) => !sameTerm(word.term, term));
      write(kept);
      return { removed: words.length - kept.length };
    },
    /** @returns {{ added: number, merged: number }} */
    importCsv(text) {
      const words = read();
      let added = 0;
      let merged = 0;
      for (const row of parseCsv(text)) {
        if (addTo(words, row.term, { heard: row.heard, source: "manual" }).added) added += 1;
        else merged += 1;
      }
      write(words);
      return { added, merged };
    },
    /** 交给模型的那些：新加的优先，最多 PROMPT_WORDS 个 */
    forPrompt() {
      return read()
        .toReversed()
        .slice(0, PROMPT_WORDS)
        .map(({ term, heard }) => ({ term, heard: heard ?? [] }));
    },
    /** 把远端合并后的词典并入本机（只增新词或补充听错列表，不删本地词） */
    mergeSynced(remoteWords) {
      if (!Array.isArray(remoteWords)) return { added: 0, updated: 0 };
      const words = read();
      let added = 0;
      let updated = 0;
      for (const entry of remoteWords) {
        if (!entry || typeof entry.term !== "string") continue;
        const term = entry.term.trim();
        if (!term || term.length > TERM_MAX) continue;
        const heard = Array.isArray(entry.heard) ? entry.heard.map((h) => String(h).trim()).filter(Boolean) : [];
        const existing = words.find((w) => sameTerm(w.term, term));
        if (existing) {
          const before = existing.heard?.length ?? 0;
          const merged = [...new Set([...(existing.heard ?? []), ...heard.filter((h) => !sameTerm(h, term))])];
          if (merged.length > before) {
            existing.heard = merged;
            updated += 1;
          }
        } else {
          words.push({
            term,
            heard: [...new Set(heard.filter((h) => !sameTerm(h, term)))],
            source: typeof entry.source === "string" ? entry.source : "sync",
            createdAt: typeof entry.createdAt === "string" ? entry.createdAt : now().toISOString(),
          });
          added += 1;
        }
      }
      if (added > 0 || updated > 0) write(words);
      return { added, updated };
    },
  };
}
