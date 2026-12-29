/** B1 工作台侧任务领取与检查点。每次写入同时核对当前归属、尝试代次、票据与有效期限。 */
import { randomBytes } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { b1MaxConcurrency, getServerRuntimeConfig } from "@/config/runtime";
import { executionLimits, type Control, type ExecutionRequest, type Job, type RunReport } from "@/domain/b1/execution";
import { ShopError } from "@/server/shops/http";
import { currentScope } from "./group-scope";
import { reserveGenerationIn } from "./private-inputs";
import { executionInput } from "./chat-input";
import { digest, expireRun, finish, publish, readRun, writeChat, type Run } from "./chat-store";
import { currentImages, recordPacket, requireDelivery } from "./run-images";
import { cleanupSnapshots } from "./run-snapshot";

/** 允许心跳短暂抖动，过期后不能通过下一次续租恢复权限。 */
const leaseMs = 15000;

/** 单次领取在写锁内完成。全局最多四个执行槽，每个经营者同时最多一个在途任务。 */
export function claimJob(): Job | null {
  return writeChat(
    /** 回收超时状态后按受理顺序领取，已发出模型请求的运行不再重新派发。 */
    (db: DatabaseSync): Job | null => {
      const now = Date.now();
      const stale = db.prepare(`SELECT id FROM b1_runs WHERE status IN ('accepted','running','stopping')
        AND (deadline_ms<=? OR (status<>'accepted' AND until_ms<=?)) ORDER BY seq LIMIT 32`).all(now, now);
      for (const row of stale) expireRun(db, readRun(db, String(row.id)), now);
      const count = db.prepare("SELECT count(*) n FROM b1_runs WHERE status IN ('running','stopping') AND until_ms>?").get(now);
      if (Number(count?.n) >= b1MaxConcurrency) return null;
      const row = db.prepare(`SELECT r.id FROM b1_runs r WHERE r.deadline_ms>? AND
        (r.status='accepted' OR (r.status='running' AND r.thread IS NULL AND r.until_ms<=? AND r.attempt<?))
        AND NOT EXISTS(SELECT 1 FROM b1_runs other WHERE other.owner=r.owner
          AND other.status IN ('running','stopping') AND other.until_ms>?) ORDER BY r.seq LIMIT 1`).get(now, now, executionLimits.attempts, now);
      if (!row) return null;
      const run = readRun(db, String(row.id));
      if (!currentScope(db, run.owner, run.scope)) {
        finish(db, run, { status: "failed", code: "scope_changed", text: "门店范围已变更，请刷新后重试。" });
        return null;
      }
      let context;
      try { context = executionInput(db, run); }
      catch (error) {
        if (!(error instanceof ShopError)) throw error;
        finish(db, run, { status: "failed", code: "source_unavailable", text: error.message });
        return null;
      }
      if (context.processorId !== getServerRuntimeConfig().b1.processor?.id) {
        finish(db, run, { status: "failed", code: "processor_changed", text: "主模型接收方已变化，请刷新页面后核对。" });
        return null;
      }
      const ticket = randomBytes(32).toString("hex"), access = "run_" + randomBytes(32).toString("hex");
      const deadline = run.attempt ? run.deadline_ms : now + executionLimits.timeoutMs;
      db.prepare(`UPDATE b1_runs SET status='running',attempt=attempt+1,ticket_hash=?,tool_hash=?,until_ms=?,deadline_ms=?
        WHERE id=?`).run(digest(ticket), digest(access), Math.min(now + leaseMs, deadline), deadline, run.id);
      publish(db, run, { type: "progress", kind: "stage", text: "正在启动本轮经营诊断" });
      return { ...context, runId: run.id, attempt: run.attempt + 1, ticket, access };
    },
  );
}

/** 限时轮询，领取后客户端断线由租约回收。没有活动执行进程时不在 Web 启动扫描器。 */
export async function pollJob(signal: AbortSignal): Promise<Job | null> {
  await cleanupSnapshots();
  for (let i = 0; i < 12; i++) {
    if (signal.aborted) return null;
    const job = claimJob();
    if (job) return job;
    try { await delay(500, undefined, { signal }); }
    catch (error) { if (signal.aborted) return null; throw error; }
  }
  return null;
}

