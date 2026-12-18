/** 匿名设备专属的生成记录与到店出片入口。 */
import { checkContentEntry, contentJson, A2Error, boundedBody, endpoint, identity, sameOrigin } from "@/server/a2/http";
import { createGeneration, generationGallery, listGenerations } from "@/server/a2/generation-store";
import { startGenerationWorker } from "@/server/a2/generation-worker";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export function GET(request: Request) {
  return endpoint(() => {
    const { owner,cookie } = identity(request,true);
    const card = (new URL(request.url).searchParams.get("cardId") || "").trim().toUpperCase();
    const gallery = generationGallery(card);
    startGenerationWorker();
    return contentJson(request, { jobs:listGenerations(owner,card), ...gallery },{ headers:cookie ? {"Set-Cookie":cookie}:undefined });
  });
}

export function POST(request: Request) {
  return endpoint(async () => {
    sameOrigin(request);
    const access = identity(request);
    const raw = await boundedBody(request, 16*1024);
    let value: unknown;
    try { value=JSON.parse(raw.toString("utf8")); } catch { throw new A2Error(400,"请求数据格式错误。"); }
    checkContentEntry(access, value);
    const job = createGeneration(access.owner, value);
    startGenerationWorker();
    return contentJson(request, {job},{status:202});
  });
}
