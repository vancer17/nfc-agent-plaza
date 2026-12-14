/** 检查 A1 草稿正文是否可编辑，并将模型返回的来源 ID 限制在本次选择内。 */
import { countGraphemes, DRAFT_MAX_LENGTH } from "./draft-text";
import { REVIEW_DRAFT_STYLE, type ReviewDraftModelOutput, type ReviewDraftResponse } from "./schema";

export { countGraphemes } from "./draft-text";

export interface ReviewDraftEvidence {
  requestId: string;
  selectedItemId: string | null;
  selectedTagIds: string[];
  customerNote?: string;
}

type ReviewDraftValidationResult =
  | { ok: true; value: ReviewDraftResponse }
  | { ok: false; reason: string };

/** 来源信息只用于界面展示，不能替换、补全或截断顾客看到的模型正文。 */
export function validateReviewDraft(
  output: ReviewDraftModelOutput,
  evidence: ReviewDraftEvidence,
): ReviewDraftValidationResult {
  const text = output.text.trim();
  if (!text || countGraphemes(text) > DRAFT_MAX_LENGTH) {
    return { ok: false, reason: `草稿长度必须在 1 到 ${DRAFT_MAX_LENGTH} 个字之间` };
  }

  return {
    ok: true,
    value: {
      kind: "review_draft",
      requestId: evidence.requestId,
      text,
      fallback: false,
      sourceItemId: output.sourceItemId === evidence.selectedItemId ? output.sourceItemId : null,
      sourceTagIds: evidence.selectedTagIds.filter((id) => output.sourceTagIds.includes(id)),
      usedCustomerNote: Boolean(evidence.customerNote?.trim()) && output.usedCustomerNote,
      style: REVIEW_DRAFT_STYLE.NATURAL,
    },
  };
}
