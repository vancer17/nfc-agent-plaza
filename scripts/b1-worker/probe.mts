/** 执行镜像的离线自检。使用本机合成事件流验证沙箱、双向 RPC 和工具续答，不读取密钥或领取业务任务。 */
import { once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { runAppServer } from "../../src/server/b1/app-server.ts";
import { respond } from "../../src/test/b1-responses.ts";

/** 与实际运行共用原生启动参数和代理，任何一环失败都禁止接收业务请求。 */
export async function probe(binary: string): Promise<void> {
  let requests = 0, calls = 0;
  const server = createServer(
    /** 只向本机模型代理响应固定的合成工具请求和答案。 */
    (request: IncomingMessage, response: ServerResponse): void => {
      request.resume();
      respond(response, ++requests === 1, "verify_worker", {}, "检查通过");
    },
  );
  server.listen(0, "127.0.0.1");
  try {
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("执行自检监听失败");
    const answer = await runAppServer({
      binary, baseUrl: "http://127.0.0.1:" + address.port, apiKey: "offline", model: "probe",
      prompt: "检查工具回执", instructions: "执行离线检查。", signal: AbortSignal.timeout(20000),
      tools: [{ name: "verify_worker", description: "离线自检", inputSchema: { type: "object", properties: {} } }],
      /** 自检无业务线程，允许原生进程发起合成请求。 */
      async started(): Promise<void> {},
      /** 自检不向经营者推送正文。 */
      async delta(): Promise<void> {},
      /** 仅允许本次自检工具，必须真实完成一次回调。 */
      async call(id: string, name: string): Promise<{ success: boolean; text: string }> {
        if (!id || name !== "verify_worker") throw new Error("自检工具不匹配");
        calls++;
        return { success: true, text: "通过" };
      },
      /** 合成用量不计费。 */
      async usage(): Promise<void> {},
    });
    if (requests !== 2 || calls !== 1 || answer !== "检查通过") throw new Error("执行自检回执不一致");
  } finally {
    server.close();
    server.closeAllConnections();
  }
}
