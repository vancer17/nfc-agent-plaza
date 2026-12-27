/** A1 单次图文起草。默认沿用 JSON 契约，支持预览的客户端显式请求 NDJSON。 */
import { getServerRuntimeConfig } from "@/config/runtime";
import { ReviewDraftRequestSchema, ReviewPhotoRequestSchema, type ReviewGenerationResult } from "@/domain/a1/schema";
import { isShopAppOpen, reviewSelectionKey, shopTagOptions } from "@/domain/shops";
import { VISION_TIMEOUT } from "@/domain/vision/schema";
import { A1GenerationError, generateA1Draft } from "@/server/a1/generate-draft";
import { boundedBody, RequestError, sameOrigin } from "@/server/request";
import { canDiagnoseGeneration } from "@/server/shops/generation-access";
import { getShopByCard } from "@/server/shops/store";
import { normalizeVisionImage, readReviewForm } from "@/server/vision/input";
import { withVisionLimit } from "@/server/vision/limit";

export const runtime = "nodejs";
const headers = { "Cache-Control": "private, no-store", Vary: "Cookie, Accept" };

function errorResponse(message: string, status: number): Response {
  return Response.json({ error: message }, { status, headers });
}

type Generate = (signal: AbortSignal, preview?: (text: string) => void) => Promise<ReviewGenerationResult>;
interface Failure { code: string; error: string; status: number }

/** 预览只传可见全文，不把半截 JSON、来源编号和模型思考过程传给顾客。 */
function streamed(request: Request, generate: Generate, failure: (error: unknown) => Failure): Response {
  const closed = new AbortController();
  const signal = AbortSignal.any([request.signal, closed.signal]);
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    async start(controller) {
      function send(event: object) {
        if (!signal.aborted) controller.enqueue(encoder.encode(JSON.stringify(event) + "\n"));
      }
      try {
        const draft = await generate(signal, text => send({ type: "preview", text }));
        send({ type: "result", draft });
      } catch (cause) {
        if (!signal.aborted) send({ type: "error", ...failure(cause) });
      } finally {
        if (!closed.signal.aborted) controller.close();
      }
    },
    cancel() { closed.abort(); },
  });
  return new Response(body, { headers: {
    ...headers, "Content-Type": "application/x-ndjson; charset=utf-8", "X-Accel-Buffering": "no",
  } });
}

export async function POST(request: Request): Promise<Response> {
  let body: unknown;
  let file: File | undefined;
  try {
    sameOrigin(request);
    if (request.headers.get("content-type")?.toLowerCase().startsWith("multipart/form-data;")) {
      const form = await readReviewForm(request);
      body = JSON.parse(form.data);
      file = form.file;
    } else {
      body = JSON.parse((await boundedBody(request, 64 * 1024)).toString("utf8"));
    }
  } catch (error) {
    if (error instanceof RequestError) return errorResponse(error.message, error.status);
    return errorResponse("草稿请求格式有误。", 422);
  }
  const parsed = (file ? ReviewPhotoRequestSchema : ReviewDraftRequestSchema).safeParse(body);
  if (!parsed.success) return errorResponse("请检查评分、所选素材和文字长度。", 422);
  const { payload, requestId } = parsed.data;
  const shop = getShopByCard(payload.cardId);
  if (!shop || !isShopAppOpen(shop, "a1")) return errorResponse("门店暂未开放评价。", 404);
  if (payload.selectionKey !== undefined && payload.selectionKey !== reviewSelectionKey(shop, payload.itemId, payload.tagIds)) {
    return errorResponse("门店配置已更新，请刷新后重新选择。", 409);
  }
  const merchant = shop.merchant;
  const item = shop.items.find(candidate => candidate.id === payload.itemId);
  if (payload.itemId && !item) return errorResponse("评价项目不属于当前门店。", 422);
  const options = new Map(shopTagOptions(shop, item?.id ?? null).map(option => [option.tagId, option]));
  const selectedTags: { id: string; label: string }[] = [];
  for (const id of payload.tagIds) {
    const option = options.get(id);
    if (!option) return errorResponse("部分可选事实已变更，请刷新后重新选择。", 422);
    selectedTags.push({ id, label: option.label });
  }

  const generate: Generate = (signal, preview) => withVisionLimit(file ? "experience" : "draft", merchant.id, async () => {
    if (signal.aborted) throw new A1GenerationError("cancelled");
    const { ai } = getServerRuntimeConfig();
    const config = file ? { ...ai.b1Vision, timeoutMs: VISION_TIMEOUT } : ai.a1;
    if (!config.apiKey) throw new A1GenerationError("model_not_configured");
    return generateA1Draft({
      requestId, score: payload.score, shopName: merchant.name, categoryLabel: merchant.categoryLabel,
      item: item ? { id: item.id, label: item.name } : null,
      selectedTags, customerNote: payload.customerNote,
      photoItemName: payload.photoItemName, photoObservations: payload.photoObservations,
      experienceDetails: payload.experienceDetails, previousDraft: payload.previousDraft,
      variation: payload.variation, image: file ? await normalizeVisionImage(file) : undefined,
    }, config, signal, preview);
  });

  /** 模型异常可能含有请求正文，只有本店经营者能查看配置提示。 */
  function failure(error: unknown): Failure {
    if (error instanceof RequestError) return { status: error.status, code: "invalid_material", error: error.message };
    if (error instanceof A1GenerationError) {
      const hint = file ? "请检查视觉模型配置和 B1_VISION_API_KEY。" : "评价生成尚未配置百炼密钥，请联系运维人员配置 ALIBABA_API_KEY。";
      const diagnose = error.code === "model_not_configured" && canDiagnoseGeneration(request, merchant.id);
      return { status: error.status, code: error.code, error: diagnose ? hint : error.message };
    }
    console.error(`[A1] requestId=${requestId} error=generation_config`);
    return { status: 503, code: "model_unavailable", error: "评价生成服务暂时不可用，请稍后重试。" };
  }

  if (request.headers.get("accept")?.includes("application/x-ndjson")) return streamed(request, generate, failure);
  try {
    const result = await generate(request.signal);
    if (result.kind === "review_suggestions") return errorResponse("请补充一点具体感受再生成。", 422);
    return Response.json(result, { headers });
  } catch (cause) {
    const { status, ...data } = failure(cause);
    return Response.json(data, { status, headers });
  }
}
