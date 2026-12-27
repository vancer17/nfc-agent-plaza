/** A1 顾客评价生成。每次请求只接受本次模型返回的完整正文。 */
import "server-only";

import { readFile } from "node:fs/promises";
import path from "node:path";
import { createAlibaba } from "@ai-sdk/alibaba";
import { generateText, NoObjectGeneratedError, NoOutputGeneratedError, Output } from "ai";
import type { A1ServerConfig } from "@/config/server-env";
import { buildDraftMessages, type DraftPromptEvidence } from "@/domain/a1/prompt";
import { ReviewDraftModelOutputSchema, type ReviewDraftResponse } from "@/domain/a1/schema";
import { validateReviewDraft } from "@/domain/a1/validation";

export interface DraftGenerationInput extends DraftPromptEvidence {
  requestId: string;
}

const GENERATION_ERRORS = {
  /** 未配置供应商密钥，请求尚未发往模型。 */
  model_not_configured: { status: 503, message: "评价生成暂未开通，请联系门店。" },
  model_unavailable: { status: 503, message: "评价生成服务暂时不可用，请稍后重试。" },
  model_timeout: { status: 504, message: "这次生成等待时间较长，请重试。" },
  invalid_draft: { status: 502, message: "这次没能生成可编辑的评价，请重试。" },
  unchanged_draft: { status: 409, message: "这次生成的内容与当前版本相同，可以再试一次。" },
} as const;

/** 提供给页面的稳定错误。供应商的原始错误可能包含素材，不返回给顾客。 */
export class A1GenerationError extends Error {
  readonly status: number;

  constructor(readonly code: keyof typeof GENERATION_ERRORS) {
    super(GENERATION_ERRORS[code].message);
    this.status = GENERATION_ERRORS[code].status;
  }
}

/** 将同版写作指引与本次素材分别交给模型，失败时直接结束请求。 */
export async function generateA1Draft(
  input: DraftGenerationInput,
  config: A1ServerConfig,
): Promise<ReviewDraftResponse> {
  const startedAt = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), config.timeoutMs);

  try {
    if (!config.apiKey) throw new A1GenerationError("model_not_configured");
    const system = await readFile(
      path.join(process.cwd(), "src/server/a1/review-writing/SKILL.md"),
      "utf8",
    );
    const alibaba = createAlibaba({ apiKey: config.apiKey, baseURL: config.baseUrl });
    const result = await generateText({
      model: alibaba(config.model),
      system,
      messages: buildDraftMessages(input),
      output: Output.object({ schema: ReviewDraftModelOutputSchema }),
      temperature: 0.8,
      maxOutputTokens: 900,
      maxRetries: 0,
      abortSignal: controller.signal,
    });
    if (controller.signal.aborted) throw new A1GenerationError("model_timeout");
    const checked = validateReviewDraft(result.output, {
      requestId: input.requestId,
      selectedItemId: input.item?.id ?? null,
      selectedTagIds: input.selectedTags.map((tag) => tag.id),
      customerNote: input.customerNote,
    });
    if (!checked.ok) throw new A1GenerationError("invalid_draft");
    if (input.variation > 1 && checked.value.text === input.previousDraft?.trim()) {
      throw new A1GenerationError("unchanged_draft");
    }
    console.info(`[A1] requestId=${input.requestId} source=live durationMs=${Date.now() - startedAt}`);
    return checked.value;
  } catch (error) {
    let failure: A1GenerationError;
    if (controller.signal.aborted) failure = new A1GenerationError("model_timeout");
    else if (error instanceof A1GenerationError) failure = error;
    else if (NoObjectGeneratedError.isInstance(error) || NoOutputGeneratedError.isInstance(error)) {
      failure = new A1GenerationError("invalid_draft");
    }
    else failure = new A1GenerationError("model_unavailable");
    console.warn(`[A1] requestId=${input.requestId} error=${failure.code} durationMs=${Date.now() - startedAt}`);
    throw failure;
  } finally {
    clearTimeout(timer);
  }
}
