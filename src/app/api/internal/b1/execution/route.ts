/** B1 内部调度入口。仅供受控网络中的执行服务访问，不接受浏览器会话或模型的工具凭证。 */
import { timingSafeEqual } from "node:crypto";
import { getServerRuntimeConfig } from "@/config/runtime";
import { executionRequest } from "@/domain/b1/execution";
import { controlRun, pollJob } from "@/server/b1/chat-execution";
import { claimCopy, finishCopy } from "@/server/b1/chat-copy";
import { prepareImage } from "@/server/b1/run-images";
import { processNoteCapture } from "@/server/b1/notes";
import { boundedBody } from "@/server/request";
import { ShopError, shopEndpoint } from "@/server/shops/http";

export const runtime = "nodejs";
export const maxDuration = 240;
export const dynamic = "force-dynamic";

/** 验证服务身份后解析内部契约，响应只返回当前槽位可见的任务或控制状态。 */
export function POST(request: Request): Promise<Response> {
  return shopEndpoint(
    /** 拒绝携带来源和浏览器凭证的跨用途请求，在读取请求体之前校验专用密钥。 */
    async (): Promise<Response> => {
      const token = getServerRuntimeConfig().b1.workerToken;
      const received = Buffer.from(request.headers.get("authorization") ?? "");
      const required = Buffer.from("Bearer " + token);
      if (!token || request.headers.has("origin") || request.headers.has("cookie") ||
          received.length !== required.length || !timingSafeEqual(received, required)) {
        throw new ShopError(403, "执行服务身份无效。");
      }
      const bytes = await boundedBody(request, 256 * 1024);
      let body: unknown;
      try { body = JSON.parse(bytes.toString("utf8")); }
      catch { throw new ShopError(400, "执行请求格式无效。"); }
      const command = executionRequest.parse(body);
      if (command.op === "claimCopy") return Response.json({ job: claimCopy(command.processorId) });
      if (command.op === "finishCopy") {
        finishCopy(command.id, command.processorId, command.result);
        return Response.json({ ok: true });
      }
      if (command.op === "claim") return Response.json({ job: await pollJob(request.signal) });
      if (command.op === "capture") return Response.json({ processed: await processNoteCapture(request.signal) });
      if (command.op === "image") {
        return Response.json(await prepareImage(command, request.signal), { headers: { "Cache-Control": "no-store" } });
      }
      return Response.json(controlRun(command));
    },
  );
}
