/** 浏览器流程测试专用的单次成功响应。 */
import type { Page } from "@playwright/test";
import type { ReviewDraftRequest, ReviewDraftResponse } from "../src/domain/a1/schema";

/** 只拦截下一次生成请求，使用实际请求 ID 与调用方明确给出的正文。 */
export async function mockNextDraft(page: Page, text: string): Promise<void> {
  await page.route("**/api/generate", async (route) => {
    const { requestId, payload } = route.request().postDataJSON() as ReviewDraftRequest;
    const draft: ReviewDraftResponse = {
      kind: "review_draft",
      requestId,
      text,
      fallback: false,
      sourceItemId: payload.itemId,
      sourceTagIds: payload.tagIds,
      usedCustomerNote: Boolean(payload.customerNote),
      style: "natural",
    };
    await route.fulfill({ json: draft });
  }, { times: 1 });
}
