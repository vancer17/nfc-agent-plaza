/** B1 笔记确认卡。工具只登记带来源和有效期的草案，发布必须来自本店商户登录态的单独决定。 */
import "server-only";
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { noteProposalSchema, noteSourcesSchema, type NoteProposal, type NoteSource, type proposalDecisionSchema } from "@/domain/b1/operating-note";
import { ShopError } from "@/server/shops/http";
import { contextSchema } from "./chat-input";
import { digest, readRun, writeChat, type Run } from "./chat-store";
import { currentScope, isGroupScope } from "./group-scope";
import { noteSchema, publishNoteVersion, verifiedQuote } from "./notes";
import { workspaceSchema } from "./workspace-store";

/** 更正目标必须来自本轮实际读过的版本，不能按标题猜测或把唯一一条笔记当成目标。 */
export const proposalSchema = z.strictObject({
  source: noteProposalSchema.shape.source.describe("逐字引用本轮经营者提供的待记录内容，不要引用模型回答、菜单选项或附件。"),
  title: noteProposalSchema.shape.title.describe("给商户确认的简短笔记标题。"),
  body: noteProposalSchema.shape.body.describe("给商户确认的新版本全文，原样保留事实、不确定性与相对时间。"),
  target: z.strictObject({ fileId: z.uuid(), revision: z.int().positive() })
    .optional().describe("只在更正时填写本轮已打开的最新笔记文件编号和版本号。不能确定更正目标时跳过提案，继续诊断。"),
});

/** 只存工具签发的内容和操作结果，删除会话同步撤销草案，已经发布的门店版本独立保留。 */
function schema(db: DatabaseSync): void {
  noteSchema(db);
  db.exec(`CREATE TABLE IF NOT EXISTS b1_note_proposals(
    id TEXT PRIMARY KEY,run TEXT NOT NULL REFERENCES b1_runs(id) ON DELETE CASCADE,
    payload TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS b1_note_proposals_by_run ON b1_note_proposals(run)`);
}

/** 在本轮已读清单和本店最新发布版本的交集内核对具体目标，返回更正前的完整内容与来源。 */
function targetNote(
  db: DatabaseSync, run: Run, key: { fileId: string } | { id: string }, revision: number,
): { target: NonNullable<NoteProposal["target"]>; sources: NoteSource[] } | null {
  const field = "fileId" in key ? "n.workspace_id" : "n.id";
  const row = db.prepare(`SELECT n.id,n.title,n.body,n.sources FROM b1_operating_notes n
    JOIN b1_workspace_items w ON w.id=n.workspace_id AND w.owner=n.owner AND w.shop=n.shop
      AND w.kind='note' AND w.scope='shop' AND w.sourceNoteId=n.id AND w.version=n.version
    JOIN b1_workspace_turn_refs t ON t.item=w.id AND t.sessionId=? AND t.turnId=?
    WHERE n.owner=? AND n.shop=? AND ${field}=? AND n.version=? AND NOT EXISTS(
      SELECT 1 FROM b1_operating_notes p WHERE p.owner=n.owner AND p.shop=n.shop AND p.id=n.id AND p.version>n.version)`)
    .get(run.session, run.turn_id, run.owner, run.scope, "fileId" in key ? key.fileId : key.id, revision);
  if (!row) return null;
  return { target: { id: String(row.id), revision, title: String(row.title), body: String(row.body) },
    sources: noteSourcesSchema.parse(JSON.parse(String(row.sources))) };
}

/** 摘要固定会话、轮次、来源、版本、提案内容及过期时间，状态变化不改变已展示的摘要。 */
function fingerprint(run: Run, card: Omit<NoteProposal, "digest" | "status">): string {
  return digest(JSON.stringify([run.owner, run.scope, run.session, run.id, card.id, card.source, card.title, card.body,
    card.target, card.expiresAt]));
}