/** 接收当前进程的单条回执，原生线程登记与配额扣减在同一事务，终态时只发布可见信息。 */
function applyReport(db: DatabaseSync, run: Run, event: RunReport): Control {
  if (run.status === "stopping") {
    if (event.kind !== "done" && event.kind !== "failed" && event.kind !== "stopped") return { state: "stopping" };
    finish(db, run, { status: "stopped" });
    return { state: "closed" };
  }
  if (event.kind === "stopped") throw new ShopError(409, "本轮没有停止请求。");
  if (event.kind === "failed") {
    finish(db, run, { status: "failed", code: event.reason,
      text: event.reason === "processor_changed" ? "主模型接收方已变化，请刷新页面后核对。"
        : event.reason === "answer_missing" ? "未收到完整答复，请核对本轮已交付的内容后重试。"
        : event.reason === "image_unavailable" ? "图片未能随本问发送，请重新选择图片、缩小后上传或补充文字。"
        : event.reason === "timeout" ? "本轮诊断超时，请缩小范围后重试。" : "本轮执行中断，请核对已显示的内容后重试。" });
    return { state: "closed" };
  }
  if (event.kind === "started") {
    if (run.thread) throw new ShopError(409, "本轮已经派发。");
    if (!reserveGenerationIn(db)) {
      finish(db, run, { status: "failed", code: "quota", text: "今日经营诊断额度已用完。" });
      return { state: "closed" };
    }
    db.prepare("UPDATE b1_runs SET thread=?,native_turn=? WHERE id=?").run(event.thread, event.turn, run.id);
    publish(db, run, { type: "progress", kind: "stage", text: "正在分析经营问题" });
  } else {
    if (!run.thread) throw new ShopError(409, "本轮尚未派发。");
    if (event.kind === "sending" || event.kind === "received") recordPacket(db, run, event);
    if (event.kind === "done") {
      finish(db, run, { status: "done", text: event.text });
      return { state: "closed" };
    }
    if (event.kind === "delta") publish(db, run, { type: "delta", text: event.text });
    if (event.kind === "usage") db.prepare("UPDATE b1_runs SET input_tokens=?,output_tokens=? WHERE id=?")
      .run(event.input, event.output, run.id);
  }
  return { state: "running" };
}

/** 按尝试代次和递增序号去重。已提交的相同回执只读状态，不允许旧票据改写已接管的任务。 */
export function controlRun(command: Exclude<ExecutionRequest, { op: "claim" | "capture" | "image" }>): Control {
  return writeChat(
    /** 在同一事务内决定续租、停止、重复回执或原子提交。 */
    (db: DatabaseSync): Control => {
      const run = readRun(db, command.runId), now = Date.now();
      if (run.attempt !== command.attempt) throw new ShopError(403, "执行代次已变更。");
      const hash = digest(JSON.stringify(command));
      const receipt = command.op === "report" ?
        db.prepare("SELECT digest FROM b1_run_receipts WHERE run=? AND attempt=? AND event_key=?")
          .get(run.id, run.attempt, command.eventKey) : undefined;
      if (receipt?.digest === hash && !run.ticket_hash) return { state: "closed" };
      if (run.ticket_hash !== digest(command.ticket) || run.until_ms <= now || run.deadline_ms <= now) {
        throw new ShopError(403, "执行票据或租约已失效。");
      }
      if (!currentScope(db, run.owner, run.scope)) {
        finish(db, run, { status: "failed", code: "scope_changed", text: "门店范围已变更，请刷新后重试。" });
        return { state: "closed" };
      }
      const state = run.status === "stopping" ? "stopping" : "running";
      if (state === "running") {
        try {
          if (command.op === "report" && (command.event.kind === "done" || command.event.kind === "delta")) {
            requireDelivery(db, run);
          } else currentImages(db, run);
        } catch (error) {
          if (!(error instanceof ShopError)) throw error;
          finish(db, run, { status: "failed", code: "image_unavailable", text: error.message });
          return { state: "closed" };
        }
      }
      if (command.op === "renew") {
        if (state === "running") db.prepare("UPDATE b1_runs SET until_ms=? WHERE id=?")
          .run(Math.min(now + leaseMs, run.deadline_ms), run.id);
        return { state };
      }
      if (receipt?.digest === hash) return { state };
      const last = db.prepare("SELECT max(event_key) AS n FROM b1_run_receipts WHERE run=? AND attempt=?").get(run.id, run.attempt);
      if (command.eventKey !== Number(last?.n) + 1) throw new ShopError(409, "回执序号不连续或内容不一致。");
      db.prepare("INSERT INTO b1_run_receipts(run,attempt,event_key,digest) VALUES(?,?,?,?)")
        .run(run.id, run.attempt, command.eventKey, hash);
      return applyReport(db, run, command.event);
    },
  );
}
