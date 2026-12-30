/** B1 工作区文字提取。复杂格式在受限子进程解析，模型仅可按字符偏移分段读取真实正文。 */
import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { workspaceMimes } from "@/domain/b1/workspace";
import { convertDocument } from "./document-conversion";
import { decodeMaterial } from "./dataset-encoding";
import { ShopError } from "@/server/shops/http";

const extraction = z.strictObject({
  text: z.string().max(500000), units: z.int().nonnegative(), inspected: z.int().nonnegative(),
  limitations: z.array(z.string()), truncated: z.boolean(),
  emptyPages: z.array(z.int().positive().max(100)).optional(),
});

/** 文本按字节、演示和 PDF 按页、Word 按段统计原件覆盖范围。 */
type DocumentText = Omit<z.infer<typeof extraction>, "emptyPages"> & { unit: "段" | "页" | "字节" };

/** 文字层不足时在本地按页尝试 OCR。识别失败不能吞掉其余页面已经读到的内容。 */
async function scannedPages(doc: DocumentText, pages: number[], bytes: Buffer, signal: AbortSignal): Promise<void> {
  let count = 0;
  try {
    const result = await convertDocument("pdf", bytes, signal, pages);
    const candidates = z.array(z.object({ page: z.int(), text: z.string().max(20000) })).max(4).parse(JSON.parse(result.toString()));
    for (const candidate of candidates) {
      if (!pages.includes(candidate.page)) continue;
      const fragment = "第 " + candidate.page + " 页【本地 OCR，数字需核实】\n" + candidate.text + "\n";
      if (doc.text.length + fragment.length > 500000) { doc.truncated = true; break; }
      doc.text += fragment;
      count++;
    }
  } catch { signal.throwIfAborted(); }
  if (count) doc.limitations.push("扫描页由本地 OCR 识别，需对照原件核实关键数字。");
  if (count < pages.length) doc.limitations.push("已检查页面中有 " + (pages.length - count) + " 页未取得文字。");
}

/** 提取可核验正文。超时、解密失败和不支持的格式均不返回伪造的空文本。 */
export async function extractDocument(mime: string, bytes: Buffer, signal: AbortSignal): Promise<DocumentText> {
  signal.throwIfAborted();
  if (mime.startsWith("text/") || mime === "application/json") {
    if (mime === "text/html") throw new ShopError(422, "旧版 HTML 成果只提供原件预览。");
    try {
      const text = decodeMaterial(bytes);
      return { text, units: bytes.length, inspected: bytes.length, unit: "字节", limitations: [], truncated: false };
    } catch { throw new ShopError(422, "文本编码无效，请使用 UTF-8、带 BOM 的 UTF-16 或 GB18030。"); }
  }
  let format: "pdf" | "docx" | "pptx";
  if (mime === workspaceMimes[".pdf"]) format = "pdf";
  else if (mime === workspaceMimes[".doc"] || mime === workspaceMimes[".docx"]) format = "docx";
  else if (mime === workspaceMimes[".ppt"] || mime === workspaceMimes[".pptx"]) format = "pptx";
  else throw new ShopError(422, "当前格式不支持文本提取。");
  const legacy = mime === workspaceMimes[".doc"] || mime === workspaceMimes[".ppt"];
  if (legacy) bytes = await convertDocument(format === "docx" ? "doc" : "ppt", bytes, signal);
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
    const { emptyPages, ...data } = extraction.parse(JSON.parse(stdout));
    const result: DocumentText = { ...data, unit: format === "docx" ? "段" : "页" };
    if (legacy) result.limitations.push("依据旧版 Office 原件的离线转换副本读取，未核对版式。");
    if (emptyPages?.length) await scannedPages(result, emptyPages, bytes, signal);
    return result;
  } catch {
    signal.throwIfAborted();
    throw new ShopError(422, "原件可预览，但未能在提取限制内读取正文，请检查格式、加密状态或改用文本。");
  }
}
