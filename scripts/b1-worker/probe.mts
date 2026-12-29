/** 执行镜像的离线自检。使用本机合成事件流验证沙箱、图文输入和工具续答，不读取密钥或领取业务任务。 */
import { once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { executionLimits, type RunReport } from "../../src/domain/b1/execution.ts";
import { runAppServer } from "../../src/server/b1/app-server.ts";
import { respond } from "../../src/test/b1-responses.ts";

/** 与实际运行共用原生启动参数和代理，任何一环失败都禁止接收业务请求。 */
export async function probe(binary: string): Promise<void> {
  // 固定的单像素 PNG，无需依赖工作台取图或在执行镜像内引入图像解码器。
  const image = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
  let requests = 0, calls = 0, received = 0, settled = 0;
  const server = createServer(
    /** 只向本机模型代理响应固定的合成工具请求和答案。 */
    (request: IncomingMessage, response: ServerResponse): void => {
      let body = "";
      request.setEncoding("utf8");
      request.on("data",
        /** 只收集本机合成数据，独立核对实际送达接收端的图块。 */
        (chunk: string): void => { body += chunk; },
      );
      request.on("end",
        /** 首包与续包均须实收单个自检图块及输出预算。 */
        (): void => {
          if (body.split(image).length !== 2 || JSON.parse(body).max_output_tokens !== executionLimits.maxOutputTokens) {
            response.writeHead(400).end();
          } else respond(response, ++requests === 1, "verify_worker", {}, "检查通过");
        },
      );
    },
  );
  server.listen(0, "127.0.0.1");
  try {
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("执行自检监听失败");
    const answer = await runAppServer({
      binary, baseUrl: "http://127.0.0.1:" + address.port, apiKey: "offline", model: "probe",
      prompt: "检查图文和工具回执", images: [image], instructions: "执行离线检查。", signal: AbortSignal.timeout(20000),
      tools: [{ name: "verify_worker", description: "离线自检", inputSchema: { type: "object", properties: {} } }],
      /** 自检无业务线程，允许原生进程发起合成请求。 */
      async started(): Promise<void> {},
      /** 每包都只能携带合成图像，且发送次序与本机接收端一致。 */
      async beforeSend(packet: { sequence: number; imageBytes: number }): Promise<void> {
        if (packet.sequence !== requests + 1 || packet.imageBytes !== Buffer.byteLength(image)) throw new Error("自检图像发送不符");
      },
      /** 仅在本机实际接收对应事件流后确认送达次数。 */
      async received(sequence: number): Promise<void> {
        if (sequence !== requests || sequence !== ++received) throw new Error("自检图像送达不符");
      },
      /** 验证终帧结算使用每个请求的独立用量，不把原生线程累计用量重复计入。 */
      async settled(packet: Omit<Extract<RunReport, { kind: "settled" }>, "kind">): Promise<void> {
        if (packet.sequence !== ++settled || settled !== received || !packet.responseBytes || packet.input !== 10 || packet.output !== 5) {
          throw new Error("自检模型用量不符");
        }
      },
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
    if (requests !== 2 || received !== 2 || settled !== 2 || calls !== 1 || answer !== "检查通过") throw new Error("执行自检回执不一致");
  } finally {
    server.close();
    server.closeAllConnections();
  }
}
