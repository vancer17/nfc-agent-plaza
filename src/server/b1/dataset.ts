/**
 * B1 资料空间与本地统计进程的边界。业务层负责按本轮授权选择文件或缓存页，
 * 本模块限制单次解析和计算资源，隔离临时数据，返回可直接引用的小型结果。
 */
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import { scheduler } from "node:timers/promises";
import { promisify } from "node:util";
import { z } from "zod";
import type { B1Window } from "@/domain/b1/evidence";
import type { SheetCell } from "@/domain/b1/workbook";
import { workspaceFileLimit } from "@/domain/b1/workspace";
import { convertDocument } from "./document-conversion";
import { ShopError } from "@/server/shops/http";
import {
  aggregateDatasetSchema, comparePeriodsSchema, describeDatasetSchema,
  datasetLines, datasetLimits, datasetResultSchema, type DatasetJob, type DatasetKind, type DatasetResult,
} from "./dataset-schema";

export { aggregateDatasetSchema, comparePeriodsSchema, describeDatasetSchema, type DatasetKind, type DatasetResult };

/** 工作表目录和内部缓存分开处理，payload 不能写入模型回执。问题页只保留说明，不提供计算入口。 */
export interface DatasetSheet {
  sheet: string;
  rows: number;
  columns: number;
  payload: Buffer | null;
  issue?: string;
}

const sheetsSchema = z.object({ sheets: z.array(z.object({
  sheet: z.string(), rows: z.int().nonnegative(), columns: z.int().nonnegative(), issue: z.string().optional(),
})).max(datasetLimits.sheets) });
const failure = z.object({ status: z.union([z.literal(413), z.literal(422)]), message: z.string() });

/** 在独立目录运行原生 Node 子进程，按文件或单页交付结果，取消和超时后一并清除 AVA 临时源。 */
async function run<T>(bytes: Buffer, job: DatasetJob, signal: AbortSignal,
  receive: (dir: string, raw: unknown, deadline: AbortSignal) => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  if (!bytes.length || bytes.length > workspaceFileLimit) throw new ShopError(413, "表格为空或超过资料容量限制。");
  const dir = await mkdtemp(join(tmpdir(), "b1-sheet-"));
  const timeout = AbortSignal.timeout(12000);
  const deadline = AbortSignal.any([signal, timeout]);
  try {
    await writeFile(join(dir, "source"), bytes, { signal: deadline });
    await writeFile(join(dir, "job.json"), JSON.stringify(job), { signal: deadline });
    deadline.throwIfAborted();
    const root = process.cwd();
    const task = promisify(execFile)(process.execPath, [
      "--max-old-space-size=256", "--permission",
      ...(job.kind === "aggregate_dataset" || job.kind === "compare_periods" ? ["--allow-addons"] : []),
      "--allow-fs-read=" + dir, "--allow-fs-write=" + dir,
      "--allow-fs-read=" + join(root, "node_modules"), "--allow-fs-read=" + join(root, "package.json"),
      "--allow-fs-read=" + join(root, "src/domain/b1"), "--allow-fs-read=" + join(root, "src/server/b1/dataset-*.ts"),
      join(root, "src/server/b1/dataset-worker.ts"),
    ], { cwd: dir, env: { NODE_ENV: "production", HOME: dir, TMPDIR: dir }, killSignal: "SIGKILL", maxBuffer: 65536 });
    /** 取消时先中断本次 DuckDB 或解析进程，等待管道关闭后再删除临时目录。 */
    function cancel(): void { task.child.kill("SIGKILL"); }
    deadline.addEventListener("abort", cancel, { once: true });
    let raw: unknown;
    try {
      const { stdout } = await task;
      raw = JSON.parse(stdout);
    } finally {
      deadline.removeEventListener("abort", cancel);
    }
    const error = failure.safeParse(raw);
    if (error.success) throw new ShopError(error.data.status, error.data.message);
    deadline.throwIfAborted();
    return await receive(dir, raw, deadline);
  } catch (error) {
    signal.throwIfAborted();
    if (timeout.aborted) throw new ShopError(504, "本地表格处理超时，请缩小文件或查询范围。");
    if (error instanceof ShopError) throw error;
    console.error("[B1] 本地表格处理失败", error instanceof Error ? error.name : "unknown",
      error instanceof Error ? error.stack?.match(/^ +at .+$/gm)?.slice(0, 4) : undefined);
    throw new ShopError(502, "本地表格处理失败，请核对文件或缩小查询范围。");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** 一次解析 CSV 或多页 XLSX，逐页返回仅用于同轮授权复用的缓存。 */
export async function parseDatasets(title: string, bytes: Buffer, signal: AbortSignal, preview: boolean = false): Promise<DatasetSheet[]> {
  const extension = extname(title).toLowerCase();
  if (![".xlsx", ".xls", ".csv"].includes(extension)) throw new ShopError(415, "表格分析支持 CSV、XLS 或 XLSX 文件。");
  if (extension === ".xls") bytes = await convertDocument("xls", bytes, signal);
  return run(bytes, { kind: "parse", preview, format: extension === ".csv" ? "csv" : "xlsx" }, signal,
    /** 按子进程确认的顺序读取页，不将文件名和工作表名称解释为路径。 */
    async (dir: string, raw: unknown, deadline: AbortSignal): Promise<DatasetSheet[]> => {
      const pages = [];
      for (const [i, sheet] of sheetsSchema.parse(raw).sheets.entries()) {
        const payload = sheet.issue ? null : await readFile(join(dir, "page-" + i), { signal: deadline });
        pages.push({ ...sheet, payload });
      }
      return pages;
    },
  );
}

/** 只读已选择的合法页，按批还原评价原始列值，保留前导零和长编号。 */
export async function readDatasetRows(payload: Buffer, signal: AbortSignal): Promise<Record<string, SheetCell>[]> {
  const lines = datasetLines(payload);
  const headers = z.array(z.string()).parse(lines.next().value);
  const rows = [];
  for (const line of lines) {
    if (rows.length >= 5000) throw new ShopError(413, "评价工作表最多支持 5000 行。");
    if (rows.length % 128 === 0) {
      await scheduler.yield();
      signal.throwIfAborted();
    }
    const entries: [string, SheetCell][] = [];
    for (const [index, name] of headers.entries()) entries.push([name, line[index]]);
    rows.push(Object.fromEntries(entries));
  }
  return rows;
}

/** 在已绑定的当前页上执行获准的结构化查询，窗口默认取本轮统计口径。 */
export async function queryDataset(kind: DatasetKind, input: unknown, payload: Buffer,
  windows: { current: B1Window; previous: B1Window }, signal: AbortSignal): Promise<DatasetResult> {
  const schema = kind === "describe_dataset" ? describeDatasetSchema : kind === "aggregate_dataset" ? aggregateDatasetSchema : comparePeriodsSchema;
  const checked = schema.safeParse(input);
  if (!checked.success) throw new ShopError(422, "请核对数据集编号、指标、字段和时间窗口，不接受其他参数。");
  return run(payload, { kind, input: checked.data, windows }, signal,
    /** 只接收查询契约允许的回执，实际数据权限由调用方在返回前再次校验。 */
    async (_dir: string, raw: unknown): Promise<DatasetResult> => z.object({ result: datasetResultSchema }).parse(raw).result,
  );
}
