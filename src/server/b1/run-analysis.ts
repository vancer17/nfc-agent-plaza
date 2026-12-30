/** B1 自主计算的授权、原件读取和结算。工作台只按本轮资料版本发放只读副本，不执行模型程序。 */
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
import { finishComputation, reserveComputation } from "./run-resources";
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

/** 锁内只核验当前授权并读写业务记录。原件转换在事务结束后运行，交付前复查授权和调用状态。 */
export async function runAnalysis(
  token: string, command: AnalysisCommand, signal: AbortSignal = AbortSignal.timeout(15000), productBytes?: Buffer,
): Promise<Response> {
  signal.throwIfAborted();
  const { action, callId, fileIds, bytes } = command;
  if (bytes > executionLimits.toolInputBytes) throw new ShopError(413, "计算程序过长，请分段核对。");
  if ((action.op === "deliver") !== Boolean(productBytes) || (action.op === "deliver" && fileIds.length)) {
    throw new ShopError(422, "交付请求与文件不符。");
  }
  /** 取件、转换后交付和提交共用授权校验。撤权导致的终态必须随事务提交。 */
  function current(db: DatabaseSync): { run: Run; hash: string } | ShopError {
    const run = authorizedRun(db, token);
    if (isGroupScope(run.scope) && (fileIds.length || action.op === "read" || action.op === "deliver")) {
      throw new ShopError(403, "跨店只允许核算已取得的数据。");
    }
    if (!checkContextFiles(db, run)) return new ShopError(403, "资料授权已失效。");
    const hash = digest(JSON.stringify(["analyze_files", run.attempt, fileIds, command.digest, bytes]));
    const pending = db.prepare("SELECT digest,result FROM b1_run_tools WHERE run=? AND call_id=?").get(run.id, callId);
    if (action.op === "start" ? pending : pending?.digest !== hash || pending.result !== null) {
      throw new ShopError(409, "本次计算标识无效或已使用。");
    }
    return { run, hash };
  }
  // 先核对租约和调用，再在写事务外校验实际内容。重新进入事务时复查来源，取消后不发布。
  if (action.op === "deliver") {
    const checked = writeChat(current);
    if (checked instanceof ShopError) throw checked;
  }
  const product = action.op === "deliver" && productBytes ? await prepareProduct(action.title, productBytes, signal) : undefined;
  signal.throwIfAborted();
  const result = writeChat(
    /** 核对输入顺序和确切版本，按需只取出一份原件。 */
    (db: DatabaseSync): Response | ShopError | RenderSource => {
      const state = current(db);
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
        if (action.op === "start") bindContextFile(db, run, id, item.version, "content");
        files.push({ fileId: id, version: item.version, extension });
      }
      if (action.op === "start") {
        if (!reserveComputation(db, run, callId, "analyze_files", bytes)) throw new ShopError(429, "计算额度不足。");
        db.prepare("INSERT INTO b1_run_tools(run,call_id,digest) VALUES(?,?,?)").run(run.id, callId, hash);
        publish(db, run, { type: "progress", kind: "tool", text: files.length ? "正在装载只读资料" : "正在检查交付文件" });
        return new Response(null, { status: 204 });
      }
      if (action.op === "read") {
        const file = files[action.index];
        if (!file) throw new ShopError(403, "文件不属于本次计算。");
        const data = workspaceBytesIn(db, run.owner, run.scope, { sessionId: run.session }, file.fileId);
        return action.asPdf ? { data, extension: file.extension } : download(data, file.extension);
      }
      const { ok, output } = action.op === "finish" ? action.result : { ok: true, output: "成果已登记。" };
      const artifacts = product ? storeExports(db, run, [product]) : undefined;
      // 与正文阅读同样处理，程序和临时输出不作为永久经营结果归档。需要列依据时引用已核对的文件编号。
      const receipt = saveResult(db, run, "file", "资料计算", {}, {
        files: files.map(
          /** 只向原有回执结构提供已授权的来源标识。 */
          ({ fileId, version }): { fileId: string; version: number } => ({ fileId, version }),
        ),
        result: {
          status: ok ? "ready" : "unavailable", summary: product ? "已登记成果。" : ok ? "已装载只读资料。" : "装载未完成，可以修正后重试。",
          data: { output, artifacts }, coverage: { files: files.length }, limitations: [], truncated: false,
        },
      });
      finishComputation(db, run, callId, ok ? "completed" : "failed", receipt);
      db.prepare("UPDATE b1_run_tools SET result=? WHERE run=? AND call_id=?").run(receipt, run.id, callId);
      return new Response(receipt, { headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
    },
  );
  if (result instanceof ShopError) throw result;
  if (result instanceof Response) return result;
  const pdf = await convertDocument({ asPdf: result.extension }, result.data, signal);
  signal.throwIfAborted();
  const checked = writeChat(current);
  if (checked instanceof ShopError) throw checked;
  return download(pdf, ".pdf");
}
