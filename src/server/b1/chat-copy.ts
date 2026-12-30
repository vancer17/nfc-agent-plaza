/** B1 会话命名和空白页推荐。工作台在门店库内登记、领取和核验结果，只有执行服务能访问模型。 */
import "server-only";
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { starterQuestionsSchema, type StarterResponse } from "@/domain/b1/chat-copy";
import type { B1Period } from "@/domain/b1/diagnosis";
import { copyJobSchema, type CopyJob, type CopyResult } from "@/domain/b1/execution";
import { readShopJson, sameShopOrigin, shopEndpoint, ShopError } from "@/server/shops/http";
import { diagnosisCapabilities } from "./capabilities";
import { writeChat } from "./chat-store";
import { chatContext, currentScope } from "./group-scope";
import { copyWindowMs } from "./history-store";
import { reserveCopyTransfer } from "./run-resources";
import { starterContext } from "./starter-context";
import { validAsOf, validPeriod } from "./validation";

const starterRequest = z.strictObject({ period: z.string(), asOf: z.string(), processorId: copyJobSchema.shape.processorId });
const cacheMs = 2 * 60 * 60_000;
const retryAfterMs = 5 * 60_000;
// 给已领取任务留下完整的模型处理及回传时间，临近过期直接使用本地内容。
const pickupMs = copyWindowMs - 20_000;

/** 只有已登录经营者可为当前门店和周期发起推荐。客户端不能指定提示词、会话或历史材料。 */
export function postStarters(request: Request, shopId?: string): Promise<Response> {
  return shopEndpoint(
    /** 先校验来源与主体，入库时再检查范围。 */
    async (): Promise<Response> => {
      sameShopOrigin(request);
      const { owner, scope } = chatContext(request, shopId);
      const parsed = starterRequest.safeParse(await readShopJson(request));
      if (!parsed.success) throw new ShopError(422, "请核对诊断周期与模型。");
      const { processorId, period } = parsed.data;
      if (processorId !== diagnosisCapabilities().processor?.id) throw new ShopError(409, "诊断服务已变更，请刷新页面。");
      return Response.json(starters(owner, scope, validPeriod(period), validAsOf(parsed.data.asOf), processorId));
    },
  );
}

/** 先返回相关问题。重复打开、多个标签页和刷新复用同一任务，资料类别、周期或接收方变化时替换。 */
function starters(owner: string, scope: string, period: B1Period, asOf: Date, processorId: string): StarterResponse {
  return writeChat(
    /** 只存展示所需的粗粒度类别。失败不阻止店主提问，也不在每次轮询中重新申请生成。 */
    (db: DatabaseSync): StarterResponse => {
      if (!currentScope(db, owner, scope)) throw new ShopError(409, "可查看的门店已变化。");
      const now = Date.now();
      const { input, questions } = starterContext(db, owner, scope, period, asOf);
      // 历史草稿严格按原截止时间选题，不让历史时间切换替换当前门店的缓存或触发批量生成。
      if (now - asOf.getTime() > cacheMs) return { questions, pending: false };
      const row = db.prepare(`SELECT questions,requested_ms,input FROM b1_starter_sets
        WHERE owner=? AND scope=? AND period=? AND processor=?`).get(owner,scope,period,processorId);
      if (row) {
        const age = now - Number(row.requested_ms);
        // 邻近截止时间反复切换只显示各自的本地建议，避免让两个页面互相覆盖或不停发起生成。
        if (row.input !== input && age < retryAfterMs) return { questions, pending: false };
        if (row.questions === null && age < copyWindowMs) return { questions, pending: true };
        if (row.questions && row.input === input && age < cacheMs) {
          const stored = starterQuestionsSchema.safeParse(JSON.parse(String(row.questions)));
          if (stored.success) return { questions: stored.data, pending: false };
        }
        if (age < retryAfterMs) return { questions, pending: false };
      }
      db.prepare("DELETE FROM b1_starter_sets WHERE requested_ms<=?").run(now-cacheMs);
      db.prepare(`INSERT INTO b1_starter_sets(owner,scope,period,id,processor,input,requested_ms)
        VALUES(?,?,?,?,?,?,?) ON CONFLICT(owner,scope,period) DO UPDATE SET id=excluded.id,processor=excluded.processor,
          input=excluded.input,requested_ms=excluded.requested_ms,claimed_ms=NULL,questions=NULL`)
        .run(owner,scope,period,randomUUID(),processorId,input,now);
      return { questions, pending: true };
    },
  );
}

