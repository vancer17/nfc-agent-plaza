/** B1 经营问答受理、停止与 SSE 重放。浏览器只订阅已落库事件，执行进程独立领取任务。 */
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { getServerRuntimeConfig } from "@/config/runtime";
import { clarificationSchema, type ChatEvent, type ClientRun } from "@/domain/b1/chat";
import { businessTimestamp } from "@/domain/b1/evidence";
import { executionLimits } from "@/domain/b1/execution";
import type { HistoryExchange } from "@/domain/b1/history";
import { withShopDb } from "@/server/shops/store";
import { ShopError } from "@/server/shops/http";
import { merchantSupplement, supplementData } from "./chat-supplement";
import { refreshProposals } from "./note-proposals";
import { runLimits } from "./run-resources";
import { projectReport } from "./run-report";
import { queueNoteCapture } from "./notes";
import { saveResult } from "./run-results";
import { effectiveInput, previewStatus, submissionSchema } from "./chat-input";
import {
  append, bindContextFile, chatSchema, clientView, digest, expireRun, finish, publish, readRun, writeChat, type Run,
} from "./chat-store";
import { currentScope, type chatContext } from "./group-scope";
import { historyTitle } from "./history-store";
import { validAsOf, validPeriod } from "./validation";
import { bindRunFiles, bindWorkspaceDraftIn, workspaceImageIn } from "./workspace-store";

/** 单轮可见性始终从当前经营者与门店范围校验，不能凭运行编号直接读取。 */
function owned(db: DatabaseSync, owner: string, scope: string, id: string): Run {
  const run = readRun(db, id);
  if (owner !== run.owner || scope !== run.scope || !currentScope(db, owner, scope)) {
    throw new ShopError(404, "当前范围找不到该诊断。");
  }
  return run;
}

