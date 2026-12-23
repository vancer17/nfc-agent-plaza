/** 服务端通过受限本地套接字调用 CPU 分析进程。浏览器不能指定套接字、网关地址或原始视频源。 */
import "server-only";
import { createConnection } from "node:net";
import { analysisFrameSchema, type AnalysisFrame, type AnalysisInput } from "@/domain/monitor-analysis";
import type { RuleSnapshot } from "@/domain/monitor-rules";
import { ShopError } from "@/server/shops/http";
import { analysisSocket } from "./config";

/** 完成访问校验后追加的本机分析参数。 */
type Task = AnalysisInput & { path: string; cameraId: string; published: RuleSnapshot["published"] };

/** 每次连接只允许一条有界消息，限制等待时长，任何底层错误均不泄露运行路径。 */
export async function requestAnalysis(input: Task, signal: AbortSignal): Promise<AnalysisFrame> {
  let output: unknown;
  try {
    const chunks = await new Promise<Buffer[]>((resolve, reject) => {
      const socket = createConnection({ path: analysisSocket(),
        signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]) });
      const parts: Buffer[] = [];
      let size = 0;
      socket.once("error", reject);
      socket.once("connect", () => socket.write(JSON.stringify(input) + "\n"));
      socket.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > 2 * 1024 * 1024) socket.destroy(new Error("分析结果过大"));
        else parts.push(chunk);
      });
      socket.once("end", () => resolve(parts));
    });
    output = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new ShopError(503, "无法连接本机分析服务，请检查 npm run monitor:ai。");
  }
  if (output && typeof output === "object" && "error" in output) {
    switch (output.error) {
      case "size": throw new ShopError(422, "机位画幅已变，请更新参考帧并重新标定。");
      case "busy": throw new ShopError(429, "当前分析任务已满，请关闭其他调试画面后重试。");
      case "version": throw new ShopError(409, "规则版本已变更，请重新载入。");
      case "offline": throw new ShopError(503, "暂未收到分析帧，请检查网关和机位主码流。");
    }
  }
  const frame = analysisFrameSchema.safeParse(output);
  if (!frame.success || Math.abs(Date.now() - frame.data.at) > 2500) {
    throw new ShopError(502, "未收到有效的实时分析帧。");
  }
  return frame.data;
}
