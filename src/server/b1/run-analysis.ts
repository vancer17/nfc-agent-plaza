/** B1 自主计算的授权、原件读取和结算。工作台只按本轮资料版本发放只读副本，不执行模型程序。 */
import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { AnalysisCommand } from "@/domain/b1/analysis";
import { executionLimits } from "@/domain/b1/execution";
import { workspaceFileLimit, workspaceMimes } from "@/domain/b1/workspace";
import { ShopError } from "@/server/shops/http";
import { prepareProduct } from "./analysis-product";
import { storeExports } from "./analysis-export";
import { bindContextFile, digest, publish, writeChat, type Run } from "./chat-store";
import { convertDocument } from "./document-conversion";
import { isGroupScope } from "./group-scope";
import { checkContextFiles, readFileMeta } from "./run-materials";
import { finishComputation, reserveComputation, trackTool } from "./run-resources";
import { saveResult } from "./run-results";
import { authorizedRun } from "./run-snapshot";
import { workspaceBytesIn } from "./workspace-store";

/** 已验权的临时输入。转换后只返回只读副本，不登记为新版本。 */
interface RenderSource { data: Buffer; extension: string }

/** 内部下载只使用系统分配的扩展名，禁止代理缓存任何商户原件或派生副本。 */
function download(data: Buffer, extension: string): Response {
  return new Response(new Uint8Array(data), { headers: { "Cache-Control": "no-store",
    "Content-Type": "application/octet-stream", "X-File-Extension": extension } });
}

/** 在授权失效时将撤权终态提交给调用方，避免抛出异常导致事务回滚。 */
function current(db: DatabaseSync, token: string): Run | ShopError {
  const run = authorizedRun(db, token);
  if (isGroupScope(run.scope)) throw new ShopError(403, "跨店只允许核算已取得的数据。");
  return checkContextFiles(db, run) ? run : new ShopError(403, "资料授权已失效。");
}

/** 装载和交付共用工具的单轮预算与并发上限。 */
function begin(db: DatabaseSync, run: Run, command: AnalysisCommand, hash: string, cached?: string): void {
  if (!reserveComputation(db, run, command.callId, "analyze_files", command.bytes)) throw new ShopError(429, "计算额度不足。");
  trackTool(db, run, command.callId, hash, cached);
}

