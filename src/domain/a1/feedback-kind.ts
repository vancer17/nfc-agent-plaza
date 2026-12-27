/** 新反馈显式记录顾客选择的提交方式。旧版本仅 3–5 星允许提交整理稿。 */
export type FeedbackKind = "original" | "assisted";

export function feedbackKind(row: { score: number; contentKind?: FeedbackKind }): FeedbackKind {
  return row.contentKind ?? (row.score < 3 ? "original" : "assisted");
}
