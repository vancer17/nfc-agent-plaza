/** 图文和纯文字只选一个模型，预览与最终交付来自同一次调用。 */
import "server-only";

import { readFile } from "node:fs/promises";
import path from "node:path";
import { createAlibaba } from "@ai-sdk/alibaba";
import { generateText, NoObjectGeneratedError, NoOutputGeneratedError, Output, streamText } from "ai";
import { z } from "zod";
import type { A1ServerConfig } from "@/config/server-env";
import { buildDraftMessages, type DraftPromptEvidence } from "@/domain/a1/prompt";
import { MAX_REVIEW_PARAGRAPHS, reviewParagraphSchema, ReviewDraftModelOutputSchema, type ReviewGenerationResult } from "@/domain/a1/schema";
import { DRAFT_MAX_LENGTH, countGraphemes } from "@/domain/a1/draft-text";
import { containsContact, visionKey } from "@/domain/vision/evidence";
import { validateReviewDraft } from "@/domain/a1/validation";

export interface DraftGenerationInput extends DraftPromptEvidence {
  requestId: string;
}

/** 已确认感受或正在编辑时，只请模型成稿。忽略额外返回的候选，不让顾客重复确认。 */
const draftOutput = ReviewDraftModelOutputSchema.strip().extend({
  text: z.string().min(1).describe("根据顾客点选的感受和原话整理好的口语短评，保留顾客对当前稿的修改"),
  // 模型偶尔把感受文字也填进来源。由 validateReviewDraft 取本次已选 ID 的交集，保留有效正文。
  sourceTagIds: z.array(z.string()).default([]).describe("仅填正文用到的已选标签 ID，未使用标签时留空数组"),
  sourceItemId: ReviewDraftModelOutputSchema.shape.sourceItemId.default(null),
  usedCustomerNote: z.boolean().default(false),
});

/** 首次起草可以请顾客补充实际感受，也可以直接返回正文。 */
const generationOutput = draftOutput.extend({
  text: z.string().describe("可直接编辑的短评。照片可以提供可见的细节。仅有话题时留空"),
  suggestions: z.array(z.string()).optional().describe("缺少感受时供顾客多选的 2–4 个口语短语，每项只有一个意思"),
});

function distinctSuggestions(values: string[] = []): string[] {
  const choices = new Map<string, string>();
  for (const value of values) {
    const parsed = reviewParagraphSchema.safeParse(value);
    if (parsed.success && !containsContact(parsed.data)) choices.set(visionKey(parsed.data), parsed.data);
    if (choices.size === MAX_REVIEW_PARAGRAPHS) break;
  }
  return choices.size < 2 ? [] : [...choices.values()];
}

const GENERATION_ERRORS = {
  /** 未配置供应商密钥，请求尚未发往模型。 */
  model_not_configured: { status: 503, message: "评价生成暂未开通，请联系门店。" },
  model_unavailable: { status: 503, message: "评价生成服务暂时不可用，请稍后重试。" },
  model_timeout: { status: 504, message: "这次生成等待时间较长，请重试。" },
  cancelled: { status: 499, message: "已取消本次生成。" },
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
  signal?: AbortSignal,
  preview?: (text: string) => void,
): Promise<ReviewGenerationResult> {
  const startedAt = Date.now();
  const timeout = AbortSignal.timeout(config.timeoutMs);
  const abortSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;

  try {
    if (!config.apiKey) throw new A1GenerationError("model_not_configured");
    // 成稿请求不再向模型描述候选任务，避免已选的感受被当作新话题。
    const draftOnly = Boolean(input.previousDraft || input.experienceDetails?.length || input.variation > 1);
    const system = await readFile(
      path.join(process.cwd(), "src/server/a1/review-writing", draftOnly ? "SKILL.md" : "initial.md"),
      "utf8",
    );
    abortSignal.throwIfAborted();
    const alibaba = createAlibaba({ apiKey: config.apiKey, baseURL: config.baseUrl });
    const options = {
      model: alibaba(config.model),
      system,
      messages: buildDraftMessages(input),
      output: Output.object({ schema: draftOnly ? draftOutput : generationOutput }),
      temperature: input.variation > 1 ? 0.75 : 0.35,
      providerOptions: { alibaba: { enableThinking: false } },
      maxOutputTokens: 900,
      maxRetries: 0,
      abortSignal,
    };
    let output: z.infer<typeof generationOutput>;
    if (preview) {
      // 默认的 SDK 错误回调可能输出请求内容。只记录下面脱敏后的错误代码。
      let providerFailed = false;
      const result = streamText({ ...options, onError: () => { providerFailed = true; } });
      let last = "";
      for await (const part of result.partialOutputStream) {
        abortSignal.throwIfAborted();
        const text = part?.text;
        if (typeof text !== "string" || !text.trim() || text === last || containsContact(text)) continue;
        if (countGraphemes(text) > DRAFT_MAX_LENGTH) continue;
        last = text;
        preview(text);
      }
      if (providerFailed) throw new A1GenerationError("model_unavailable");
      output = await result.output;
    } else {
      output = (await generateText(options)).output;
    }
    abortSignal.throwIfAborted();
    const suggestions = draftOnly ? [] : distinctSuggestions(output.suggestions);
    if (!output.text.trim() && suggestions.length) {
      return { kind: "review_suggestions", requestId: input.requestId, suggestions };
    }
    if (containsContact(output.text)) throw new A1GenerationError("invalid_draft");
    const checked = validateReviewDraft(output, {
      requestId: input.requestId,
      selectedItemId: input.item?.id ?? null,
      selectedTagIds: input.selectedTags.map((tag) => tag.id),
      customerNote: input.customerNote,
    });
    if (!checked.ok) throw new A1GenerationError("invalid_draft");
    if (input.previousDraft && checked.value.text === input.previousDraft.trim()) {
      throw new A1GenerationError("unchanged_draft");
    }
    console.info(`[A1] requestId=${input.requestId} source=live durationMs=${Date.now() - startedAt}`);
    return suggestions.length ? { ...checked.value, suggestions } : checked.value;
  } catch (error) {
    let failure: A1GenerationError;
    if (signal?.aborted) failure = new A1GenerationError("cancelled");
    else if (timeout.aborted) failure = new A1GenerationError("model_timeout");
    else if (error instanceof A1GenerationError) failure = error;
    else if (NoObjectGeneratedError.isInstance(error) || NoOutputGeneratedError.isInstance(error)) {
      failure = new A1GenerationError("invalid_draft");
    }
    else failure = new A1GenerationError("model_unavailable");
    console.warn(`[A1] requestId=${input.requestId} error=${failure.code} durationMs=${Date.now() - startedAt}`);
    throw failure;
  }
}
