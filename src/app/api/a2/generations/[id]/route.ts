import { recordA2Entry } from "@/server/a2/entry-scope";
/** 恢复一条设备私有的生成任务，或确认编辑后的分镜并启动出片。 */
import { contentJson, A2Error, boundedBody, endpoint, identity, sameOrigin } from "@/server/a2/http";
import { approveGeneration, getGeneration } from "@/server/a2/generation-store";
import { startGenerationWorker } from "@/server/a2/generation-worker";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
type Context = { params: Promise<{id:string}> };

export function GET(request: Request, ctx: Context) {
  return endpoint(async () => {
    const job = getGeneration(identity(request).owner, (await ctx.params).id, new URL(request.url).searchParams.get("cardId"));
    recordA2Entry(job.cardId,new URL(request.url).searchParams.get("cardId"));
    return contentJson(request, { job });
  });
}

export function POST(request: Request, ctx: Context) {
  return endpoint(async () => {
    sameOrigin(request);
    const {owner}=identity(request);
    const raw = await boundedBody(request, 90*1024);
    let value: unknown;
    try { value=JSON.parse(raw.toString("utf8")); } catch { throw new A2Error(400,"请求数据格式错误。"); }
    const { id } = await ctx.params;
    const cardId=new URL(request.url).searchParams.get("cardId");
    recordA2Entry(getGeneration(owner,id,cardId).cardId,cardId);
    const job=approveGeneration(owner,id,value);
    startGenerationWorker();
    return contentJson(request, {job},{status:202});
  });
}
