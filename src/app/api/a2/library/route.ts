/** A2 资料库入口：从设备会话恢复作品与个人母版。 */
import { checkContentEntry, contentJson, A2Error, boundedBody, endpoint, identity, sameOrigin } from "@/server/a2/http";
import { listLibrary, saveRecord } from "@/server/a2/library";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** 列出当前卡号下的私人作品与母版，并返回可复用的私有素材。 */
export function GET(request: Request): Promise<Response> {
  return endpoint(() => {
    const { owner, cookie } = identity(request, true);
    const result = listLibrary(owner, new URL(request.url).searchParams.get("cardId") ?? "");
    return contentJson(request, result, { headers: cookie ? { "Set-Cookie": cookie } : undefined });
  });
}

/** 保存新记录或按最新版本更新已有记录。 */
export function POST(request: Request): Promise<Response> {
  return endpoint(async () => {
    sameOrigin(request);
    const access = identity(request);
    const raw = await boundedBody(request, 64 * 1024);
    let value: unknown;
    try { value = JSON.parse(raw.toString("utf8")); } catch { throw new A2Error(400, "请求数据格式错误。"); }
    checkContentEntry(access, value);
    return contentJson(request, { record: saveRecord(access.owner, value) });
  });
}
