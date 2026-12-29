/** 只供 B1 回归测试使用。模拟升级前已落库的待答轮，避免为测试在业务工具中保留追问入口。 */
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { chatEventSchema, clarificationSchema, type Clarification } from "@/domain/b1/chat";
import { liveExchange, readRun, writeChat } from "./chat-store";

/** 写入旧版可见历史和原始终帧，供重放、访问权限和旧页面提交测试共用。 */
export function seedLegacyWaiting(runId: string, input: {
  title: string; questions: { question: string; choices: string[]; multiSelect: boolean }[];
}): Clarification {
  const pending: Clarification = {
    id: randomUUID(), expiresAt: new Date(Date.now() + 86400000).toISOString(),
    questions: [], questionIds: [], choices: [], choiceIds: [], multiSelect: [],
  };
  for (const item of input.questions) {
    pending.questions.push(item.question);
    pending.questionIds.push(randomUUID());
    pending.choices.push(item.choices);
    pending.multiSelect.push(item.multiSelect);
    const ids = [];
    for (let i = 0; i < item.choices.length; i++) ids.push(randomUUID());
    pending.choiceIds.push(ids);
  }
  return writeChat(
    /** 仿照旧数据形态，包含历史报告和已撤销的执行凭据。 */
    (db: DatabaseSync): Clarification => {
      const run = readRun(db, runId), visible = liveExchange(db, run);
      visible.clarification = clarificationSchema.parse(pending);
      visible.answer = input.title;
      if (visible.report) visible.turnId = run.turn_id;
      const event = chatEventSchema.parse({ type: "clarification", ...pending, text: input.title,
        report: visible.report, turnId: visible.turnId });
      db.prepare(`INSERT INTO b1_run_events(run,seq,payload)
        SELECT ?,coalesce(max(seq),0)+1,? FROM b1_run_events WHERE run=?`).run(runId, JSON.stringify(event), runId);
      db.prepare("UPDATE b1_runs SET status='waiting',visible=?,ticket_hash=NULL,tool_hash=NULL,until_ms=0 WHERE id=?")
        .run(JSON.stringify(visible), runId);
      db.prepare("UPDATE b1_sessions SET status='waiting',pending=? WHERE id=?").run(JSON.stringify(pending), run.session);
      db.prepare("DELETE FROM b1_active_sources WHERE run=?").run(runId);
      return pending;
    },
  );
}
