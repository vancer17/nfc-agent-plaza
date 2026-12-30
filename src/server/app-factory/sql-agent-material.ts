/**
 * 应用工厂的异步生成材料。图片与工作簿沿用已有脱敏边界，文档只抽取正文，
 * CSV 仅读首行字段。任何不可读附件都在受理任务前明确拒绝，不隐式丢弃。
 */
import { execFile } from "node:child_process";
import { extname, join } from "node:path";
import { promisify } from "node:util";
import { parse } from "csv-parse/sync";
import { z } from "zod";
import { factoryUploadLimit } from "../../domain/app-factory/model.ts";
import { sqlFileLimit } from "../../domain/app-factory/sql-model.ts";
import { RequestError } from "../request.ts";
import { factoryMaterial } from "./agent-material.ts";

/** 仅短期保存可投递的图块及文本，不保存原始文档和原文件名。 */
export interface SqlMaterial {
  images: string[];
  documents: string[];
}

/** 与工作台共用已发布的只读解析程序。它只接收 stdin 文档、受限堆内存和依赖只读权限。 */
async function documentText(bytes: Buffer, format: "pdf" | "docx", signal: AbortSignal): Promise<string> {
  const task = promisify(execFile)(process.execPath, [
    "--max-old-space-size=192", "--permission", ...(format === "pdf" ? ["--allow-addons"] : []),
    "--allow-fs-read=" + join(process.cwd(), "node_modules"), "--allow-fs-read=" + join(process.cwd(), "package.json"),
    join(process.cwd(), "scripts/b1-worker/extract-document.mts"), format,
  ], { signal, timeout: 12000, maxBuffer: 4 * 1024 * 1024, killSignal: "SIGKILL", env: { NODE_ENV: "production" } });
  task.child.stdin?.on("error",
    /** 文档异常导致解析器提前退出时终止管道，不打印资料原文。 */
    (): void => { task.child.kill("SIGKILL"); },
  );
  task.child.stdin?.end(bytes);
  const { stdout } = await task;
  return z.object({ text: z.string(), truncated: z.literal(false) }).parse(JSON.parse(stdout)).text;
}

/** 只传投递所需正文，含表格内容时遵循工作簿原有的元数据约束。 */
async function attachmentText(file: File, extension: string, signal: AbortSignal): Promise<string> {
  const bytes = Buffer.from(await file.arrayBuffer());
  signal.throwIfAborted();
  if (extension === ".docx" || extension === ".pdf") return documentText(bytes, extension.slice(1) === "pdf" ? "pdf" : "docx", signal);
  if (extension === ".csv") {
    const start = bytes.subarray(0, 16384);
    const text = new TextDecoder("utf8", { fatal: true }).decode(start, { stream: start.length < bytes.length });
    if (!/[\r\n]/.test(text) && start.length < bytes.length) throw new Error("表头过长");
    const first: unknown = parse(text, { to: 1, max_record_size: 4096, skip_empty_lines: true });
    const [headers] = z.tuple([z.array(z.string().trim().min(1).max(64)).min(1).max(64)]).parse(first);
    return JSON.stringify({ headers });
  }
  if (bytes.length > 64 * 1024) throw new RequestError(413, "文本附件过长，请只保留应用相关的部分。");
  return new TextDecoder("utf8", { fatal: true }).decode(bytes);
}

/** 顺序压缩图片和解析附件，限制单轮总材料大小。仅在任务有效期内复用返回值。 */
export async function sqlMaterial(files: File[], signal: AbortSignal): Promise<SqlMaterial> {
  signal.throwIfAborted();
  let size = 0;
  for (const file of files) size += file.size;
  if (files.length > sqlFileLimit || size > factoryUploadLimit) {
    throw new RequestError(413, "每次最多选择 " + sqlFileLimit + " 个附件，合计不超过 " + factoryUploadLimit / 1048576 + " MiB。");
  }
  const result: SqlMaterial = { images: [], documents: [] };
  let characters = 0, imageBytes = 0;
  for (const file of files) {
    if (!file.size) throw new RequestError(422, "附件为空，请更换后重试。");
    const extension = extname(file.name).toLowerCase();
    if ([".docx", ".pdf", ".txt", ".md", ".csv"].includes(extension)) {
      let text: string;
      try { text = (await attachmentText(file, extension, signal)).trim(); }
      catch (error) {
        signal.throwIfAborted();
        if (error instanceof RequestError) throw error;
        throw new RequestError(422, "无法读取附件，请检查是否加密，文本请使用 UTF-8 编码。");
      }
      if (!text || text.includes("\0")) throw new RequestError(422, "没有可用的文档正文。扫描件请改传清晰图片。");
      if ((characters += text.length) > 16000) throw new RequestError(413, "附件文字合计不能超过 16000 字，请精简内容。");
      result.documents.push(text);
    } else {
      const material = await factoryMaterial(file, signal);
      if (material.columns) result.documents.push(JSON.stringify({ columns: material.columns }));
      for (const image of material.images ?? []) {
        if ((imageBytes += image.length) > factoryUploadLimit) throw new RequestError(413, "压缩后图片仍过大，请减少数量。");
        result.images.push(image);
      }
    }
  }
  return result;
}
