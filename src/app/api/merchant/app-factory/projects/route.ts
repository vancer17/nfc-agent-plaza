/** 应用工厂项目管理接口。目录允许全店，资料、开发任务和发布只能由门店经营者在单店受理。 */
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { factoryConfigured } from "@/config/factory-baserow";
import { canGenerate, factoryVisible, sqlSocket } from "@/config/factory-sql";
import { factoryPromptLimit, factoryUploadLimit } from "@/domain/app-factory/model";
import { sqlFileLimit, sqlOperation, type SqlApp } from "@/domain/app-factory/sql-model";
import { resolveMerchantContext } from "@/server/merchant-context";
import { sameOrigin, boundedBody, RequestError } from "@/server/request";
import { listOwnedShops } from "@/server/shops/store";
import { getProject, operateProject, present, projectCatalog, submitProject } from "@/server/app-factory/sql-repository";
import { forgetUpload, stageUpload } from "@/server/app-factory/sql-uploads";
import { sqlMaterial } from "@/server/app-factory/sql-agent-material";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const command = z.strictObject({
  action: sqlOperation, revision: z.int().positive(), title: z.string().trim().min(1).max(20).optional(),
});

/** 校验表单体积、解析多份附件，并在异步处理结束后复查登录态。 */
async function generate(request: Request, owner: string, shopId: string, id?: string): Promise<SqlApp> {
  if (!canGenerate(shopId)) throw new RequestError(503, "本店暂未开放应用搭建。");
  const bytes = await boundedBody(request, factoryUploadLimit + 64 * 1024);
  let form: FormData;
  try {
    form = await new Response(new Uint8Array(bytes), { headers: { "content-type": request.headers.get("content-type") ?? "" } }).formData();
  } catch { throw new RequestError(400, "请重新提交附件。"); }
  for (const key of form.keys()) {
    if (key !== "file" && (!["requestId", "prompt", "revision"].includes(key) || form.getAll(key).length !== 1)) {
      throw new RequestError(400, "请确认提交的应用资料。");
    }
  }
  const requestId = z.uuid().parse(form.get("requestId"));
  const revision = id ? z.coerce.number().int().positive().parse(form.get("revision")) : undefined;
  const text = z.string().trim().max(factoryPromptLimit).parse(form.get("prompt") ?? "");
  const files = z.array(z.instanceof(File)).max(sqlFileLimit).parse(form.getAll("file"));
  if (!text && !files.length) throw new RequestError(422, "请描述需求或添加附件。");
  if (files.reduce(/** 计算附件总大小。 */ (size, f) => size + f.size, 0) > factoryUploadLimit) {
    throw new RequestError(413, "附件合计不能超过 8 MiB。");
  }
  const taskId = randomUUID();
  let keep = false;
  try {
    if (files.length) {
      const signal = AbortSignal.any([request.signal, AbortSignal.timeout(45_000)]);
      await stageUpload(taskId, await sqlMaterial(files, signal));
    }
    if (resolveMerchantContext(request).owner !== owner) throw new RequestError(403, "请重新登录。");
    const app = submitProject({ owner, shopId }, { id, revision, taskId, requestId, turn: { role: "user", text,
      files: files.map(/** 仅留元信息。 */ f => ({ name: f.name.slice(0, 160), size: f.size })) } });
    keep = app.task?.id === taskId;
    return app;
  } finally { if (files.length && !keep) await forgetUpload(taskId); }
}

/** 只有同源且属于当前账户的应用可以被管理，旧应用继续使用旧版操作接口。 */
async function dispatch(request: Request): Promise<unknown> {
  sameOrigin(request);
  const { owner } = resolveMerchantContext(request);
  if (!factoryVisible()) throw new RequestError(503, "该站点未配置应用工厂。");
  const params = new URL(request.url).searchParams;
  for (const key of params.keys()) {
    if (!["shop", "scope", "id"].includes(key) || params.getAll(key).length !== 1) throw new RequestError(400, "请求范围不明确。");
  }
  const shopId = params.get("shop"), legacy = factoryConfigured();
  if (params.has("scope") || !shopId) {
    if (request.method !== "GET" || params.size !== 1 || params.get("scope") !== "all") {
      throw new RequestError(403, "请先选择门店。");
    }
    return { apps: projectCatalog(owner, null, legacy), legacy, create: false };
  }
  if (!listOwnedShops(owner).some(/** 门店编号不能代替登录授权。 */ s => s.merchant.id === shopId)) {
    throw new RequestError(403, "请切换到自己的门店。");
  }
  const scope = { owner, shopId };
  const id = params.has("id") ? z.uuid().parse(params.get("id")) : undefined;
  if (request.method === "GET") return id ? present(getProject(scope, id))
    : { apps: projectCatalog(owner, shopId, legacy), legacy, create: canGenerate(shopId) };
  if (!sqlSocket()) throw new RequestError(503, "应用运行服务暂未配置。");
  const type = request.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
  if (type === "multipart/form-data") return generate(request, owner, shopId, id);
  if (!id || type !== "application/json") throw new RequestError(400, "请选择应用。");
  const body = await boundedBody(request, 4096);
  const input = command.parse(JSON.parse(body.toString("utf8")));
  if (resolveMerchantContext(request).owner !== owner) throw new RequestError(403, "请重新登录。");
  const result = operateProject(scope, id, input.revision, input.action, input.title);
  if (input.action === "stop" && result.task) await forgetUpload(result.task.id);
  return result;
}

/** 只返回可展示给经营者的信息，不在日志中包含附件、提示词或会话内容。 */
async function route(request: Request): Promise<Response> {
  const headers = { "Cache-Control": "private, no-store" };
  try { return Response.json(await dispatch(request), { headers }); }
  catch (err) {
    if (err instanceof RequestError) return Response.json({ error: err.message }, { status: err.status, headers });
    if (err instanceof z.ZodError || err instanceof SyntaxError) {
      return Response.json({ error: "请检查文件数量、名称及提交内容。" }, { status: 400, headers });
    }
    console.error("[应用工厂] 项目操作失败", err instanceof Error ? err.stack?.match(/^ +at .+$/gm)?.slice(0, 5) : null);
    return Response.json({ error: "应用暂时无法操作，请刷新后重试。" }, { status: 500, headers });
  }
}
export { route as GET, route as POST };
