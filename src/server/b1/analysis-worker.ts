/** B1 文件授权桥。只把工作台核验过的原件装入当次只读目录。执行和查看由原生环境完成。 */
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { open, mkdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { analysisInput, productHeader, productName, type AnalysisCommand } from "../../domain/b1/analysis.ts";
import { executionLimits, storeToolHeader } from "../../domain/b1/execution.ts";
import { workspaceFileLimit } from "../../domain/b1/workspace.ts";
import { boundedBody } from "../request.ts";
import type { AppServerTurn, ToolReply } from "./app-server-protocol.ts";

/** 沿用已注册到持久线程的动态工具名。每一轮的输入契约和可用权限由 Worker 重新投影。 */
export const analysisTool = {
  name: "analyze_files",
  description: "将授权资料装入本轮只读目录 /input，返回路径。只需传 fileIds，不传代码。可用 renderIds 选取 Office 文件同时生成 PDF 副本。"+
    "用 exec_command 运行 python3 处理原件。用 pypdfium2 渲染页面或 PIL 裁剪，保存在 /work，再用原生 view_image 查看。"+
    "交付时仅传 outputName，例：周报.xlsx。逐件提交 /work 下已核对的静态最终文件，最多16MiB，支持 PNG、JPG、XLSX、DOCX、PPTX、PDF、CSV、TXT。不含公式、宏、脚本和外链。",
  inputSchema: z.toJSONSchema(analysisInput, { target: "draft-7" }),
};

/** 只读取工作目录直属普通文件。一次打开并从同一描述符限量读取，拒绝链接、管道和读取期间仍在写入的文件。 */
export async function readProduct(work: string, title: string): Promise<Buffer> {
  const file = await open(join(work, productName.parse(title)), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.nlink !== 1 || !info.size || info.size > workspaceFileLimit) throw new Error("交付文件无效");
    const bytes = Buffer.alloc(info.size);
    let offset = 0;
    while (offset < info.size) {
      const { bytesRead } = await file.read(bytes, offset, info.size - offset, offset);
      if (!bytesRead) throw new Error("交付文件未写完");
      offset += bytesRead;
    }
    const after = await file.stat();
    if (info.size !== after.size || info.ctimeMs !== after.ctimeMs || after.nlink !== 1) throw new Error("交付文件已变化");
    return bytes;
  } finally { await file.close(); }
}

/** 工作台已明确拒绝，不能当作成功后丢失响应。 */
class Rejected extends Error {}

/** 在本次租约内装载授权资料，或将一个明确选中的最终文件交给平台校验。 */
export async function analyzeFiles(
  config: { origin: string; token: string }, access: string, callId: string, args: unknown, signal: AbortSignal,
  workspace: NonNullable<AppServerTurn["workspace"]>,
): Promise<ToolReply> {
  const parsed = analysisInput.safeParse(args);
  if (!parsed.success) return { success: false, text: "仅用 fileIds 装载资料，或仅用 outputName 交付静态文件，文件名不可包含路径。" };
  const { fileIds = [], renderIds = [], outputName } = parsed.data;
  for (const id of renderIds) {
    if (!fileIds.includes(id)) return { success: false, text: "renderIds 只能选取 fileIds 中已有的 Office 文件编号。" };
  }
  const body = JSON.stringify(outputName ? { outputName } : parsed.data);
  const bytes = Buffer.byteLength(body);
  if (bytes > executionLimits.toolInputBytes) return { success: false, text: "请分次装载原件。" };
  const digest = createHash("sha256").update(body).digest("hex");
  const active = AbortSignal.any([signal, AbortSignal.timeout(85000)]);
  /** 不接受模型指定的目标地址或请求头，也不跟随重定向。 */
  async function send(action: AnalysisCommand["action"], data?: Buffer, timeout = active): Promise<Response> {
    const request: AnalysisCommand = { callId, fileIds, digest, bytes, action };
    const metadata = JSON.stringify(request);
    const response = await fetch(config.origin + "/api/internal/b1/analysis", {
      method: "POST", redirect: "error", signal: timeout, body: data ? new Uint8Array(data) : metadata,
      headers: { Authorization: "Bearer " + config.token, [storeToolHeader]: access,
        ...data ? { "Content-Type": "application/octet-stream", [productHeader]: Buffer.from(metadata).toString("base64url") }
          : { "Content-Type": "application/json" } },
    });
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status >= 400 && response.status < 500) throw new Rejected("计算请求被拒绝");
      throw new Error("计算请求未确认");
    }
    return response;
  }
  let loading = false, published = false;
  try {
    active.throwIfAborted();
    if (outputName) {
      // 本地取件失败无需预占工作台的执行位。工作台只在收到完整文件后登记调用。
      const data = await readProduct(workspace.work, outputName);
      let text: string;
      try {
        const reply = await send({ op: "deliver", title: outputName }, data);
        text = (await boundedBody(reply, executionLimits.receiptBytes)).toString("utf8");
      } catch (error) {
        if (error instanceof Rejected) throw error;
        signal.throwIfAborted();
        const checksum = createHash("sha256").update(data).digest("hex");
        const reply = await send({ op: "receipt", title: outputName, checksum }, undefined,
          AbortSignal.any([signal, AbortSignal.timeout(4000)]));
        text = (await boundedBody(reply, executionLimits.receiptBytes)).toString("utf8");
      }
      return { success: true, text };
    }
    loading = true;
    try { await send({ op: "start" }); }
    catch (error) {
      if (error instanceof Rejected) loading = false;
      throw error;
    }
    const group = randomUUID().slice(0, 12);
    const directory = join(workspace.input, "..", group);
    await mkdir(directory, { mode: 0o700 });
    const loaded = [];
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
      // 在不可见的临时目录装齐全部原件。再次验权后一次性发布，失败不留下半批输入。
      await send({ op: "ready" });
      active.throwIfAborted();
      await rename(directory, join(workspace.input, group));
      published = true;
    } finally {
      if (!published) await rm(directory, { recursive: true, force: true });
    }
    const reply = await send({ op: "finish", result: { ok: true, output: "已准备只读文件。" } });
    await boundedBody(reply, executionLimits.receiptBytes);
    return { success: true, text: JSON.stringify({ files: loaded }) };
  } catch (error) {
    // 发布之后原生命令可能已经读到文件。若工作台无法确认依赖，停止本轮，禁止按失败装载继续交付。
    if (published) throw error;
    // 工作目录异常或请求超时仍须释放装载预留。回执已结算时工作台拒绝覆盖，失联由轮次终态兜底。
    if (loading) {
      try {
        const ended = await send({ op: "finish", result: { ok: false, output: "未完成装载。" } }, undefined, AbortSignal.timeout(4000));
        await ended.body?.cancel();
      } catch { /* 已结算、失租或工作台不可达，不在失败路径无限重试。 */ }
    }
    signal.throwIfAborted();
    if (outputName) return { success: false, text: "未确认交付。请核对 /work 直属文件、大小和类型，移除公式、外链、脚本或宏后重试。临时资料不能导出。" };
    return { success: false, text: "未能装载文件。请核对编号、类型、授权和可用额度，或去掉 renderIds 分别重试。照片请用随附的画面。" };
  }
}
