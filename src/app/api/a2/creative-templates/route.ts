/** 当前匿名创作会话的设置母版；正式门店内容仍由经营工作台管理。 */
import { A2Error, boundedBody, endpoint, identity, sameOrigin } from "@/server/a2/http";
import { changeCreativeTemplates, listCreativeTemplates } from "@/server/a2/creative-templates";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export function GET(request: Request): Promise<Response> {
  return endpoint(() => {
    sameOrigin(request);
    const { owner } = identity(request);
    const templates = listCreativeTemplates(owner, new URL(request.url).searchParams.get("shopId") ?? "");
    return Response.json({ templates });
  });
}

export function POST(request: Request): Promise<Response> {
  return endpoint(async () => {
    sameOrigin(request);
    const { owner } = identity(request);
    const raw = await boundedBody(request, 64 * 1024);
    let change: unknown;
    try { change = JSON.parse(raw.toString("utf8")); }
    catch { throw new A2Error(400, "母版数据格式有误，请重试。"); }
    return Response.json({ templates: changeCreativeTemplates(owner, new URL(request.url).searchParams.get("shopId") ?? "", change) });
  });
}