/** 同一请求键按内容去重。追问、资料版本和新运行在同一事务内绑定。 */
export function acceptChatRun(
  raw: unknown, context: ReturnType<typeof chatContext>, requestId: string | null,
): ClientRun {
  if (!requestId || !z.uuid().safeParse(requestId).success) throw new ShopError(422, "请提供有效的本轮提交标识。");
  const parsed = submissionSchema.safeParse(raw);
  if (!parsed.success) throw new ShopError(422, "请核对本轮问题、资料范围和图片授权。");
  const input = parsed.data, { owner, scope, shopIds } = context;
  const hash = digest(JSON.stringify(input));
  return writeChat(
    /** 在写锁内再次检查当前门店集合、幂等键与会话状态。 */
    (db: DatabaseSync): ClientRun => {
      if (!currentScope(db, owner, scope)) throw new ShopError(409, "可查看的门店已变更。");
      const prior = db.prepare("SELECT id,digest FROM b1_runs WHERE owner=? AND scope=? AND request_id=?").get(owner, scope, requestId);
      if (prior) {
        if (prior.digest !== hash) throw new ShopError(409, "该提交编号已用于其他问题。");
        return clientView(readRun(db, String(prior.id)));
      }
      if (db.prepare("SELECT 1 FROM b1_deleted_supplements WHERE owner=? AND shop=? AND request_id=?")
        .get(owner, scope, requestId)) throw new ShopError(410, "原会话已删除，已保存的补录不会重新写入。");
      const { workerToken, processor } = getServerRuntimeConfig().b1;
      if (!workerToken || !processor) throw new ShopError(503, "经营诊断执行服务或主模型接收方尚未配置。");
      if (input.processorId !== processor.id) throw new ShopError(409, "主模型接收方已变化，请刷新页面后核对。");
      const session = input.sessionId ?? randomUUID(), now = new Date(), created = now.toISOString();
      const asOf = input.asOf !== undefined ? validAsOf(input.asOf).toISOString() : undefined;
      let pending = null;
      if (input.sessionId) {
        const active = db.prepare("SELECT id FROM b1_runs WHERE session=? AND owner=? AND scope=? AND status IN ('accepted','running','stopping')")
          .get(session, owner, scope);
        if (active) expireRun(db, readRun(db, String(active.id)), now.getTime());
        const current = db.prepare("SELECT period,as_of,status,pending FROM b1_sessions WHERE id=? AND owner=? AND scope=?")
          .get(session, owner, scope);
        if (!current) throw new ShopError(404, "找不到当前范围的业务会话。");
        if (current.status === "running") throw new ShopError(409, "请等待当前回答或停止后再提交。");
        if ((input.period && input.period !== current.period) || (asOf && asOf !== current.as_of)) {
          throw new ShopError(409, "统计周期或截止时间已变更，请新建会话。");
        }
        // 普通新问不消费旧追问，也不继承其附件、授权或目标。仅兼容升级前已打开页面的显式答复。
        if (input.clarificationId && current.pending) pending = clarificationSchema.parse(JSON.parse(String(current.pending)));
      } else {
        db.prepare(`INSERT INTO b1_sessions(id,owner,scope,shops,period,as_of,title,updated_at,status)
          VALUES(?,?,?,?,?,?,?,?,'running')`).run(session, owner, scope, JSON.stringify(shopIds),
          validPeriod(input.period ?? null), asOf ?? created, historyTitle(input.message), created);
      }
      const effective = effectiveInput(db, session, scope, input, pending);
      const id = randomUUID(), turn = randomUUID();
      if (input.draftId) bindWorkspaceDraftIn(db, owner, scope, input.draftId, session, effective.files, input.sessionId);
      const selected = effective.files.length ? bindRunFiles(db, owner, scope, session, turn, effective.files) : [];
      // 只展开本次逐项鉴权并绑定的版本。整批许可不入库，后续轮次不能复用。
      const pictures = [];
      for (const file of selected) if (file.mime.startsWith("image/")) pictures.push(file.id);
      const allowedImages = input.imageConsent === "allSelected" ? pictures : input.imageFileIds;
      if (allowedImages && !allowedImages.length) throw new ShopError(422, "本次选中的文件中没有可授权的图片。");
      if (input.attachmentsOnly && !allowedImages && pictures.length === selected.length) {
        throw new ShopError(422, "所选图片仅供预览，请允许本问分析图片或补充文字。");
      }
      if (allowedImages) {
        effective.images = [];
        let position = 0;
        for (const fileId of allowedImages) {
          const next = effective.files.indexOf(fileId) + 1;
          if (next <= position) throw new ShopError(422, "请按本问文件顺序授权图片，不能重复或另选版本。");
          position = next;
          const { version, digest } = workspaceImageIn(db, owner, scope, session, fileId);
          effective.images.push({ id: fileId, version, position, digest });
        }
      }
      const visible: HistoryExchange = {
        runId: id, requestId, recordedAt: created, question: input.message, answer: "", progress: [],
        attachmentsOnly: input.attachmentsOnly, workspaceFileIds: effective.files, evidenceScope: effective.evidenceScope,
        skipped: effective.skip, supplement: input.supplement,
      };
      db.prepare(`INSERT INTO b1_runs(id,owner,scope,request_id,session,turn_id,digest,input,created_at,visible,status,deadline_ms)
        VALUES(?,?,?,?,?,?,?,?,?,?,'accepted',?)`).run(id, owner, scope, requestId, session, turn, hash,
        JSON.stringify(effective), created, JSON.stringify(visible), now.getTime() + runLimits.queueMs);
      db.prepare("UPDATE b1_sessions SET status='running',pending=NULL,updated_at=? WHERE id=?").run(created, session);
      append(db, id, { type: "session", sessionId: session, supplement: input.supplement, workspaceFileIds: effective.files });
      const run = readRun(db, id);
      if (effective.captureText) queueNoteCapture(db, run);
      if (input.supplement) {
        const entries = merchantSupplement(db, scope, run.period, run.as_of, input.supplement);
        saveResult(db, run, "supplement", "本轮经营补录", { saveToShop: input.supplement.saveToShop }, {
          files: [], result: {
            status: "ready", summary: input.supplement.saveToShop ? "已保存至本店经营资料。" : "仅供本轮分析，未保存至门店。",
            data: supplementData(entries), coverage: { 时区: "北京时间", 截止: businessTimestamp(run.as_of) }, truncated: false,
            limitations: input.supplement.estimated ? ["数值由经营者估算。"] : [],
          },
        });
      }
      if (selected.length) {
        const previewNotice = previewStatus + "可在原消息点“重新选择图片”，再选择允许本问分析的图片，无需重新上传。";
        for (const file of selected) {
          bindContextFile(db, run, file.id, file.version);
          const image = file.mime.startsWith("image/"), allowed = allowedImages?.includes(file.id);
          publish(db, run, { type: "source", source: {
            id: file.id, fileId: file.id, fileName: file.title, version: file.version, name: "所选资料",
            stage: "provided", imageStatus: image ? (allowed ? "allowed" : "preview") : undefined,
            summary: image ? (allowed ? "已允许本问分析，尚未发送。" : previewNotice)
              : "已选入本轮，尚未读取内容。",
          } });
        }
      }
      const range = effective.evidenceScope === "store" ? "同时使用门店资料" : "仅用选中文件";
      const consent = pictures.length ? `，已授权 ${allowedImages?.length ?? 0}/${pictures.length} 张图片` : "";
      publish(db, run, { type: "progress", kind: "stage",
        text: selected.length ? `本问${range}${consent}` : "已收到问题，等待执行诊断" });
      return clientView(run);
    },
  );
}

