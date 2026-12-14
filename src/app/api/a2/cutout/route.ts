import { contentJson, A2Error, boundedBody, endpoint, identity, sameOrigin } from "@/server/a2/http";
import { getCutout, submitCutout } from "@/server/a2/cutout";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export function GET(request: Request) {
  return endpoint(() => {
    const {owner} = identity(request);
    return contentJson(request, {job:getCutout(owner,new URL(request.url).searchParams.get("id") ?? "")});
  });
}

export function POST(request: Request) {
  return endpoint(async () => {
    sameOrigin(request);
    const {owner} = identity(request);
    const raw = await boundedBody(request,4096);
    let value: unknown;
    try { value=JSON.parse(raw.toString("utf8")); }
    catch { throw new A2Error(400,"请求数据格式错误。"); }
    return contentJson(request, {job:submitCutout(owner,value)},{status:202});
  });
}
