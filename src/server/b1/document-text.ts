/** B1 工作区文字提取。复杂格式在受限子进程解析，模型仅可按字符偏移分段读取真实正文。 */
import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { workspaceMimes } from "@/domain/b1/workspace";
import { ShopError } from "@/server/shops/http";

const extraction = z.strictObject({
  text: z.string().max(500000), units: z.int().nonnegative(), inspected: z.int().nonnegative(),
  limitations: z.array(z.string()), truncated: z.boolean(),
});

/** 提取可核验正文。超时、解密失败、扫描件和不支持的格式均不返回伪造的空文本。 */
export async function extractDocument(mime: string, bytes: Buffer, signal: AbortSignal): Promise<z.infer<typeof extraction>> {
  signal.throwIfAborted();
  if (mime.startsWith("text/") || mime === "application/json") {
    if (mime === "text/html") throw new ShopError(422, "旧版 HTML 成果只提供原件预览。");
    const part = bytes.subarray(0, 500000);
    try {
      const text = new TextDecoder("utf-8", { fatal: true }).decode(part, { stream: bytes.length > part.length });
      return { text, units: bytes.length, inspected: part.length, limitations: [], truncated: part.length < bytes.length };
    } catch { throw new ShopError(422, "请提供 UTF-8 编码的文本。"); }
  }
  const format = mime === workspaceMimes[".pdf"] ? "pdf" : mime === workspaceMimes[".docx"] ? "docx" : null;
  if (!format) throw new ShopError(422, "当前格式不支持文本提取，请使用对应的专用工具。");
  const script = join(process.cwd(), "scripts/b1-worker/extract-document.mts");
  const task = promisify(execFile)(process.execPath, [
    "--max-old-space-size=192", "--permission", ...(format === "pdf" ? ["--allow-addons"] : []), "--allow-fs-read=" + join(process.cwd(), "node_modules"),
    "--allow-fs-read=" + join(process.cwd(), "package.json"), script, format,
  ], { signal, timeout: 12000, maxBuffer: 4 * 1024 * 1024, killSignal: "SIGKILL", env: { NODE_ENV: "production" } });
  task.child.stdin?.on("error",
    /** 子进程提前结束时由退出结果决定失败原因，避免输入流悬空。 */
    (): void => { task.child.kill("SIGKILL"); },
  );
  task.child.stdin?.end(bytes);
  try {
    const { stdout } = await task;
    return extraction.parse(JSON.parse(stdout));
  } catch {
    signal.throwIfAborted();
    throw new ShopError(422, "原件可预览，但未能在提取限制内读取正文，请检查格式、加密状态或改用文本。");
  }
}
