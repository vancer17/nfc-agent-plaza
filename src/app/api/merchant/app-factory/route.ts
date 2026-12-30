/**
 * 商户工厂唯一 HTTP 边界。所有写入和单个应用的读取都绑定会话与单店。
 * 图片、表格只用于本次识别；对话和正式写入分属不同操作。
 */
import { z } from "zod";
import { factoryConfigured } from "@/config/factory-baserow";
import { factoryOperation, factoryPromptLimit, factorySpecSchema, factoryUploadLimit } from "@/domain/app-factory/model";
import { boundedBody, RequestError, sameOrigin } from "@/server/request";
import { resolveMerchantContext } from "@/server/merchant-context";
import { listOwnedShops } from "@/server/shops/store";
import { createApp, expose, getApp, listApps, type Scope } from "@/server/app-factory/repository";
import { pageRows, saveRow } from "@/server/app-factory/data";
import { runAction } from "@/server/app-factory/lifecycle";
import { planFactory } from "@/server/app-factory/agent";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const revision = z.int().positive();
const prompt = z.string().trim().max(factoryPromptLimit);
const command = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("create"), spec: factorySpecSchema, prompt, requestId: z.uuid() }),
  z.strictObject({ action: z.literal("save"), revision, rowId: z.int().positive().optional(), live: z.boolean(),
    values: z.record(z.string().min(1).max(32), z.string().max(2000)) }),
  z.strictObject({ action: factoryOperation, revision, prompt: prompt.optional() }),
]);

/** 拒绝参数歧义并独立检查当前经营者归属。 */
function single(owner: string, params: URLSearchParams): Scope {
  const shopId = params.get("shop");
  if (params.has("scope") || params.getAll("shop").length !== 1 || !shopId ||
    !listOwnedShops(owner).some(/** 不以查询参数授予门店权限。 */ s => s.merchant.id === shopId)) {
    throw new RequestError(403, "请先选择自己可管理的一家门店。");
  }
  return { owner, shopId };
}

/** 限制 multipart 实际体积，不将原文件写入业务库。 */
async function recognize(request: Request, scope: Scope, params: URLSearchParams) {
  const bytes = await boundedBody(request, factoryUploadLimit + 32_768);
  let form: FormData;
  try {
    form = await new Response(new Uint8Array(bytes), { headers: { "Content-Type": request.headers.get("content-type") ?? "" } }).formData();
  } catch { throw new RequestError(400, "请重新选择文件。"); }
  const file = form.get("file"), text = prompt.parse(form.get("prompt") ?? "");
  if ((file !== null && !(file instanceof File)) || (!file && !text) || form.getAll("file").length > 1) {
    throw new RequestError(400, "请上传一份资料或填写需求。");
  }
  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(155_000)]);
  return planFactory({ prompt: text, file: file ?? undefined, signal,
    /** 识别需多次请求时，在每次发送前复核会话与单店。 */
    authorize(): void {
      if (resolveMerchantContext(request).owner !== scope.owner) throw new RequestError(403, "请重新登录。");
      single(scope.owner, params);
    },
  });
}

/** 将目录、单应用和业务行请求分开，禁止通过混用参数获得额外信息。 */
async function dispatch(request: Request): Promise<unknown> {
  sameOrigin(request);
  const { owner } = resolveMerchantContext(request);
  if (!factoryConfigured()) throw new RequestError(503, "应用工厂尚未配置。");
  const params = new URL(request.url).searchParams;
  const reading = request.method === "GET";
  for (const key of params.keys()) {
    if (!["scope", "shop", "id", "page", "space"].includes(key) || params.getAll(key).length !== 1) {
      throw new RequestError(400, "请求参数不明确。");
    }
  }
  const id = params.has("id") ? z.uuid().parse(params.get("id")) : undefined;
  if (reading && params.size === 1 && params.get("scope") === "all") return listApps(owner, null);
  const scope = single(owner, params);
  if (params.has("space") || params.has("page")) {
    if (!reading || !id) throw new RequestError(400, "请从当前应用打开记录。");
    const space = z.enum(["draft", "live"]).parse(params.get("space"));
    const page = z.coerce.number().int().positive().max(100_000).parse(params.get("page"));
    const result = await pageRows(scope, id, space === "live", page, request.signal);
    if (resolveMerchantContext(request).owner !== owner) throw new RequestError(403, "登录状态已变化。");
    return result;
  }
  if (reading) return id ? expose(getApp(scope, id)) : listApps(owner, scope.shopId);
  const type = request.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
  if (!id && type === "multipart/form-data") return recognize(request, scope, params);
  if (type !== "application/json") throw new RequestError(415, "请使用工厂表单提交。");
  const body = await boundedBody(request, 128 * 1024);
  let input: unknown;
  try { input = JSON.parse(body.toString("utf8")); }
  catch { throw new RequestError(400, "表单格式错误。"); }
  const data = command.parse(input);
  // 接收请求体期间可能已注销或撤销登录，写入与异步任务受理前必须重新验证。
  if (resolveMerchantContext(request).owner !== owner) throw new RequestError(403, "登录状态已变化。");
  if (data.action === "create") {
    if (id) throw new RequestError(400, "新应用无需指定已有应用。");
    return createApp(scope, data.spec, data.prompt, data.requestId);
  }
  if (!id) throw new RequestError(400, "请选择应用。");
  if (data.action === "save") return saveRow(scope, id, data.revision, data.live, data.values, data.rowId);
  return runAction(scope, id, data.revision, data.action, data.prompt);
}

/** 统一禁用缓存，不在错误回执中暴露工具参数、上游原文或登录细节。 */
async function endpoint(request: Request): Promise<Response> {
  const headers = { "Cache-Control": "private, no-store" };
  try { return Response.json(await dispatch(request), { headers }); }
  catch (error) {
    if (error instanceof RequestError) return Response.json({ error: error.message }, { status: error.status, headers });
    if (error instanceof z.ZodError) return Response.json({ error: "请检查应用字段、格式及输入长度。" }, { status: 400, headers });
    console.error("[应用工厂] 请求失败", error instanceof Error ? error.name : "unknown",
      error instanceof Error ? error.stack?.match(/^ +at .+$/gm)?.slice(0, 4) : undefined);
    return Response.json({ error: "应用服务暂时不可用，请刷新后再试。" }, { status: 500, headers });
  }
}

export { endpoint as GET, endpoint as POST };
