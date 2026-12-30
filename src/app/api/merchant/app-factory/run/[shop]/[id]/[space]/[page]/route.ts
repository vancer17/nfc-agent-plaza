/** 本地应用访问边界。每次请求绑定经营者、门店、版本和环境，仅向运行时传递业务字段。 */
import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { sqlSocket } from "@/config/factory-sql";
import { resolveMerchantContext, sessionHash } from "@/server/merchant-context";
import { boundedBody, RequestError, sameOrigin } from "@/server/request";
import { consumeSubmission, withProjectPage, getProject } from "@/server/app-factory/sql-repository";
import { sqlPage } from "@/server/app-factory/sql-html";
import { createSqlRuntime } from "@/server/app-factory/sql-runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const route = z.object({
  shop: z.uuid(), id: z.uuid(), space: z.enum(["draft", "live"]),
  page: z.string().max(96).regex(/^[A-Za-z0-9_-]+\.sql$/),
});
const policy = "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'self'; sandbox allow-forms allow-same-origin";

/** 拦截过期页面和跨项目表单，永远不把平台防伪字段交给 SQLPage。 */
function submission(data: URLSearchParams, id: string, sign: (payload: string) => string): string {
  const token = data.get("_factory") ?? "";
  const [nonce, expiry, mac] = token.split(".");
  if (data.getAll("_factory").length !== 1 || !/^[a-f0-9-]{36}\.\d{13}\.[a-f0-9]{64}$/.test(token) ||
      Number(expiry) <= Date.now() || !timingSafeEqual(Buffer.from(mac), Buffer.from(sign(nonce + "." + expiry)))) {
    throw new RequestError(409, "当前表单已过期。本次未保存，请返回上一页核对输入后重新打开应用。");
  }
  consumeSubmission(id, nonce, Number(expiry));
  data.delete("_factory");
  return data.toString();
}

/** 即使从地址栏直接打开也保留沙箱和资源限制，不继承应用设置的任何响应头。 */
async function serve(request: Request, context: { params: Promise<Record<string, string>> }): Promise<Response> {
  const headers = new Headers({
    "Content-Security-Policy": policy, "Cache-Control": "private, no-store", "Referrer-Policy": "same-origin",
    "X-Content-Type-Options": "nosniff", "X-Frame-Options": "SAMEORIGIN",
    "Permissions-Policy": "camera=(), microphone=(), geolocation=(), payment=()",
  });
  try {
    sameOrigin(request);
    const { owner, sessionId } = resolveMerchantContext(request);
    const socket = sqlSocket();
    if (!socket) throw new RequestError(503, "本地应用服务暂未启用。");
    const { shop, id, space, page } = route.parse(await context.params);
    const scope = { owner, shopId: shop }, live = space === "live", post = request.method === "POST";
    const prefix = "/api/merchant/app-factory/run/" + shop + "/" + id + "/" + space;
    const url = new URL(request.url);
    if (url.search.length > 8192 || url.searchParams.has("_factory")) throw new RequestError(400, "查询条件无效。");
    let fields: URLSearchParams | undefined;
    if (post) {
      if (!/^application\/x-www-form-urlencoded(?:;|$)/i.test(request.headers.get("content-type") ?? "")) {
        throw new RequestError(415, "仅允许从本应用的表单提交。");
      }
      fields = new URLSearchParams((await boundedBody(request, 128 * 1024)).toString("utf8"));
    }
    const key = sessionHash(request.headers);
    if (!key || resolveMerchantContext(request).sessionId !== sessionId) throw new RequestError(401, "请重新登录。");
    return await withProjectPage(scope, id, live, post, /** 不把工作台请求头、用户身份或令牌传入生成项目。 */ async ref => {
      /** 会话、应用、环境与不可变版本共同约束提交目标。 */
      const sign = (payload: string): string => createHmac("sha256", key).update(prefix + "/" + ref + "/" + payload).digest("hex");
      const payload = randomUUID() + "." + (Date.now() + 6 * 60 * 60_000);
      const token = payload + "." + sign(payload);
      const result = await sqlPage(createSqlRuntime(socket), ref, {
        path: "/" + page + url.search, method: post ? "POST" : "GET", body: fields && submission(fields, id, sign),
      }, prefix, token, post ? undefined : request.signal);
      if (resolveMerchantContext(request).sessionId !== sessionId) throw new RequestError(401, "请重新登录。");
      const data = getProject(scope, id).data;
      if (ref !== (live ? data.active && data.live?.ref : data.draft?.ref)) throw new RequestError(409, "应用版本已变化，请刷新。");
      if (result.status >= 500) throw new RequestError(502, "应用页面运行失败，请在工厂继续修改。");
      if (result.location) headers.set("Location", result.location);
      headers.set("Content-Type", result.type);
      return new Response(result.body, { status: result.status, headers });
    });
  } catch (error) {
    const problem = error instanceof RequestError ? error : error instanceof z.ZodError ?
      new RequestError(400, "页面地址无效。") : new RequestError(503, "暂时无法打开应用，请稍后重试。");
    if (problem.status >= 500) console.warn("[应用工厂] 运行页面不可用", problem.status,
      error instanceof Error ? error.stack?.match(/^ +at .+$/gm)?.slice(0, 3) : null);
    headers.set("Content-Type", "text/plain; charset=utf-8");
    return new Response(problem.message, { status: problem.status, headers });
  }
}
export { serve as GET, serve as POST };