/** 交付回执只在受权的同一运行内有效。 */
function receipt(text: string): Response {
  return new Response(text, { headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
}

/** 工作台按收到的原始字节认定同轮重试，避免重编码、归档或重新分配版本。结果未知时仅按原调用取回执。 */
async function deliver(
  token: string, command: AnalysisCommand, title: string, data: Buffer | string, signal: AbortSignal,
): Promise<Response> {
  const checksum = typeof data === "string" ? data : createHash("sha256").update(data).digest("hex");
  const { callId } = command;
  const pending = writeChat(
    /** 在开始校验前占用执行位。同编号换件、正在校验的重复请求、缺失的回执都不触发新写入。 */
    (db: DatabaseSync): Run | ShopError | string => {
      const run = current(db, token);
      if (run instanceof ShopError) return run;
      const hash = digest(JSON.stringify(["deliver", run.attempt, title, checksum, command.digest, command.bytes]));
      const prior = db.prepare("SELECT digest,result FROM b1_run_tools WHERE run=? AND call_id=?").get(run.id, callId);
      if (prior) {
        if (prior.digest !== hash || !prior.result) throw new ShopError(409, "本次交付未完成或调用标识已使用。");
        return String(prior.result);
      }
      if (typeof data === "string") throw new ShopError(404, "未找到本次交付回执。");
      const same = db.prepare("SELECT result FROM b1_run_tools WHERE run=? AND digest=? AND (result IS NULL OR result!='') LIMIT 1")
        .get(run.id, hash);
      if (same && !same.result) throw new ShopError(409, "同一文件仍在校验。");
      const cached = same ? String(same.result) : undefined;
      begin(db, run, command, hash, cached);
      if (cached) {
        finishComputation(db, run, callId, "cached", cached);
        return cached;
      }
      publish(db, run, { type: "progress", kind: "tool", text: "正在检查交付文件" });
      return run;
    },
  );
  if (pending instanceof ShopError) throw pending;
  if (typeof pending === "string") return receipt(pending);
  try {
    if (typeof data === "string") throw new ShopError(409, "交付内容缺失。");
    const product = await prepareProduct(title, data, signal);
    signal.throwIfAborted();
    const result = writeChat(
      /** 交付前复查租约和来源，归档、计量和可重取的回执同时提交。 */
      (db: DatabaseSync): string | ShopError => {
        const run = current(db, token);
        if (run instanceof ShopError) return run;
        const artifacts = storeExports(db, run, [product]);
        const text = saveResult(db, run, "file", "资料计算", {}, {
          files: [], result: { status: "ready", summary: "已登记成果。", data: { output: "成果已登记。", artifacts },
            coverage: { files: 0 }, limitations: [], truncated: false },
        });
        finishComputation(db, run, callId, "completed", text);
        return text;
      },
    );
    if (result instanceof ShopError) throw result;
    return receipt(result);
  } catch (error) {
    writeChat(
      /** 失败或中止只结算尚未结束的原请求，不撤销已经提交的成果。 */
      (db: DatabaseSync): void => finishComputation(db, pending, callId, "failed", ""),
    );
    throw error;
  }
}

/** 锁内只核验当前授权并读写业务记录，原件转换和内容校验在事务外执行。 */
export async function runAnalysis(
  token: string, command: AnalysisCommand, signal: AbortSignal = AbortSignal.timeout(15000), productBytes?: Buffer,
): Promise<Response> {
  signal.throwIfAborted();
  const { action, callId, fileIds, bytes } = command;
  if (bytes > executionLimits.toolInputBytes) throw new ShopError(413, "计算程序过长，请分段核对。");
  if ((action.op !== "deliver" && productBytes) ||
      ((action.op === "deliver" || action.op === "receipt") && fileIds.length)) {
    throw new ShopError(422, "交付请求与文件不符。");
  }
  if (action.op === "deliver") {
    if (!productBytes) throw new ShopError(422, "缺少交付文件。");
    return deliver(token, command, action.title, productBytes, signal);
  }
  if (action.op === "receipt") return deliver(token, command, action.title, action.checksum, signal);
  /** 取件及转换后重复校验租约与资料版本。 */
  function loading(db: DatabaseSync): { run: Run; hash: string } | ShopError {
    const run = current(db, token);
    if (run instanceof ShopError) return run;
    const hash = digest(JSON.stringify(["analyze_files", run.attempt, fileIds, command.digest, bytes]));
    const pending = db.prepare("SELECT digest,result FROM b1_run_tools WHERE run=? AND call_id=?").get(run.id, callId);
    if (action.op === "start" ? pending : pending?.digest !== hash || pending.result !== null) {
      throw new ShopError(409, "本次计算标识无效或已使用。");
    }
    return { run, hash };
  }
  const result = writeChat(
    /** 核对输入顺序和确切版本，按需只取出一份原件。 */
    (db: DatabaseSync): Response | ShopError | RenderSource => {
      const state = loading(db);
      if (state instanceof ShopError) return state;
      const { run, hash } = state;
      const files = [];
      for (const id of fileIds) {
        const item = readFileMeta(db, run, id);
        // 商户照片只通过授权视觉输入传递。已发布并受版本检查的成果图可作为编辑原件重新装载。
        const extension = Object.keys(workspaceMimes).find(
          /** 扩展名由工作台的实际类型映射，原始标题不进入沙箱路径。 */
          (ext: string): boolean => workspaceMimes[ext] === item.mime,
        );
        if (!extension || (item.mime.startsWith("image/") && item.kind !== "result") || item.size > workspaceFileLimit) {
          throw new ShopError(415, "该文件请使用资料阅读工具或本轮图片输入。");
        }
        if (action.op === "start") bindContextFile(db, run, id, item.version);
        files.push({ fileId: id, version: item.version, extension });
      }
      if (action.op === "start") {
        if (!files.length) throw new ShopError(422, "请选择装载的资料。");
        begin(db, run, command, hash);
        publish(db, run, { type: "progress", kind: "tool", text: "正在装载只读资料" });
        return new Response(null, { status: 204 });
      }
      if (action.op === "read") {
        const file = files[action.index];
        if (!file) throw new ShopError(403, "文件不属于本次计算。");
        const data = workspaceBytesIn(db, run.owner, run.scope, { sessionId: run.session }, file.fileId);
        return action.asPdf ? { data, extension: file.extension } : download(data, file.extension);
      }
      // 暂存目录对原生命令不可见。未发布的装载不产生内容依赖，也不清除以前已读的标记。
      if (action.op === "ready") return new Response(null, { status: 204 });
      if (!action.result.ok) {
        finishComputation(db, run, callId, "failed", "");
        return new Response(null, { status: 204 });
      }
      const { output } = action.result;
      // 与正文阅读同样处理，程序和临时输出不作为永久经营结果归档。需要列依据时引用已核对的文件编号。
      const text = saveResult(db, run, "file", "资料计算", {}, {
        files: files.map(
          /** 只向原有回执结构提供已授权的来源标识。 */
          ({ fileId, version }): { fileId: string; version: number } => ({ fileId, version }),
        ),
        result: {
          status: "ready", summary: "已装载只读资料。",
          data: { output }, coverage: { files: files.length }, limitations: [], truncated: false,
        },
      });
      finishComputation(db, run, callId, "completed", text);
      return receipt(text);
    },
  );
  if (result instanceof ShopError) throw result;
  if (result instanceof Response) return result;
  const pdf = await convertDocument({ asPdf: result.extension }, result.data, signal);
  signal.throwIfAborted();
  const checked = writeChat(loading);
  if (checked instanceof ShopError) throw checked;
  return download(pdf, ".pdf");
}
