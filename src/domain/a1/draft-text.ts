/** 到店评价草稿与顾客原话在输入、输出和编辑时共用的字素规则。 */
export const DRAFT_MAX_LENGTH = 200;
export const NOTE_MAX_LENGTH = 2000;

const graphemes = new Intl.Segmenter("zh-CN", { granularity: "grapheme" });

/** 将组合字符和由多个码点组成的表情各计为一个字。 */
export function countGraphemes(text: string): number {
  return Array.from(graphemes.segment(text)).length;
}

/** 截取编辑框输入，保留完整字素。 */
export function truncateGraphemes(text: string, max: number): string {
  let count = 0;
  for (const { index } of graphemes.segment(text)) {
    if (count >= max) return text.slice(0, index);
    count++;
  }
  return text;
}
