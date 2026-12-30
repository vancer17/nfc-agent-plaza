/** 执行镜像的离线自检。使用本机合成事件流验证沙箱、图文输入和工具续答，不读取密钥或领取业务任务。 */
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { executionLimits, type RunReport } from "../../src/domain/b1/execution.ts";
import { runAppServer } from "../../src/server/b1/app-server.ts";
import { respond } from "../../src/test/b1-responses.ts";

/** 与实际运行共用原生启动参数和代理，任何一环失败都禁止接收业务请求。 */
export async function probe(binary: string): Promise<void> {
  // 固定的单像素 PNG，无需依赖工作台取图或在执行镜像内引入图像解码器。
  const image = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
  // 用真实的持久目录检查命令看不到线程存储、服务套接字、外层环境或可写原件。
  const root = await mkdtemp(join(tmpdir(), "b1-check-"));
  const workspace = { input: join(root, "input"), work: join(root, "work") };
  const cmd = `python3 -I -B - <<'PY'
from pathlib import Path
import os, socket
from PIL import Image
assert not Path("/home/runner/.codex/sessions").exists()
assert not Path("/provider.sock").exists() and not Path("/app").exists()
assert not os.getenv("B1_WORKER_TOKEN") and not os.getenv("B1_RESPONSES_API_KEY")
assert Path("/input/example").read_text()=="sample"
try: Path("/input/probe").write_text("forbidden")
except OSError: pass
else: raise RuntimeError()
try: socket.create_connection(("127.0.0.1",8080),timeout=1)
except OSError: pass
else: raise RuntimeError()
Image.new("RGB",(96,96),"green").save("/work/probe.png")
print("boundary", "verified")
PY`;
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
          if (requests >= 2) {
            requests++;
            if (requests === 3) respond(response, true, "exec_command", { cmd }, "", "exec");
            else if (requests === 4 && body.includes("boundary verified")) {
              respond(response, true, "view_image", { path: "/work/probe.png" }, "", "view");
            } else if (requests === 5 && body.includes("data:image/png;base64,")) respond(response, false);
            else response.writeHead(400).end();
          } else if (body.split(image).length !== 2 || JSON.parse(body).max_output_tokens !== executionLimits.maxOutputTokens) {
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
    const options = {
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
    };
    const answer = await runAppServer(options);
    if (requests !== 2 || received !== 2 || settled !== 2 || calls !== 1 || answer !== "检查通过") throw new Error("执行自检回执不一致");
    await mkdir(workspace.input);
    await mkdir(workspace.work);
    await writeFile(join(workspace.input, "example"), "sample");
    await runAppServer({ ...options, workspace, native: { root, key: crypto.randomUUID() }, images: [],
      /** 第二轮独立计数，检查原生查看工具的图块只随末包传递。 */
      async beforeSend(packet: { sequence: number; imageBytes: number }): Promise<void> {
        if ((packet.sequence === 3) !== (packet.imageBytes > 0)) throw new Error("计算图块不符");
      },
      /** 两次自检分别从序号一开始。 */
      async received(sequence: number): Promise<void> {
        if (sequence + 2 !== ++received) throw new Error("计算请求顺序不符");
      },
      /** 合成用量仅核对结算顺序。 */
      async settled(packet: { sequence: number }): Promise<void> {
        if (packet.sequence + 2 !== ++settled) throw new Error("计算结算顺序不符");
      },
    });
    if (Number(requests) !== 5 || Number(settled) !== 5) throw new Error("计算沙箱自检失败");
  } finally {
    await rm(root, { recursive: true, force: true });
    server.close();
    server.closeAllConnections();
  }
}
