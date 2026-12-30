/** B1 原件离线转换。只传单个版本，不传业务环境、密钥及用户文件名，转换进程组与副本随任务回收。 */
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { workspaceFileLimit } from "@/domain/b1/workspace";
import { ShopError } from "@/server/shops/http";
import { validateWorkspaceFormat } from "./workspace-format";

/** 旧版 Office 可转现代格式，扫描页只返回 OCR 文字。需要核对版面时可将 Office 原件渲染成只读 PDF。 */
export async function convertDocument(
  format: "xls" | "doc" | "ppt" | "pdf" | { asPdf: string }, bytes: Buffer, signal: AbortSignal, pages: number[] = [],
): Promise<Buffer> {
  signal.throwIfAborted();
  if (!bytes.length || bytes.length > workspaceFileLimit) throw new ShopError(413, "原件为空或超过资料容量限制。");
  const render = typeof format === "object";
  if (render) {
    if (!/^\.(docx?|pptx?|xlsx?)$/.test(format.asPdf)) throw new ShopError(415, "仅支持将 Office 原件转换为 PDF。");
    // 兼容早期已上传的原件时也先检查类型、加密状态和解压预算。
    validateWorkspaceFormat(format.asPdf, bytes);
  }
  const extension = render ? format.asPdf.slice(1) : format;
  const args = render ? ["pdf"] : pages.slice(0, 4).map(String);
  const cwd = await mkdtemp(join(tmpdir(), "b1-office-"));
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(12000)]);
  try {
    const source = join(cwd, "source." + extension);
    await writeFile(source, bytes, { signal: deadline, mode: 0o600 });
    deadline.throwIfAborted();
    const script = join(process.cwd(), "scripts/b1-worker/convert-document.py");
    const child = spawn("/usr/bin/python3", ["-I", script, extension, ...args], {
      cwd, detached: true, stdio: ["ignore", "pipe", "ignore"],
      env: { NODE_ENV: "production", HOME: cwd, TMPDIR: cwd, PATH: "/usr/bin:/bin", LANG: "C.UTF-8", OMP_THREAD_LIMIT: "1" },
    });
    /** 进程及渲染工具一起停止，避免取消后继续持有原件。 */
    function stop(): void {
      if (child.pid) {
        try { process.kill(-child.pid, "SIGKILL"); } catch { /* 已退出 */ }
      }
    }
    deadline.addEventListener("abort", stop, { once: true });
    try {
      const output: Buffer[] = [];
      let size = 0;
      await new Promise<void>(
        /** 只接收有界的 OCR 输出，拒绝部分转换及非零退出。 */
        (resolve, reject): void => {
          child.stdout.on("data",
            /** 限制标准输出，控制扫描页文字总量。 */
            (chunk: Buffer): void => {
              size += chunk.length;
              if (size > 512 * 1024) stop();
              else output.push(chunk);
            },
          );
          child.on("error", reject);
          child.on("close",
            /** 等待管道关闭后再清理目录。 */
            (code: number | null): void => code === 0 ? resolve() : reject(new Error("未能转换原件")),
          );
        },
      );
      deadline.throwIfAborted();
      if (format === "pdf") return Buffer.concat(output);
      const result = await readFile(render ? join(cwd, "source.pdf") : source + "x", { signal: deadline });
      if (result.length > workspaceFileLimit || (render && result.toString("ascii", 0, 5) !== "%PDF-")) {
        throw new Error("转换副本超限或格式不符");
      }
      return result;
    } finally {
      deadline.removeEventListener("abort", stop);
      stop();
    }
  } catch {
    signal.throwIfAborted();
    if (deadline.aborted) throw new ShopError(504, "原件转换超时，请拆分内容后重试。");
    throw new ShopError(422, "未能离线转换原件，请核对格式或加密状态，也可另存为新版 Office 格式。");
  } finally { await rm(cwd, { recursive: true, force: true }); }
}
