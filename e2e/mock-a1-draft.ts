/** 浏览器流程测试专用的请求核对及单次成功响应。 */
import type { Page, Request } from "@playwright/test";
import type { ReviewDraftRequest, ReviewDraftResponse } from "../src/domain/a1/schema";

/** JSON 和带图表单都读取浏览器真正提交的素材，不在测试中重建请求。 */
export async function readDraftRequest(request: Request): Promise<ReviewDraftRequest> {
  const mime = request.headers()["content-type"];
  if (!mime.startsWith("multipart/form-data")) return request.postDataJSON() as ReviewDraftRequest;
  const body = request.postDataBuffer();
  if (!body) throw new Error("未收到图片表单。");
  const data = await new Response(new Uint8Array(body), { headers: { "Content-Type": mime } }).formData();
  const json = data.get("request");
  const file = data.get("file");
  if (typeof json !== "string" || !file || typeof file === "string" || file.type !== "image/jpeg" ||
      file.name !== "photo.jpg" || !file.size || data.getAll("file").length !== 1) {
    throw new Error("生成请求须附带一张经过处理的匿名照片。");
  }
  return JSON.parse(json) as ReviewDraftRequest;
}

/** 只拦截下一次生成请求。旧 JSON 与流式成功响应均使用实际请求 ID。 */
export async function mockNextDraft(
  page: Page, text: string, options?: { stream: true; suggestions?: string[] },
): Promise<void> {
  await page.route("**/api/generate", async (route) => {
    const { requestId, payload } = await readDraftRequest(route.request());
    const draft: ReviewDraftResponse = {
      kind: "review_draft",
      requestId,
      text,
      fallback: false,
      sourceItemId: payload.itemId,
      sourceTagIds: payload.tagIds,
      usedCustomerNote: Boolean(payload.customerNote),
      style: "natural",
      ...(options?.suggestions ? { suggestions: options.suggestions } : {}),
    };
    if (!options?.stream) return route.fulfill({ json: draft });
    await route.fulfill({
      contentType: "application/x-ndjson",
      body: JSON.stringify({ type: "preview", text: text.slice(0, 3) }) + "\n" +
        JSON.stringify({ type: "result", draft }) + "\n",
    });
  }, { times: 1 });
}