/** 本轮工具事务内登记草案。模型无权提供已确认状态或直接写入已发布笔记。 */
export function proposeNote(db: DatabaseSync, run: Run, input: z.infer<typeof proposalSchema>): NoteProposal {
  const source = verifiedQuote(db, run, input.source);
  const { captureText } = contextSchema.parse(JSON.parse(run.input));
  if (captureText && (captureText.includes(source.text) || source.text.includes(captureText))) {
    throw new ShopError(409, "这段原话已指定自动整理，不再重复生成笔记草案。");
  }
  schema(db);
  const { target, title, body } = input;
  if (target) workspaceSchema(db);
  const previous = target ? targetNote(db, run, target, target.revision) : null;
  if (target && !previous) throw new ShopError(409, "请先打开本店要更正的最新笔记，核对文件编号和版本。");
  const duplicate = db.prepare(`SELECT 1 FROM b1_note_proposals WHERE run=? AND json_extract(payload,'$.source')=?
    AND json_extract(payload,'$.target.id') IS ?`).get(run.id, source.text, previous?.target.id ?? null);
  if (duplicate) throw new ShopError(409, "这段原话已有笔记草案，请先由经营者核对。");
  const preview = { id: randomUUID(), source: source.text, title, body, target: previous?.target,
    expiresAt: new Date(Date.now() + 24 * 3600_000).toISOString() };
  const proposal = noteProposalSchema.parse({ ...preview, digest: fingerprint(run, preview), status: "pending" });
  db.prepare("INSERT INTO b1_note_proposals(id,run,payload) VALUES(?,?,?)").run(proposal.id, run.id, JSON.stringify(proposal));
  return proposal;
}

/** 只对未处理卡片派生当前可操作状态。已发布或已拒绝的回执不因过期和再次更正而变化。 */
function project(db: DatabaseSync, run: Run, value: string): NoteProposal {
  const card = noteProposalSchema.parse(JSON.parse(value));
  if (card.digest !== fingerprint(run, card)) throw new ShopError(409, "笔记草案已变化，请重新查阅。");
  if (card.status !== "pending") return card;
  if (run.status === "stopped" || run.status === "stopping") return { ...card, status: "cancelled" };
  if (Date.parse(card.expiresAt) <= Date.now()) return { ...card, status: "expired" };
  if (card.target && !targetNote(db, run, card.target, card.target.revision)) return { ...card, status: "superseded" };
  return card;
}

/** 已授权的历史查询按真实草案和已提交决定更新卡片，历史消息正文不能决定是否已发布。 */
export function refreshProposals(db: DatabaseSync, runId: string): NoteProposal[] {
  const run = readRun(db, runId);
  const cards: NoteProposal[] = [];
  for (const row of db.prepare("SELECT payload FROM b1_note_proposals WHERE run=? ORDER BY rowid").iterate(runId)) {
    cards.push(project(db, run, String(row.payload)));
  }
  return cards;
}

/** 只接受商户对原卡片的一次决定。同一决定重放返回已有结果，反向操作和过期版本一律拒绝。 */
export function decideNoteProposal(owner: string, shop: string, input: z.infer<typeof proposalDecisionSchema>): NoteProposal {
  return writeChat(
    /** 核对登录范围和本轮原话，发布预览原文与消费草案共用同一写事务。 */
    (db: DatabaseSync): NoteProposal => {
      schema(db);
      const row = db.prepare(`SELECT p.payload,p.run FROM b1_note_proposals p JOIN b1_runs r ON r.id=p.run
        WHERE p.id=? AND r.session=? AND r.owner=? AND r.scope=?`).get(input.proposalId, input.sessionId, owner, shop);
      if (!row || isGroupScope(shop) || !currentScope(db, owner, shop)) throw new ShopError(404, "未找到本店会话的笔记草案。");
      const run = readRun(db, String(row.run));
      const card = project(db, run, String(row.payload));
      if (card.id !== input.proposalId || input.digest !== card.digest) throw new ShopError(409, "笔记草案已变化，请重新查阅。");
      const confirm = input.decision === "confirm";
      if (card.status === (confirm ? "confirmed" : "cancelled")) return card;
      if (card.status !== "pending") throw new ShopError(409, "笔记草案已失效或已处理，请刷新会话。");
      if (confirm) {
        const source = verifiedQuote(db, run, card.source);
        const prior = card.target && targetNote(db, run, card.target, card.target.revision);
        if (card.target && (!prior || JSON.stringify(prior.target) !== JSON.stringify(card.target))) {
          throw new ShopError(409, "笔记已有新版本，请重新核对。");
        }
        const id = card.target?.id ?? randomUUID(), revision = (card.target?.revision ?? 0) + 1;
        publishNoteVersion(db, owner, shop, { id, version: revision, title: card.title, body: card.body,
          sources: [...(prior?.sources ?? []), source], created: new Date().toISOString(), requestId: "proposal:" + card.id });
        card.status = "confirmed";
        card.saved = { id, revision };
      } else card.status = "cancelled";
      db.prepare("UPDATE b1_note_proposals SET payload=? WHERE id=?").run(JSON.stringify(card), card.id);
      return card;
    },
  );
}
