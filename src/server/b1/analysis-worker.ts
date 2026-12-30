/** B1 文件授权桥。只把工作台核验过的原件装入当次只读目录。执行和查看由原生环境完成。 */
import { createHash, randomUUID } from "node:crypto";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { analysisInput, type AnalysisCommand } from "../../domain/b1/analysis.ts";
import { executionLimits, storeToolHeader } from "../../domain/b1/execution.ts";
import { workspaceFileLimit } from "../../domain/b1/workspace.ts";
import { boundedBody } from "../request.ts";
import type { AppServerTurn, ToolReply } from "./app-server-protocol.ts";

/** 沿用已注册到持久线程的动态工具名。每一轮的输入契约和可用权限由 Worker 重新投影。 */
export const analysisTool = {
  name: "analyze_files",
  description: "将授权资料装入本轮只读目录 /input，返回路径。只需传 fileIds，不传代码。可用 renderIds 选取 Office 文件同时生成 PDF 副本。"+
    "用 exec_command 运行 python3 处理原件。用 pypdfium2 渲染页面或 PIL 裁剪，保存在 /work，再用原生 view_image 查看。",
  inputSchema: z.toJSONSchema(analysisInput, { target: "draft-7" }),
};

/** 先验权和预留本轮额度，再按顺序取回有限字节，结算成功才向模型交付程序输出。 */
export async function analyzeFiles(
  config: { origin: string; token: string }, access: string, callId: string, args: unknown, signal: AbortSignal,
  workspace: NonNullable<AppServerTurn["workspace"]>,
): Promise<ToolReply> {
  const parsed = analysisInput.safeParse(args);
  if (!parsed.success) return { success: false, text: "请提供可见的 fileIds，程序交给 exec_command。" };
  const { fileIds, renderIds = [] } = parsed.data;
  for (const id of renderIds) {
    if (!fileIds.includes(id)) return { success: false, text: "renderIds 只能选取 fileIds 中已有的 Office 文件编号。" };
  }
  const body = JSON.stringify(parsed.data);
  const bytes = Buffer.byteLength(body);
  if (bytes > executionLimits.toolInputBytes) return { success: false, text: "请分次装载原件。" };
  const digest = createHash("sha256").update(body).digest("hex");
  const active = AbortSignal.any([signal, AbortSignal.timeout(85000)]);
  /** 不接受模型指定的目标地址或请求头，也不跟随重定向。 */
  async function send(action: AnalysisCommand["action"]): Promise<Response> {
    const request: AnalysisCommand = { callId, fileIds, digest, bytes, action };
    const response = await fetch(config.origin + "/api/internal/b1/analysis", {
      method: "POST", redirect: "error", signal: active, body: JSON.stringify(request),
      headers: { Authorization: "Bearer " + config.token, "Content-Type": "application/json", [storeToolHeader]: access },
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error("计算请求被拒绝");
    }
    return response;
  }
  try {
    await send({ op: "start" });
    const group = randomUUID().slice(0, 12);
    const directory = join(workspace.input, "..", group);
    await mkdir(directory, { mode: 0o700 });
    const loaded = [];
    let ok = false;
    try {
      for (let index = 0; index < fileIds.length; index++) {
        const id = fileIds[index];
        for (const asPdf of renderIds.includes(id) ? [false, true] : [false]) {
          const response = await send({ op: "read", index, asPdf: asPdf || undefined });
          const extension = z.string().regex(/^\.[a-z0-9]{1,8}$/).parse(response.headers.get("X-File-Extension"));
          if (asPdf && extension !== ".pdf") throw new Error("未收到 PDF 副本");
          const name = String(index + 1) + extension;
          await writeFile(join(directory, name), await boundedBody(response, workspaceFileLimit),
            { flag: "wx", mode: 0o400, signal: active });
          loaded.push({ id, path: "/input/" + group + "/" + name, rendered: asPdf || undefined });
        }
      }
      ok = true;
    } catch {
      active.throwIfAborted();
      await rm(directory, { recursive: true, force: true });
    }
    const output = ok ? "已准备只读文件。" : "未取得全部原件。核对编号或去掉 renderIds 分别重试。";
    const reply = await send({ op: "finish", result: { ok, output } });
    await boundedBody(reply, executionLimits.receiptBytes);
    if (!ok) return { success: false, text: output };
    // 整批授权完成后再发布目录，避免运行中的原生命令读到未核准的部分结果。
    await rename(directory, join(workspace.input, group));
    return { success: true, text: JSON.stringify({ files: loaded }) };
  } catch {
    signal.throwIfAborted();
    return { success: false, text: "未能装载文件。请核对编号、类型、授权和可用额度。照片请用随附的画面。" };
  }
}
