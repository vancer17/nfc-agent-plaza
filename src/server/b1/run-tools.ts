/** B1 只读工具的会话授权、调用去重和可见来源。每次返回前复核凭证，原始资料只交给本轮执行进程。 */
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { executionLimits } from "@/domain/b1/execution";
import { ShopError } from "@/server/shops/http";
import { withShopDb } from "@/server/shops/store";
import { askSchema, contextSchema, createClarification } from "./chat-input";
import { chatSchema, digest, finish, publish, writeChat, type Run } from "./chat-store";
import { authorizedRun, prepareSnapshot } from "./run-snapshot";
import { runFiles } from "./workspace-store";

/** 根据受理时固定的输入决定工具目录，执行阶段重新核验。 */
export function toolScope(token: string): z.infer<typeof contextSchema> {
  return withShopDb(
    /** 目录发现允许在登记原生线程前完成，避免派发后才发现没有可用工具。 */
    (db: DatabaseSync): z.infer<typeof contextSchema> => {
      chatSchema(db);
      return contextSchema.parse(JSON.parse(authorizedRun(db, token, true).input));
    },
  );
}

/** 工具由固定注册表分派，模型只能提供经过该工具 Schema 校验的参数。 */
export type ReadTool =
  | { kind: "store"; name: string; input: object; execute: () => string }
  | { kind: "file"; name: string; input: { id: string } }
  | { kind: "ask"; name: string; input: z.infer<typeof askSchema> };

/** 在授权事务内登记工具结果和对应的可见摘要。 */
function record(db: DatabaseSync, run: Run, id: string, name: string, result: string, summary: string): string {
  if (Buffer.byteLength(result) > executionLimits.receiptBytes) throw new ShopError(413, "结果过多，请缩小查询范围。");
  db.prepare("UPDATE b1_run_tools SET result=? WHERE run=? AND call_id=?").run(result, run.id, id);
  publish(db, run, { type: "source", source: { id: randomUUID(), name, summary: summary.slice(0, 300) } });
  return result;
}

/** 当前尝试内同一调用只执行一次。仅经营查询需要在写事务外准备快照，追问直接终结本轮。 */
export async function runTool(token: string, callId: unknown, tool: ReadTool, signal: AbortSignal): Promise<string> {
  if (typeof callId !== "string" || !callId.trim() || callId.length > 200) throw new ShopError(422, "缺少本轮工具调用标识。");
  const hash = digest(JSON.stringify([tool.name, tool.input]));
  const pending = writeChat(
    /** 在限额内占用一次调用，拒绝改参重放和重复在途调用。 */
    (db: DatabaseSync): Run | string => {
      const run = authorizedRun(db, token);
      const prior = db.prepare("SELECT digest,result FROM b1_run_tools WHERE run=? AND call_id=?").get(run.id, callId);
      if (prior) {
        if (hash !== prior.digest || !prior.result) throw new ShopError(409, "本次工具调用标识已使用。");
        return String(prior.result);
      }
      const count = db.prepare("SELECT count(*) n FROM b1_run_tools WHERE run=?").get(run.id);
      if (Number(count?.n) >= executionLimits.tools) throw new ShopError(429, "本轮工具调用已达上限。");
      const input = contextSchema.parse(JSON.parse(run.input));
      if (tool.kind === "ask") {
        if (input.skip) throw new ShopError(403, "经营者已跳过追问。");
        finish(db, run, { status: "waiting", question: createClarification(tool.input), text: tool.input.title });
        return "问题已提交，等待经营者补充。";
      }
      db.prepare("INSERT INTO b1_run_tools(run,call_id,digest) VALUES(?,?,?)").run(run.id, callId, hash);
      publish(db, run, { type: "progress", kind: "tool", text: "正在核对" + tool.name });
      if (tool.kind === "file") {
        if (!input.files.includes(tool.input.id)) throw new ShopError(403, "请选择本轮授权的资料。");
        const [file] = runFiles(db, run.owner, run.scope, run.session, run.turn_id, tool.input.id);
        if (!file) throw new ShopError(410, "本轮资料已不可用。");
        const summary = file.title + "，版本 " + file.version + (file.truncated ? "，只读取了开头部分。" : "。");
        return record(db, run, callId, tool.name, JSON.stringify(file), summary);
      }
      return run;
    },
  );
  if (typeof pending === "string") return pending;
  if (tool.kind !== "store") throw new ShopError(409, "当前工具没有可执行的经营查询。");
  await prepareSnapshot(pending, signal);
  signal.throwIfAborted();
  const result = tool.execute();
  const { summary } = z.object({ summary: z.string().min(1) }).parse(JSON.parse(result));
  return writeChat(
    /** 快照生成期间可能已停止、失租或发生转店，失效时不发布来源或返回结果。 */
    (db: DatabaseSync): string => record(db, authorizedRun(db, token), callId, tool.name, result, summary),
  );
}
