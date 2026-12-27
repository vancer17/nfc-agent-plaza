/**
 * A1 草稿生成 HTTP 边界。
 *
 * 按已启用门店的配置解析浏览器提交的卡片、评分、项目和事实 ID，
 * 再调用服务端 LLM 生成器。低分请求在 Schema 层直接拒绝。
 */
import { isShopAppOpen, reviewSelectionKey, shopTagOptions } from "@/domain/shops";
import { getShopByCard } from "@/server/shops/store";
import { canDiagnoseGeneration } from "@/server/shops/generation-access";
import { getA1ServerConfig } from "@/config/server-env";
import { ReviewDraftRequestSchema } from "@/domain/a1/schema";
import { A1GenerationError, generateA1Draft } from "@/server/a1/generate-draft";

/** 返回不泄露服务端内部实现的 JSON 错误。 */
function errorResponse(message: string, status: number): Response {
  return Response.json({ error: message }, { status });
}

/** 安全读取请求 JSON，格式错误时返回 null。 */
async function readJsonBody(request: Request): Promise<unknown | null> {
  try {
    return await request.json();
  } catch {
    return null;
  }
}

/** 处理 A1 结构化信号并返回可编辑草稿。 */
export async function POST(request: Request): Promise<Response> {
  const body = await readJsonBody(request);
  const parsed = ReviewDraftRequestSchema.safeParse(body);
  if (!parsed.success) {
    return errorResponse("草稿请求无效，请检查评分、已选事实和文字长度。", 422);
  }

  const input = parsed.data;
  const shop = getShopByCard(input.payload.cardId);
  if (!shop || !isShopAppOpen(shop, "a1")) return errorResponse("门店暂未开放评价。",404);
  if (input.payload.selectionKey !== undefined && input.payload.selectionKey !== reviewSelectionKey(shop, input.payload.itemId, input.payload.tagIds)) {
    return errorResponse("门店配置已更新，请刷新后重新选择。", 409);
  }
  const merchant = shop.merchant;
  const item = shop.items.find(i=>i.id===input.payload.itemId);
  if (input.payload.itemId && !item) return errorResponse("评价项目不属于当前门店。",422);
  const allowedOptions = shopTagOptions(shop, item?.id ?? null);
  const byTagId = new Map(allowedOptions.map((option) => [option.tagId, option]));
  const selectedTags: { id: string; label: string }[] = [];
  for (const id of input.payload.tagIds) {
    const option = byTagId.get(id);
    if (!option) return errorResponse("部分可选事实已变更，请刷新后重新选择。", 422);
    selectedTags.push({ id, label: option.label });
  }

  try {
    const draft = await generateA1Draft(
      {
        requestId: input.requestId,
        score: input.payload.score,
        categoryLabel: merchant.categoryLabel,
        item: item ? { id: item.id, label: item.name } : null,
        selectedTags,
        customerNote: input.payload.customerNote,
        previousDraft: input.payload.previousDraft,
        variation: input.payload.variation,
      },
      getA1ServerConfig(),
    );
    return Response.json(draft);
  } catch (error) {
    if (error instanceof A1GenerationError) {
      const message = error.code === "model_not_configured" && canDiagnoseGeneration(request, merchant.id)
        ? "评价生成尚未配置百炼密钥，请联系运维人员配置 ALIBABA_API_KEY。"
        : error.message;
      return Response.json({ code: error.code, error: message }, {
        status: error.status, headers: { "Cache-Control": "private, no-store", Vary: "Cookie" },
      });
    }
    // 配置校验等内部错误可能含有供应商信息，不应传到顾客页面。
    console.error(`[A1] requestId=${input.requestId} error=generation_config`);
    return Response.json(
      { code: "model_unavailable", error: "评价生成服务暂时不可用，请稍后重试。" },
      { status: 503 },
    );
  }
}
