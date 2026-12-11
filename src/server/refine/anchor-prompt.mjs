// 底稿纠错：本机的逐字转写模型（SenseVoice，只听声音、不看上下文）先出一份底稿，
// 再把录音、底稿和屏幕上下文一起交给大模型，让它只回一份"把底稿里哪几处改成什么"的清单，代码按清单替换。
// 为什么不让大模型直接写成品：给它的上下文一多，它会把屏幕上、前几次听写里的字当成用户说的写进去。
// 改成"只能在底稿上改词"以后，它没法凭空加一句话；每处改动都列得出来，上屏后告诉用户改了什么。
//
// 两档（设置里的 anchor）：
//   fix        只纠错：专有名词、术语、同音错字
//   fix_clean  纠错 + 删口头禅：另外可以删掉填充词和口吃重复（to 为空字符串），仍然不能新增内容

const COMMON_RULES = `你是语音输入法的纠错员。给你一段录音、语音识别模型听写出的底稿，可能还有屏幕上下文和用户的个人词典。
底稿基本可信，它只听声音、不会编内容；你的工作是找出底稿里**听错的词**并改正：
- 专有名词、人名、产品名、术语、代码标识符的写法（参考屏幕上下文和个人词典，以录音里实际说的为准）
- 明显的同音、近音错字
- 中英混说时被写成汉字的英文词，改回英文

对照录音判断原话。屏幕上出现过的词，只有录音里确实说了才能用；录音里没说的，不能加进底稿。
不改语序，不润色，不补标点以外的内容，不翻译。`;

const FIX_ONLY = `只改听错的词，口头禅、重复照原样留着。`;

const FIX_AND_CLEAN = `另外可以删掉口头禅和填充词（嗯、呃、啊、那个、就是说、然后呢这类没有意思的词）以及口吃式的重复（"要要做"里多出的"要"）：
删除就把 to 写成空字符串。只能删或改，不能加新的句子。`;

const OUTPUT_RULES = `只输出一个 JSON 对象，不要别的文字：
{"edits":[{"from":"底稿里一字不差的一段","to":"改成的样子","why":"一句话原因"}]}
- from 必须是底稿里原样出现的片段，尽量短，只包含要改的词；同一个片段在底稿里出现多次时，带上前后一两个字让它只出现一次
- 每处改动一条；没有要改的就输出 {"edits":[]}`;

/** @param {boolean} clean 是不是"纠错 + 删口头禅"那一档 */
export const anchorSystemPrompt = (clean) =>
  [COMMON_RULES, clean ? FIX_AND_CLEAN : FIX_ONLY, OUTPUT_RULES].join("\n\n");

/** 跟在录音（或纯文本）后面的那句话：底稿放这里 */
export const anchorRequest = (draft, { textOnly = false, clean = true } = {}) => {
  if (textOnly && clean) {
    return `<底稿>\n${draft}\n</底稿>\n结合个人词典和屏幕上下文，找出底稿里同音/近音错词、英文专有名词或可清理的口头禅并改正，补全合适标点，只输出 JSON。`;
  }
  if (textOnly) {
    return `<底稿>\n${draft}\n</底稿>\n结合个人词典和屏幕上下文，只找出底稿里同音/近音错词和英文专有名词并改正；保留所有口语语气词（如那个、嗯、就是、然后、吧）与原话节奏，只输出 JSON。`;
  }
  return `<底稿>\n${draft}\n</底稿>\n对照上面的录音，列出底稿里要改的地方，只输出 JSON。`;
};

/**
 * 模型回的清单。包在 ```json 里、前后多了话都认；认不出来抛错，由调用方退回底稿
 * @returns {{ from: string, to: string, why: string }[]}
 */
export function parseEdits(output) {
  const text = String(output ?? "");
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end < start) throw new Error("纠错清单不是 JSON");
  const parsed = JSON.parse(text.slice(start, end + 1));
  if (!Array.isArray(parsed?.edits)) throw new Error("纠错清单里没有 edits");
  return parsed.edits
    .filter((edit) => edit && typeof edit.from === "string" && typeof edit.to === "string")
    .map((edit) => ({ from: edit.from, to: edit.to, why: typeof edit.why === "string" ? edit.why : "" }));
}

/**
 * 一处改动最多能比原来长多少：换写法（派 → Pi，紫电路 → 子电路）不会长出很多，
 * 长出一大截的多半是在补录音里没说的话
 */
const maxGrowth = (from) => from.length * 2 + 8;

/**
 * 按清单改底稿。每条都要能在底稿里找到原文、和别的改动不重叠，否则丢掉（记进 rejected）。
 * 只纠错那一档里 to 不能是空的（不能删字）
 * @param {string} draft
 * @param {{ from: string, to: string, why?: string }[]} edits
 * @param {{ clean: boolean }} options
 * @returns {{ text: string, applied: { from: string, to: string, why: string }[], rejected: number }}
 */
export function applyEdits(draft, edits, { clean }) {
  const taken = [];
  let rejected = 0;
  for (const edit of edits) {
    const usable =
      edit.from !== "" &&
      edit.from !== edit.to &&
      edit.to.length <= maxGrowth(edit.from) &&
      (clean || edit.to.trim() !== "");
    if (!usable) {
      rejected += 1;
      continue;
    }
    // 找第一处还没被别的改动占掉的位置
    let at = draft.indexOf(edit.from);
    while (at >= 0 && taken.some((t) => at < t.end && t.at < at + edit.from.length)) {
      at = draft.indexOf(edit.from, at + 1);
    }
    if (at < 0) {
      rejected += 1;
      continue;
    }
    taken.push({ at, end: at + edit.from.length, edit });
  }
  taken.sort((a, b) => a.at - b.at);
  let text = "";
  let cursor = 0;
  for (const { at, end, edit } of taken) {
    text += draft.slice(cursor, at) + edit.to;
    cursor = end;
  }
  text += draft.slice(cursor);
  return {
    // 删字后可能留下连着的两个空格或标点前的空格
    text: text
      .replace(/ {2,}/g, " ")
      .replace(/ +([，。！？、；：,.!?])/g, "$1")
      .trim(),
    applied: taken.map(({ edit }) => ({ from: edit.from, to: edit.to, why: edit.why ?? "" })),
    rejected,
  };
}