/** 只读取首轮文字。仅可安全续聊且没有文件依赖时才附回答片段，不重发附件、许可、位置或工具回执。 */
function claimTitle(db: DatabaseSync, processorId: string, now: number): CopyJob | null {
  const row = db.prepare(`SELECT r.id,r.session,r.owner,r.scope,json_extract(r.input,'$.processorId') processor,
      json_extract(r.input,'$.message') question,json_array_length(r.input,'$.files') files,
      json_array_length(r.input,'$.images') pictures,
      CASE WHEN c.files='[]' THEN json_extract(r.visible,'$.answer') END AS answer
    FROM b1_session_management g JOIN b1_runs r ON r.seq=(
      SELECT seq FROM b1_runs WHERE session=g.session AND status='done' ORDER BY seq LIMIT 1)
    LEFT JOIN b1_session_context c ON c.run=r.id AND c.session=r.session
    WHERE g.title_state='copy_pending' AND g.requested_ms>? AND g.deleted_at IS NULL AND r.status='done'
    ORDER BY g.requested_ms LIMIT 1`).get(now-pickupMs);
  if (!row) return null;
  const input = JSON.stringify({
    问题: Array.from(String(row.question)).slice(0, 800).join(""),
    回答: row.answer ? Array.from(String(row.answer)).slice(0, 300).join("") : undefined,
    附件: row.pictures ? "图片" : row.files ? "文件" : undefined,
  });
  const job = copyJobSchema.safeParse({ id: row.id, processorId, kind: "title", input });
  const allowed = job.success && row.processor === processorId && currentScope(db, String(row.owner), String(row.scope))
    && reserveCopyTransfer(db, now);
  db.prepare("UPDATE b1_session_management SET title_state=? WHERE session=?")
    .run(allowed ? "copy_running" : "fallback",row.session);
  return allowed ? job.data : null;
}

/** 展示任务由独立槽一次性领取。优先命名，失联不重发，过期记录按本地结果显示。 */
export function claimCopy(processorId: string): CopyJob | null {
  if (diagnosisCapabilities().processor?.id !== processorId) return null;
  return writeChat(
    /** 授权、传输预留与领取在同一事务提交，不跨网络持有写锁。 */
    (db: DatabaseSync): CopyJob | null => {
      const now = Date.now();
      const title = claimTitle(db, processorId, now);
      if (title) return title;
      const row = db.prepare(`SELECT id,owner,scope,input FROM b1_starter_sets WHERE claimed_ms IS NULL
        AND requested_ms>? AND processor=? ORDER BY requested_ms LIMIT 1`).get(now-pickupMs,processorId);
      if (!row) return null;
      const allowed = currentScope(db, String(row.owner), String(row.scope)) && reserveCopyTransfer(db,now);
      db.prepare("UPDATE b1_starter_sets SET claimed_ms=?,questions=? WHERE id=?").run(now,allowed ? null : "[]",row.id);
      return allowed ? { id: String(row.id), processorId, kind: "starters", input: String(row.input) } : null;
    },
  );
}

/** 只接收同一接收方已领取的任务。手动改名、删除、过期、门店变更和重复回传都不会改写现有结果。 */
export function finishCopy(id: string, processorId: string, result: CopyResult | null): void {
  if (diagnosisCapabilities().processor?.id !== processorId) return;
  writeChat(
    /** 任务键分别绑定原始业务轮次或本批推荐，不使用执行端提供的用户或门店标识。 */
    (db: DatabaseSync): void => {
      const since = Date.now() - copyWindowMs;
      if (!result || result.kind === "title") {
        const row = db.prepare(`SELECT r.session,r.owner,r.scope FROM b1_runs r
          JOIN b1_session_management g ON g.session=r.session
          WHERE r.id=? AND json_extract(r.input,'$.processorId')=? AND g.title_state='copy_running'
            AND g.requested_ms>? AND g.deleted_at IS NULL
            AND r.seq=(SELECT min(seq) FROM b1_runs WHERE session=r.session AND status='done')`).get(id,processorId,since);
        if (row) {
          const title = currentScope(db,String(row.owner),String(row.scope)) ? result?.title : undefined;
          db.prepare(`UPDATE b1_session_management SET title_state=?,display_title=?,requested_ms=NULL
            WHERE session=?`).run(title ? "generated" : "fallback",title ?? null,row.session);
          return;
        }
      }
      if (!result || result.kind === "starters") {
        const row = db.prepare(`SELECT owner,scope FROM b1_starter_sets WHERE id=? AND processor=?
          AND claimed_ms IS NOT NULL AND questions IS NULL AND requested_ms>?`).get(id,processorId,since);
        if (!row) return;
        const questions = currentScope(db,String(row.owner),String(row.scope)) ? result?.questions : undefined;
        db.prepare("UPDATE b1_starter_sets SET questions=? WHERE id=?").run(JSON.stringify(questions ?? []),id);
      }
    },
  );
}
