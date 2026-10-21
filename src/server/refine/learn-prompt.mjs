// 从用户的修改里学词：贴进去的是 A，用户改成了 B，哪些是"听错了的专有名词"，该进个人词典。
// 原版这一步在服务端（/user/traits 回 auto_add_dictionary），怎么判断的看不到（docs 91 的 Q26），这里自己设计：
// 交给同一个模型判断，只要改了写法的名词，不要改了意思、补了内容、改标点的。

export const LEARN_PROMPT = `你在帮一个语音输入法维护用户的个人词典。
输入法把用户说的话整理成文字贴进了输入框，用户随后手动改了这段文字。你会看到“输入法给的”和“用户改后的”两段。

找出用户改正的、输入法听错或写错的词：人名、产品名、项目名、代码标识符、术语、缩写这类专有名词，用户把它改成了正确的写法。

不算的情况（不要输出）：
- 用户改了意思、换了说法、删掉或补写了内容；
- 只改了标点、空格、换行；
- 常见词之间的替换（比如“明天”改成“后天”）。

只输出 JSON，格式：{"words":[{"term":"改后的正确写法","heard":"输入法原来写成的样子"}]}。没有就输出 {"words":[]}。`;

/** @param {{ inserted: string, edited: string }} edit */
export function learnRequest({ inserted, edited }) {
  return `输入法给的：\n${inserted}\n\n用户改后的：\n${edited}`;
}

/**
 * 模型的回话 → 词。看不懂的回话抛错（由调用方记日志），不当成"没有词"悄悄过去
 * @param {string | null | undefined} text
 * @returns {{ term: string, heard: string }[]}
 */
export function wordsFromReply(text) {
  const json = String(text ?? "").replace(/^```(?:json)?\s*|\s*```$/g, "");
  const data = JSON.parse(json);
  if (!Array.isArray(data?.words)) throw new Error(`学词的回话里没有 words：${json.slice(0, 200)}`);
  return data.words
    .filter((word) => typeof word?.term === "string" && word.term.trim())
    .map((word) => ({ term: word.term.trim(), heard: typeof word.heard === "string" ? word.heard.trim() : "" }));
}
