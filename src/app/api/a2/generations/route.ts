/** 匿名设备专属的生成记录与到店出片入口。 */
import { contentJson, A2Error, boundedBody, endpoint, identity, sameOrigin } from "@/server/a2/http";
import { createGeneration, generationGallery, inspectGeneration, listGenerations, shopAt } from "@/server/a2/generation-store";
import { GenerationNotReady, LianjingClient, lianjingConfig } from "@/server/a2/lianjing";
import { canDiagnoseGeneration } from "@/server/shops/generation-access";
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

/** 仅在新建任务时探测连镜，失败仍保留前端草稿和本地历史记录。 */
export function POST(request: Request): Promise<Response> {
  return endpoint(/** 依次校验调用方、提交内容和实际出片能力。 */ async (): Promise<Response> => {
    sameOrigin(request);
    const {owner, merchantOwner} = identity(request);
    const raw = await boundedBody(request, 16*1024);
    let value: unknown;
    try { value=JSON.parse(raw.toString("utf8")); } catch { throw new A2Error(400,"请求数据格式错误。"); }
    const { input, previous } = inspectGeneration(owner, value, merchantOwner);
    if (previous) return contentJson(request, {job: previous}, {status: 202});
    const started = Date.now();
    let client: LianjingClient;
    try {
      client = new LianjingClient(lianjingConfig());
      await client.requireReady();
    } catch (error) {
      if (!(error instanceof GenerationNotReady)) throw error;
      console.warn(`[A2] requestId=${input.requestId} stage=preflight error=${error.reason} durationMs=${Date.now() - started}`);
      const message = canDiagnoseGeneration(request, shopAt(input.cardId).merchant.id)
        ? error.message : "短片生成暂时不可用，请稍后再试。";
      return Response.json({ code: "generation_not_ready", error: message }, { status: 503 });
    }
    const job = createGeneration(owner,input,merchantOwner,client.account);
    startGenerationWorker();
    return contentJson(request, {job},{status:202});
  });
}