/** 按原请求或会话找到业务轮次，不创建执行进程，也不自动重新发起生成。 */
export function findRun(owner: string, scope: string, key: "session" | "request_id", value: string | null): ClientRun | null {
  if (!value || !z.uuid().safeParse(value).success) throw new ShopError(422, "请提供有效的会话或提交编号。");
  return writeChat(
    /** 查询时收尾未上线的进程留下的超时任务。 */
    (db: DatabaseSync): ClientRun | null => {
      const row = db.prepare("SELECT id FROM b1_runs WHERE owner=? AND scope=? AND " + key + "=? ORDER BY seq DESC LIMIT 1")
        .get(owner, scope, value);
      if (!row) return null;
      const run = owned(db, owner, scope, String(row.id));
      expireRun(db, run, Date.now());
      return clientView(readRun(db, run.id));
    },
  );
}

/** 停止请求立即撤销工具授权。已领取的任务由执行进程回收后确认，终态重放不改变结果。 */
export function stopChatRun(owner: string, scope: string, id: string): ClientRun {
  return writeChat(
    /** 通过写锁按提交顺序裁决停止和成功之间的竞态。 */
    (db: DatabaseSync): ClientRun => {
      const run = owned(db, owner, scope, id);
      if (run.status === "accepted" || (["running", "stopping"].includes(run.status) && run.until_ms <= Date.now())) {
        finish(db, run, { status: "stopped" });
      } else if (run.status === "running") {
        db.prepare("UPDATE b1_runs SET status='stopping',tool_hash=NULL WHERE id=?").run(run.id);
        publish(db, run, { type: "progress", kind: "stage", text: "正在停止本轮诊断" });
      }
      return clientView(readRun(db, run.id));
    },
  );
}

/** 仅在确认没有在途执行时允许删除历史，停止确认超时则保留原记录。 */
export async function stopBeforeHistoryDeletion(owner: string, scope: string, session: string): Promise<void> {
  const run = findRun(owner, scope, "session", session);
  if (!run || !["accepted", "running", "stopping"].includes(run.status)) return;
  if (stopChatRun(owner, scope, run.runId).status !== "stopping") return;
  for (let i = 0; i < 40; i++) {
    await delay(200);
    if (findRun(owner, scope, "session", session)?.status !== "stopping") return;
  }
  throw new ShopError(409, "本轮分析正在停止，请稍后再删除。");
}

