/** B1 自主计算的授权、原件读取和结算。工作台只按本轮资料版本发放只读副本，不执行模型程序。 */
import type { DatabaseSync } from "node:sqlite";
import type { AnalysisCommand } from "@/domain/b1/analysis";
import { executionLimits } from "@/domain/b1/execution";
import { workspaceFileLimit, workspaceMimes } from "@/domain/b1/workspace";
import { ShopError } from "@/server/shops/http";
import { prepareExports, storeExports } from "./analysis-export";
import { bindContextFile, digest, publish, writeChat } from "./chat-store";
import { isGroupScope } from "./group-scope";
import { checkContextFiles, readFileMeta } from "./run-materials";
import { finishComputation, reserveComputation } from "./run-resources";
import { saveResult } from "./run-results";
import { authorizedRun } from "./run-snapshot";
import { workspaceBytesIn } from "./workspace-store";

/** 锁内只核验当前授权并读写业务记录。耗时计算由执行服务在独立命名空间内完成。 */
export async function runAnalysis(token: string, command: AnalysisCommand): Promise<Response> {
  const { action, callId, fileIds, bytes } = command;
  if (bytes > executionLimits.toolInputBytes) throw new ShopError(413, "计算程序过长，请分段核对。");
  const products = action.op === "finish" && action.result.ok && action.result.artifact
    ? await prepareExports(action.result.artifact) : [];
  const result = writeChat(
    /** 取件与提交均复查本轮、精确文件版本和输入摘要，禁止串用调用编号。 */
    (db: DatabaseSync): Response | ShopError => {
      const run = authorizedRun(db, token);
      if (isGroupScope(run.scope)) throw new ShopError(403, "本次计算只支持单店会话。");
      if (!checkContextFiles(db, run)) return new ShopError(403, "资料授权已失效。");
      const hash = digest(JSON.stringify(["analyze_files", run.attempt, fileIds, command.digest, bytes]));
      const pending = db.prepare("SELECT digest,result FROM b1_run_tools WHERE run=? AND call_id=?").get(run.id, callId);
      if (action.op === "start" ? pending : pending?.digest !== hash || pending.result !== null) {
        throw new ShopError(409, "本次计算标识无效或已使用。");
      }
      const files = [];
      for (const id of fileIds) {
        const item = readFileMeta(db, run, id);
        // 图片只通过本轮经批准的原生视觉输入投递。目录、预览或语义索引都不能扩展原件权限。
        const extension = Object.keys(workspaceMimes).find(
          /** 扩展名由工作台的实际类型映射，原始标题不进入沙箱路径。 */
          (ext: string): boolean => workspaceMimes[ext] === item.mime,
        );
        if (!extension || item.mime.startsWith("image/") || item.size > workspaceFileLimit) {
          throw new ShopError(415, "该文件请使用资料阅读工具或本轮图片输入。");
        }
        if (action.op === "start") bindContextFile(db, run, id, item.version);
        files.push({ fileId: id, version: item.version, extension });
      }
      if (action.op === "start") {
        if (!reserveComputation(db, run, callId, "analyze_files", bytes)) throw new ShopError(429, "计算额度不足。");
        db.prepare("INSERT INTO b1_run_tools(run,call_id,digest) VALUES(?,?,?)").run(run.id, callId, hash);
        publish(db, run, { type: "progress", kind: "tool", text: files.length ? "正在读取资料并计算" : "正在核对计算结果" });
        return new Response(null, { status: 204 });
      }
      if (action.op === "read") {
        const file = files[action.index];
        if (!file) throw new ShopError(403, "文件不属于本次计算。");
        const data = workspaceBytesIn(db, run.owner, run.scope, { sessionId: run.session }, file.fileId);
        return new Response(new Uint8Array(data), { headers: { "Cache-Control": "no-store",
          "Content-Type": "application/octet-stream", "X-File-Extension": file.extension } });
      }
      const { ok, output } = action.result;
      const artifacts = products.length ? storeExports(db, run, products) : undefined;
      // 与正文阅读同样处理，程序和临时输出不作为永久经营结果归档。需要列依据时引用已核对的文件编号。
      const receipt = saveResult(db, run, "file", "资料计算", {}, {
        files: files.map(
          /** 只向原有回执结构提供已授权的来源标识。 */
          ({ fileId, version }): { fileId: string; version: number } => ({ fileId, version }),
        ),
        result: {
          status: ok ? "ready" : "unavailable", summary: ok ? "已执行资料计算。" : "本次计算未完成，可以修正后重试。",
          data: { output, artifacts }, coverage: { files: files.length }, limitations: [], truncated: false,
        },
      });
      finishComputation(db, run, callId, ok ? "completed" : "failed", receipt);
      db.prepare("UPDATE b1_run_tools SET result=? WHERE run=? AND call_id=?").run(receipt, run.id, callId);
      return new Response(receipt, { headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
    },
  );
  if (result instanceof ShopError) throw result;
  return result;
}
