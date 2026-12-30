/** C1 附加生成报价与确认。客户端只选同一轮的报价编号，绝不接收客户端金额或供应商参数。 */
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { generatedKind, type StudioQuote } from "../../domain/c1/studio.ts";
import type { Job } from "./jobs.ts";
import { turnInput } from "./storage.ts";

/** 模型只描述意图，受限工具根据固定供应商规格计算本次上限。 */
export const proposalSchema = z.object({
  kind: generatedKind, description: z.string().trim().min(1).max(4000),
  costFen: z.number().int().positive().max(100_000), currency: z.literal("CNY"),
  spec: z.record(z.string(), z.unknown()),
}).strict();
/** 服务端保存供应商请求以供确认后原样消费，生成素材编号由服务端签发。 */
export type Authorization = z.infer<typeof proposalSchema> & { assetId: string };

/** 确认期间保持会话的基础稿和选片不变，无支付能力的页面仍能回看已交付的版本。 */
export function pendingQuote(db: DatabaseSync, session: string): { request: string; quote: StudioQuote } | null {
  const record = db.prepare(`SELECT q.id, q.proposal, t.request FROM c1_charges q JOIN c1_turns t ON t.id=q.turn
    WHERE t.session=? AND q.state='waiting'`).get(session);
  if (!record) return null;
  const {kind,description,costFen,currency} = proposalSchema.parse(JSON.parse(String(record.proposal)));
  return { request: String(record.request), quote: { id: String(record.id), kind, description, costFen, currency } };
}

/** 同一内容账号下全部作品共同消耗配置的自动额度。未配置时为零，显式授权也计入累计。 */
export function quoteJob(db: DatabaseSync, job: Job, proposal: z.infer<typeof proposalSchema>, budgetFen: number, purpose?: StudioQuote["kind"]): void {
  if (turnInput(job).readOnly) throw new Error("只读请求不允许报价");
  const id = randomUUID();
  const now = Date.now();
  db.exec("BEGIN IMMEDIATE");
  try {
    const since = now - 86_400_000;
    db.prepare("DELETE FROM c1_past_cost WHERE authorized<?").run(since);
    const charged = db.prepare(`SELECT coalesce(sum(cost),0) AS total FROM (
      SELECT cost FROM c1_charges WHERE owner=? AND state IN ('approved','used') AND authorized>=?
      UNION ALL SELECT cost FROM c1_past_cost WHERE owner=?)`).get(job.owner, since, job.owner);
    // 仅允许由商户明确选定用途的操作消费自动额度。纯对话中的模型分类不授予消费权限。
    const automatic = purpose === proposal.kind && Number(charged?.total) + proposal.costFen <= budgetFen;
    const changed = db.prepare(`UPDATE c1_turns SET status=?,reply=? WHERE id=? AND status='running'`)
      .run(automatic ? "queued" : "completed", automatic ? "已在额度内安排生成…" : "这项生成有额外费用，请确认后继续。", job.id);
    if (changed.changes) {
      db.prepare(`INSERT INTO c1_charges(id,turn,owner,proposal,cost,state,authorized) VALUES (?,?,?,?,?,?,?)`)
        .run(id, job.id, job.owner, JSON.stringify(proposal), proposal.costFen,
          automatic ? "approved" : "waiting", automatic ? now : null);
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

/** 在请求事务内完成决定和入队。旧回执和双击不能影响另一个待确认任务。 */
export function decideQuote(db: DatabaseSync, session: string, request: string, quoteId: string, approve: boolean): boolean {
  const result = db.prepare(`UPDATE c1_charges SET state=?,authorized=? WHERE id=? AND state='waiting'
    AND turn=(SELECT id FROM c1_turns WHERE session=? AND request=?) RETURNING turn`)
    .get(approve ? "approved" : "declined", approve ? Date.now() : null, quoteId, session, request);
  if (!result) return false;
  db.prepare("UPDATE c1_turns SET status=?, reply=? WHERE id=?")
    .run(approve ? "queued" : "stopped", approve ? "已确认，等待生成…" : "已放弃本次生成，未产生额外生成费用。", result.turn);
  return true;
}

/** 在调用供应商之前一次性消费授权。若进程意外退出不重放，也不在状态未知时返还自动额度。 */
export function consumeAuthorization(db: DatabaseSync, job: Job): Authorization | undefined {
  const record = db.prepare(`UPDATE c1_charges SET state='used',authorized=? WHERE turn=? AND owner=?
    AND state='approved' AND EXISTS (SELECT 1 FROM c1_turns WHERE id=? AND status='running')
    RETURNING proposal,id`).get(Date.now(),job.id,job.owner,job.id);
  if (!record) return undefined;
  return { ...proposalSchema.parse(JSON.parse(String(record.proposal))), assetId:"g-" + record.id };
}

/** 作品移除时只保留尚在额度窗口内的费用，不留媒体、授权内容或任务引用。 */
export function releaseQuotes(db: DatabaseSync, session: string): void {
  const turns = "SELECT id FROM c1_turns WHERE session=?";
  db.prepare(`INSERT INTO c1_past_cost(owner,cost,authorized) SELECT owner,cost,authorized
    FROM c1_charges WHERE state='used' AND authorized>=? AND turn IN (${turns})`).run(Date.now() - 86_400_000, session);
  db.prepare(`DELETE FROM c1_generations WHERE charge IN (SELECT id FROM c1_charges WHERE turn IN (${turns}))`).run(session);
  db.prepare(`DELETE FROM c1_charges WHERE turn IN (${turns})`).run(session);
}