/** 重放保留原始事件顺序和正文。提案可能已确认或失效，报告格式也可能在另一台设备上恢复。 */
function replayPayload(db: DatabaseSync, runId: string, payload: string): string {
  const event: ChatEvent = JSON.parse(payload);
  if (event.type === "clarification") {
    // 原位替换历史终帧，断线续传仍有连续序号及终态，不重新开启待答表单。
    return JSON.stringify({
      type: "error", code: "clarification_retired", text: "旧版追问已结束，可直接输入新问题。",
      partialText: event.text, turnId: event.turnId, report: event.report ? projectReport(db, runId) : undefined,
    } satisfies ChatEvent);
  }
  if (event.type === "noteProposal") {
    for (const proposal of refreshProposals(db, runId)) {
      if (proposal.id === event.proposal.id) return JSON.stringify({ type: event.type, proposal });
    }
    throw new ShopError(410, "笔记草案已不可用。");
  }
  if ("report" in event && event.report) return JSON.stringify({ ...event, report: projectReport(db, runId) });
  return payload;
}

/** 根据持久化序号续传，单次读取一页并响应流背压。断开只停止当前订阅。 */
export function runEvents(owner: string, scope: string, id: string, after: number, signal: AbortSignal): Response {
  if (!Number.isSafeInteger(after) || after < 0) throw new ShopError(400, "无效的诊断事件序号。");
  withShopDb(
    /** 首帧之前校验权限，拒绝尚未发布的游标。 */
    (db: DatabaseSync): void => {
      chatSchema(db);
      owned(db, owner, scope, id);
      const last = db.prepare("SELECT max(seq) AS n FROM b1_run_events WHERE run=?").get(id);
      if (after > Number(last?.n)) throw new ShopError(400, "诊断游标超出范围。");
    },
  );
  const disconnect = new AbortController(), closed = AbortSignal.any([signal, disconnect.signal]);
  const encoder = new TextEncoder();
  let cursor = after, heartbeat = 0;
  return new Response(new ReadableStream<Uint8Array>({
    /** 每次追加前复核实际门店归属并读取同一批已提交的事件。 */
    async pull(out: ReadableStreamDefaultController<Uint8Array>): Promise<void> {
      while (!closed.aborted) {
        const page = withShopDb(
          /** 先读取运行状态，再取事件，避免并发完成时漏掉最后一帧。 */
          (db: DatabaseSync): { active: boolean; data: string } => {
            if (!currentScope(db, owner, scope)) return { active: false, data: "" };
            const run = db.prepare("SELECT status,deadline_ms,until_ms,thread,attempt FROM b1_runs WHERE id=? AND owner=? AND scope=?")
              .get(id, owner, scope);
            if (!run) return { active: false, data: "" };
            const active = ["accepted", "running", "stopping"].includes(String(run.status));
            if (active && (Number(run.deadline_ms) <= Date.now() ||
                ((run.thread || run.status === "stopping" || Number(run.attempt) >= executionLimits.attempts) && Number(run.until_ms) <= Date.now()))) {
              writeChat(
                /** 只在可能超时的轮次上取写锁，并按最新租约重做判断。 */
                (writer: DatabaseSync): void => expireRun(writer, readRun(writer, id), Date.now()),
              );
            }
            let data = "";
            for (const row of db.prepare("SELECT seq,payload FROM b1_run_events WHERE run=? AND seq>? ORDER BY seq LIMIT 32").iterate(id, cursor)) {
              cursor = Number(row.seq);
              data += "id: " + cursor + "\ndata: " + replayPayload(db, id, String(row.payload)) + "\n\n";
            }
            return { active, data };
          },
        );
        if (page.data) {
          out.enqueue(encoder.encode(page.data));
          heartbeat = Date.now();
          return;
        }
        if (!page.active) break;
        if (Date.now() - heartbeat >= 10000) {
          out.enqueue(encoder.encode(": heartbeat\n\n"));
          heartbeat = Date.now();
          return;
        }
        try { await delay(250, undefined, { signal: closed }); }
        catch (error) { if (!closed.aborted) throw error; }
      }
      if (!disconnect.signal.aborted) out.close();
    },
    /** 页面取消或切换会话时释放当前读取与延时器。 */
    cancel(): void { disconnect.abort(); },
  }), { headers: {
    "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-store, no-transform", "X-Accel-Buffering": "no",
  } });
}
