/** A1 模型响应、素材来源和前端输入输出的边界。 */
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { ReviewDraftRequestSchema, ReviewDraftModelOutputSchema, ReviewDraftResponseSchema, type ReviewDraftModelOutput } from "./schema";
import { countGraphemes, truncateGraphemes, DRAFT_MAX_LENGTH } from "./draft-text";
import { validateReviewDraft, type ReviewDraftEvidence } from "./validation";

const evidence: ReviewDraftEvidence = {
  requestId: "e2daf057-fb58-47f0-adc8-e9b9a95a463e",
  selectedItemId: "beef_noodle",
  selectedTagIds: ["restaurant_wait_time", "restaurant_food_freshness"],
};

/** 构造模型交付的一篇完整草稿。 */
function validOutput(): ReviewDraftModelOutput {
  return {
    text: "等位没多久，碗里的配菜吃着也新鲜。",
    sourceItemId: evidence.selectedItemId,
    sourceTagIds: evidence.selectedTagIds,
    usedCustomerNote: false,
  };
}

describe("A1 草稿业务校验", () => {
  it("保留模型正文并合并重复的来源标识", () => {
    const output = validOutput();
    const result = validateReviewDraft({ ...output, sourceTagIds: [...output.sourceTagIds, output.sourceTagIds[0]] }, evidence);
    expect(result).toMatchObject({ ok: true, value: {
      ...output, sourceTagIds: evidence.selectedTagIds, kind: "review_draft",
      requestId: evidence.requestId, fallback: false, style: "natural",
    } });
    if (result.ok) expect(ReviewDraftResponseSchema.safeParse(result.value).success).toBe(true);
  });

  it("清理未提交的来源标识，保留正文和有效来源", () => {
    const output = validOutput();
    const result = validateReviewDraft({
      ...output, sourceItemId: "other", usedCustomerNote: true,
      sourceTagIds: ["other-tag", evidence.selectedTagIds[0]],
    }, evidence);
    expect(result).toMatchObject({ ok: true, value: {
      text: output.text, sourceItemId: null, usedCustomerNote: false,
      sourceTagIds: [evidence.selectedTagIds[0]],
    } });
  });

  it("允许模型只采用顾客原话的意思，包括与标签相反的意见", () => {
    const customerNote = "等了好一阵，也没觉得特别新鲜。";
    const output = {
      text: "等得比我想的久，新鲜度我也觉得一般。", sourceTagIds: [], sourceItemId: null, usedCustomerNote: true,
    };
    expect(validateReviewDraft(output, { ...evidence, customerNote })).toMatchObject({ ok: true, value: output });
  });

  it("顾客原话中的普通否定和主观词汇不按文风词表筛除", () => {
    const customerNote = "我其实不太吃得惯这碗面，谈不上好评，有点可惜。";
    const output = { ...validOutput(), text: customerNote, usedCustomerNote: true };
    expect(validateReviewDraft(output, { ...evidence, customerNote })).toMatchObject({ ok: true, value: output });
  });

  it("拒绝空白或超长正文，字素边界包含组合表情", () => {
    const output = validOutput();
    expect(validateReviewDraft({ ...output, text: "  " }, evidence).ok).toBe(false);
    const emoji = "👩🏽‍💻";
    output.text += emoji.repeat(DRAFT_MAX_LENGTH - countGraphemes(output.text));
    expect(validateReviewDraft(output, evidence)).toMatchObject({ ok: true, value: { text: output.text } });
    const overlong = output.text + emoji;
    expect(validateReviewDraft({ ...output, text: overlong }, evidence).ok).toBe(false);
    expect(truncateGraphemes(overlong, DRAFT_MAX_LENGTH)).toBe(output.text);
  });
});

describe("A1 草稿输入契约", () => {
  const payload = { cardId: "N8D2A1", score: 4, itemId: null, tagIds: ["restaurant_wait_time"], variation: 1 };
  const base = { type: "review_draft", requestId: evidence.requestId, payload };

  it("兼容旧请求，原话和旧稿分别按 2000 和 200 字素校验", () => {
    expect(ReviewDraftRequestSchema.safeParse(base).success).toBe(true);
    for (const field of ["customerNote", "previousDraft"]) {
      const note = "👨‍👩‍👧‍👦".repeat(field === "customerNote" ? 2000 : 200);
      expect(ReviewDraftRequestSchema.safeParse({ ...base, payload: { ...payload, [field]: note } }).success).toBe(true);
      expect(ReviewDraftRequestSchema.safeParse({ ...base, payload: { ...payload, [field]: note + "字" } }).success).toBe(false);
    }
  });

  it("模型的输出契约能够转成供应商使用的 JSON Schema", () => {
    expect(() => z.toJSONSchema(ReviewDraftModelOutputSchema)).not.toThrow();
  });
});
