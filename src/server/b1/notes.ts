/** B1 经营笔记的来源、授权、修订与发布。ReMe 负责提炼；业务库决定哪些版本对门店可见。 */
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import type { NoteCaptureState } from "@/domain/b1/history";
import { withShopDb, requireOwnedShop } from "@/server/shops/store";
import { ShopError } from "@/server/shops/http";
import { contextSchema } from "./chat-input";
import { chatSchema, digest, readRun, writeChat, type Run } from "./chat-store";
import { currentScope, isGroupScope } from "./group-scope";
import { transaction } from "./host-chat-store";
import { distillOperatingNote, remeShopEnabled, searchReMe, type NoteSource } from "./notes-reme";
import { insertWorkspaceNote,saveWorkspaceNote,workspaceSchema } from "./workspace-store";

/** 经营者可以回查的已发布版本，包含该版全部原话和不可变的资料空间编号。 */
export interface OperatingNote {
  id:string;title:string;body:string;revision:number;sourceText:string;sourceAt:string|null;
  sourceSessionId:string|null;sourceTurnId:string|null;updatedAt:string;workspaceFileId:string;
  sources:NoteSource[];
}
interface Draft {text?:string;sessionId?:string;turnId?:string;requestId:string;id?:string;revision?:number;automatic?:boolean}
/** 工作区索引与原话都以本地发布记录为准。外部提炼路径不进入商户回执。 */
const recordSchema = z.object({
  id: z.uuid(), version: z.int().positive(), title: z.string(), body: z.string(),
  sources: z.string(), created: z.string(), workspace_id: z.string(),
});
type RecordRow = z.infer<typeof recordSchema>;

/** 笔记版本、已发布的外部索引引用、明确保存的请求和会话许可由笔记服务管理。 */
export function noteSchema(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS b1_operating_notes (
    owner TEXT NOT NULL,shop TEXT NOT NULL,id TEXT NOT NULL,version INTEGER NOT NULL,title TEXT NOT NULL,body TEXT NOT NULL,
    sources TEXT NOT NULL,created TEXT NOT NULL,workspace_id TEXT NOT NULL DEFAULT '',request_key TEXT NOT NULL,
    PRIMARY KEY(owner,shop,id,version),UNIQUE(owner,shop,request_key));
    CREATE TABLE IF NOT EXISTS b1_note_reme_refs(owner TEXT NOT NULL,shop TEXT NOT NULL,id TEXT NOT NULL,version INTEGER NOT NULL,path TEXT NOT NULL,PRIMARY KEY(owner,shop,id,version));
    CREATE INDEX IF NOT EXISTS b1_note_reme_path ON b1_note_reme_refs(owner,shop,path);
    CREATE TABLE IF NOT EXISTS b1_note_jobs(owner TEXT NOT NULL,shop TEXT NOT NULL,request_key TEXT NOT NULL,
    fingerprint TEXT NOT NULL,created TEXT NOT NULL,lease INTEGER NOT NULL,status TEXT NOT NULL,session TEXT,automatic INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY(owner,shop,request_key));
    CREATE TABLE IF NOT EXISTS b1_note_consent(owner TEXT NOT NULL,shop TEXT NOT NULL,session TEXT NOT NULL,enabled INTEGER NOT NULL,
    PRIMARY KEY(owner,shop,session));`);
  if (!db.prepare("SELECT 1 FROM pragma_table_info('b1_note_jobs') WHERE name='automatic'").get())
    db.exec("ALTER TABLE b1_note_jobs ADD COLUMN automatic INTEGER NOT NULL DEFAULT 0");
}

/** 仅接受经营者当前单店的业务会话或仍有效的旧资料来源，不按成员店匹配跨店会话。 */
function checkSession(db: DatabaseSync, owner: string, shop: string, session: string): "business" | "legacy" {
  chatSchema(db);
  if (db.prepare(`SELECT 1 FROM b1_sessions s LEFT JOIN b1_session_management m ON m.session=s.id
    WHERE s.owner=? AND s.scope=? AND s.id=? AND m.deleted_at IS NULL`).get(owner, shop, session)) return "business";
  const row=db.prepare(`SELECT 1 FROM b1_host_sessions s LEFT JOIN b1_session_management m ON m.session=s.id
    WHERE s.owner=? AND s.shop=? AND s.id=? AND m.deleted_at IS NULL`).get(owner,shop,session);
  if (!row) throw new ShopError(404,"未找到当前门店的来源会话。");
  return "legacy";
}

/** 仅认可本轮经营者的连续原文。追问展示文字可能含模型选项，须在本次新增的自由答复中另行查实。 */
export function verifiedQuote(db: DatabaseSync, run: Run, text: string): NoteSource {
  const input = contextSchema.parse(JSON.parse(run.input));
  if (isGroupScope(run.scope) || !currentScope(db, run.owner, run.scope) || input.evidenceScope !== "store"
    || input.skip || input.attachmentsOnly) throw new ShopError(403, "本轮不能保存门店笔记。");
  const invalid = new ShopError(422, "请逐字选取本轮经营者填写的原话，不能使用其他消息、选项或附件内容。");
  if (!text.trim() || !input.message.includes(text)) throw invalid;
  if (input.replyTo) {
    const parent = readRun(db, input.replyTo);
    const previous = contextSchema.parse(JSON.parse(parent.input));
    const priorIds = new Set<string>();
    for (const response of previous.responses ?? []) priorIds.add(response.questionId);
    if (parent.session !== run.session || !input.responses?.some(
      /** 本轮用户填写的答复是原话，模型提供的题目和选项不是。 */
      (reply: NonNullable<typeof input.responses>[number]): boolean => !priorIds.has(reply.questionId) && reply.text.includes(text),
    )) throw invalid;
  }
  return { text, at: run.created_at, sessionId: run.session, turnId: run.turn_id };
}

/** 手工保存只取经营者原话，业务轮次按持久化输入授权，旧资料保留原有消息引用。 */
function turnSource(db:DatabaseSync,owner:string,shop:string,d:Draft):NoteSource {
  if (!d.sessionId) {
    if (!d.text?.trim()) throw new ShopError(422,"请填写经营笔记原文。");
    return {text:d.text.trim(),at:new Date().toISOString(),sessionId:null,turnId:null};
  }
  if (checkSession(db, owner, shop, d.sessionId) === "business") {
    const row = db.prepare(`SELECT input,created_at FROM b1_runs
      WHERE owner=? AND scope=? AND session=? AND turn_id=? AND status='done'`)
      .get(owner, shop, d.sessionId, d.turnId ?? null);
    if (!row || !d.turnId) throw new ShopError(404, "来源消息不存在，请重新打开本店会话。");
    const input = contextSchema.parse(JSON.parse(String(row.input)));
    if (d.automatic || input.evidenceScope !== "store" || input.skip || input.attachmentsOnly) {
      throw new ShopError(403, "本轮资料范围不允许保存为经营笔记。");
    }
    return { text: input.message, sessionId: d.sessionId, turnId: d.turnId, at: String(row.created_at) };
  }
  const rows=db.prepare("SELECT visible FROM b1_history_turns WHERE session=? AND native=? ORDER BY seq DESC")
    .all(d.sessionId,d.turnId || "");
  for (const row of rows) {
    const turn=JSON.parse(String(row.visible)) as {question:string;recordedAt?:string};
    if (turn.question && (!d.text || d.text===turn.question)) return {
      text:turn.question,sessionId:d.sessionId,turnId:d.turnId || null,at:turn.recordedAt || null};
  }
  throw new ShopError(404,"来源消息不存在，请重新打开本店会话。");
}

/** 对外回执使用最新一条来源作为摘要，同时保留全部更正记录。 */
function note(row:RecordRow):OperatingNote {
  const sources=JSON.parse(row.sources) as NoteSource[],last=sources.at(-1)!;
  return {id:row.id,title:row.title,body:row.body,revision:row.version,updatedAt:row.created,workspaceFileId:row.workspace_id,
    sourceText:last.text,sourceSessionId:last.sessionId,sourceTurnId:last.turnId,sourceAt:last.at,sources};
}

/** 仅在调用方已核对范围的同一连接上读取本店最后发布的版本。 */
function latest(db:DatabaseSync,owner:string,shop:string,id:string): RecordRow | undefined {
  const row = db.prepare("SELECT * FROM b1_operating_notes WHERE owner=? AND shop=? AND id=? ORDER BY version DESC LIMIT 1")
    .get(owner, shop, id);
  return row && recordSchema.parse(row);
}

function publish(owner:string,shop:string,row:RecordRow) {
  const current=note(row);
  if (!current.workspaceFileId) {
    const item=saveWorkspaceNote(owner,shop,{noteId:current.id,revision:current.revision,title:current.title,
      markdown:current.body,sessionId:current.sourceSessionId || undefined,turnId:current.sourceTurnId || undefined});
    current.workspaceFileId=item.id;
    withShopDb(db=>db.prepare("UPDATE b1_operating_notes SET workspace_id=? WHERE owner=? AND shop=? AND id=? AND version=?")
      .run(item.id,owner,shop,row.id,row.version));
  }
  return current;
}

/** 一次发布实际使用的正文和原话。只有外部提炼成功的版本才具备索引路径。 */
interface Publication {
  id: string; version: number; title: string; body: string; sources: NoteSource[];
  created: string; requestId: string; path?: string;
}

/** 在调用方写事务内同时发布笔记、目录文件与可选的索引映射，失败整笔回滚。 */
export function publishNoteVersion(db: DatabaseSync, owner: string, shop: string, item: Publication): void {
  if (!currentScope(db, owner, shop) || isGroupScope(shop)) throw new ShopError(404, "未找到当前门店。");
  if ((latest(db, owner, shop, item.id)?.version ?? 0) !== item.version - 1) {
    throw new ShopError(409, "经营笔记已有新版本，请刷新后再更正。");
  }
  const source = item.sources.at(-1);
  if (!source) throw new ShopError(422, "请先核对本次经营笔记的来源。");
  workspaceSchema(db);
  const file = insertWorkspaceNote(db, owner, shop, {
    noteId: item.id, revision: item.version, title: item.title, markdown: item.body,
    sessionId: source.sessionId ?? undefined, turnId: source.turnId ?? undefined,
  });
  db.prepare(`INSERT INTO b1_operating_notes(owner,shop,id,version,title,body,sources,created,workspace_id,request_key)
    VALUES(?,?,?,?,?,?,?,?,?,?)`).run(owner, shop, item.id, item.version, item.title, item.body, JSON.stringify(item.sources),
    item.created, file, item.requestId);
  if (item.path) db.prepare("INSERT INTO b1_note_reme_refs(owner,shop,id,version,path) VALUES(?,?,?,?,?)")
    .run(owner, shop, item.id, item.version, item.path);
}

/** 受理笔记请求后只会重放已提交版本、跳过已撤销任务或返回持有租约的提炼输入。 */
type Submission = { saved: RecordRow } | { skipped: true } | {
  created: string; sources: NoteSource[]; id: string; version: number; lease: number;
};

/** 请求重放使用固定输入、提炼时间和请求键。提交前在同一事务内复核来源、权限与版本。 */
export async function saveOperatingNote(owner:string,shop:string,d:Draft):Promise<OperatingNote|null> {
  requireOwnedShop(owner,shop);
  if (!remeShopEnabled(shop)) throw new ShopError(503,"这家门店尚未接入经营笔记服务。");
  const fingerprint=digest(JSON.stringify([d.id||"",d.revision||0,d.sessionId||"",d.turnId||"",d.text||"",!!d.automatic]));
  const start=withShopDb(
    /** 在业务库登记待提炼的来源和版本。 */
    (db: DatabaseSync): Submission => {
      noteSchema(db);
      return transaction(db,
        /** 仅同一请求未提交且无活动租约时允许认领。 */
        (): Submission => {
          const old=db.prepare("SELECT * FROM b1_note_jobs WHERE owner=? AND shop=? AND request_key=?").get(owner,shop,d.requestId);
          if (old && old.fingerprint!==fingerprint) throw new ShopError(409,"这次提交的内容已变化，请重新保存。");
          const saved=db.prepare("SELECT * FROM b1_operating_notes WHERE owner=? AND shop=? AND request_key=?")
            .get(owner,shop,d.requestId);
          if (saved) return { saved: recordSchema.parse(saved) };
          if (old?.status==="skipped") return {skipped:true} as const;
          if (old?.status==="running" && Number(old.lease)>Date.now()) throw new ShopError(409,"这条笔记正在整理，请稍后重试。");
          const current=d.id?latest(db,owner,shop,d.id):undefined;
          if (d.id && !current) throw new ShopError(404,"本店没有这条经营笔记。");
          if (current && current.version!==d.revision) throw new ShopError(409,"经营笔记已有新版本，请刷新后再更正。");
          if (d.automatic && (!d.sessionId || !consent(db, owner, shop, d.sessionId))) throw new ShopError(403, "本会话未允许自动整理。");
          const source=turnSource(db,owner,shop,d);
          const created=old?String(old.created):new Date().toISOString();
          if (!source.sessionId) source.at=created;
          const sources:NoteSource[]=current?JSON.parse(current.sources):[];
          sources.push(source);
          const lease=Date.now()+240000;
          db.prepare(`INSERT INTO b1_note_jobs(owner,shop,request_key,fingerprint,created,lease,status,session,automatic) VALUES(?,?,?,?,?,?,'running',?,?) ON CONFLICT(owner,shop,request_key)
            DO UPDATE SET status='running',lease=excluded.lease`).run(owner,shop,d.requestId,fingerprint,created,lease,d.sessionId||null,Number(!!d.automatic));
          return {created,sources,id:d.id || randomUUID(),version:(current?.version || 0)+1,lease} as const;
        },
      );
    },
  );
  if ("saved" in start) return publish(owner,shop,start.saved);
  if ("skipped" in start) return null;
  try {
    // 完整商家来源保留在账本，长笔记每轮只送上一版摘要及最近更正，避免重放所有历史。
    const prior=start.version>1?withShopDb(
      /** 更正提炼只读取该门店已有的最新版本。 */
      (db: DatabaseSync): RecordRow | undefined => latest(db,owner,shop,start.id),
    ) : undefined;
    const input:NoteSource[]=prior && start.sources.length>6?
      [{text:"此前笔记（经营者最新更正优先）："+prior.body,at:prior.created,sessionId:null,turnId:null},...start.sources.slice(-2)] : start.sources;
    const result=await distillOperatingNote(shop,digest(owner+":"+shop+":"+d.requestId),start.created,input,!d.automatic);
    const saved=withShopDb(
      /** 外部提炼结束后重新取得连接，不跨网络请求持有事务。 */
      (db: DatabaseSync): RecordRow | undefined => transaction(db,
        /** 发布目录与笔记之前重新核对同一轮来源，处理删除、关停和归属变更。 */
        (): RecordRow | undefined => {
          const still=db.prepare("SELECT lease,status FROM b1_note_jobs WHERE owner=? AND shop=? AND request_key=?")
            .get(owner,shop,d.requestId);
          if (d.automatic && still?.status==="skipped") return undefined;
          if (still?.status!=="running" || Number(still.lease)!==start.lease) throw new ShopError(409,"笔记提交状态已变化，请刷新。");
          if (d.automatic && (!d.sessionId || !consent(db,owner,shop,d.sessionId))) throw new ShopError(409,"本会话已关闭自动整理。");
          if (!currentScope(db, owner, shop)) throw new ShopError(404, "未找到当前门店。");
          if (d.sessionId && turnSource(db, owner, shop, d).text !== start.sources.at(-1)?.text)
            throw new ShopError(409, "来源消息已变化，请重新保存。");
          if (result) publishNoteVersion(db, owner, shop, { ...start, ...result, requestId: d.requestId });
          db.prepare("UPDATE b1_note_jobs SET lease=0,status=? WHERE owner=? AND shop=? AND request_key=?")
            .run(result?"done":"skipped",owner,shop,d.requestId);
          return result?latest(db,owner,shop,start.id):undefined;
        },
      ),
    );
    return saved?publish(owner,shop,saved):null;
  } catch (error) {
    withShopDb(
      /** 仅将本次仍在持有的租约置为失败，避免影响新请求。 */
      (db: DatabaseSync): void => {
        db.prepare("UPDATE b1_note_jobs SET lease=0,status='failed' WHERE owner=? AND shop=? AND request_key=? AND lease=?")
          .run(owner,shop,d.requestId,start.lease);
      },
    );
    throw error;
  }
}

/** 会话授权默认关闭，用户重复开启不会恢复上一次关闭前的任务。 */
function consent(db: DatabaseSync, owner: string, shop: string, session: string): boolean {
  return !!db.prepare("SELECT 1 FROM b1_note_consent WHERE owner=? AND shop=? AND session=? AND enabled=1").get(owner,shop,session);
}

/** 会话开关只允许接收用户另行指定的原话，既不回扫历史也不代表本轮全部内容都可保存。 */
export function noteCapturePreference(owner: string, shop: string, session: string, enabled: boolean): boolean {
  requireOwnedShop(owner,shop);
  return withShopDb(
    /** 仅在本店当前经营者的会话中持久化开关。 */
    (db: DatabaseSync): boolean => {
      noteSchema(db);
      return transaction(db,
        /** 关闭选择与取消在途提炼任务同事务提交。 */
        (): boolean => {
          if (!currentScope(db, owner, shop)) throw new ShopError(404, "未找到当前门店。");
          const business = checkSession(db, owner, shop, session) === "business";
          if (business) captureSchema(db);
          if (enabled && !remeShopEnabled(shop)) throw new ShopError(503,"这家门店尚未接入经营笔记服务。");
          db.prepare("INSERT INTO b1_note_consent VALUES(?,?,?,?) ON CONFLICT(owner,shop,session) DO UPDATE SET enabled=excluded.enabled")
            .run(owner,shop,session,Number(enabled));
          // 即使稍后再开启，在这次关闭前已送去整理的内容也不能回流到门店资料。
          if (!enabled) db.prepare("UPDATE b1_note_jobs SET status='skipped',lease=0 WHERE owner=? AND shop=? AND session=? AND automatic=1 AND status='running'")
            .run(owner,shop,session);
          if (business && !enabled) db.prepare(`DELETE FROM b1_note_captures WHERE status!='published'
            AND run IN (SELECT id FROM b1_runs WHERE session=? AND owner=? AND scope=?)`).run(session, owner, shop);
          return consent(db,owner,shop,session);
        },
      );
    },
  );
}
/** 经营者按笔记编号查看本店已发布的指定版本，默认使用最新版。 */
export function readOperatingNote(owner:string,shop:string,id:string,revision?:number): OperatingNote {
  requireOwnedShop(owner,shop);
  const item = withShopDb(
    /** 指定版本不存在时不能改用其他版。 */
    (db: DatabaseSync): RecordRow | undefined => {
      noteSchema(db);
      if (revision === undefined) return latest(db, owner, shop, id);
      const row = db.prepare("SELECT * FROM b1_operating_notes WHERE owner=? AND shop=? AND id=? AND version=?")
        .get(owner, shop, id, revision);
      return row && recordSchema.parse(row);
    },
  );
  if (!item) throw new ShopError(404,"未找到本店的经营笔记。");
  return publish(owner,shop,item);
}

const segmenter=new Intl.Segmenter("zh-CN",{granularity:"word"});
const stop=new Set(["门店","我们","这个","那条","一下","之前","上次","一下子","记录","经营","笔记","请问","查询","最近","是否","为什么","可能","记得","相关","怎么","本店","可以"]);
function searchWords(q:string) {
  return [...new Set(Array.from(segmenter.segment(q.toLowerCase())).filter(x=>x.isWordLike && x.segment.length>=2 && !stop.has(x.segment)).map(x=>x.segment))].slice(0,16);
}
/** 查找本店已发布笔记的最新版本。未确认的草案和未发布的候选不参与检索。 */
export function listOperatingNotes(owner:string,shop:string,q: string = ""):OperatingNote[] {
  requireOwnedShop(owner,shop);
  const words=searchWords(q);
  if (q.trim() && !words.length) return [];
  return withShopDb(
    /** 对同一组受限关键词计算匹配和排序，实际词项只通过参数绑定。 */
    (db: DatabaseSync): OperatingNote[] => {
      noteSchema(db);
      const match = "instr(lower(n.title || ' ' || n.body || ' ' || n.sources),?)>0";
      const where = words.length ? " AND (" + Array(words.length).fill(match).join(" OR ") + ")" : "";
      const rank = "CASE WHEN " + match + " THEN 1 ELSE 0 END";
      const order = words.length ? Array(words.length).fill(rank).join("+") + " DESC," : "";
      const rows = db.prepare(`SELECT n.* FROM b1_operating_notes n WHERE owner=? AND shop=? AND version=(
        SELECT MAX(p.version) FROM b1_operating_notes p WHERE p.owner=n.owner AND p.shop=n.shop AND p.id=n.id)
        ${where} ORDER BY ${order} created DESC LIMIT 50`).all(owner, shop, ...words, ...words);
      return z.array(recordSchema).parse(rows).map(note);
    },
  );
}

/** 仅按需查找本店已发布的笔记编号。上游索引不能提供正文或决定可见版本，实际读取交给资料工具。 */
export async function recallOperatingNoteFiles(
  owner: string, shop: string, question: string, signal?: AbortSignal,
): Promise<string[]> {
  if (!question.trim()) return [];
  requireOwnedShop(owner, shop);
  const hasNotes = withShopDb(
    /** 未接入笔记或从未发布的门店无需调用索引。 */
    (db: DatabaseSync): boolean => {
      noteSchema(db);
      return !!db.prepare("SELECT 1 FROM b1_operating_notes WHERE owner=? AND shop=? LIMIT 1").get(owner, shop);
    },
  );
  if (!hasNotes) return [];
  const ids = new Set<string>();
  for (const note of listOperatingNotes(owner, shop, question)) {
    if (note.workspaceFileId) ids.add(note.workspaceFileId);
    if (ids.size >= 3) return [...ids];
  }
  if (!remeShopEnabled(shop)) return [...ids];
  let paths: string[];
  try { paths = await searchReMe(shop, question, signal); }
  catch (error) {
    signal?.throwIfAborted();
    // 索引维护期间保留本店关键字匹配，日志不含检索词及索引路径。
    console.warn("[B1] 笔记索引暂不可用，仅返回本地匹配", error instanceof Error ? error.name : "unknown");
    return [...ids];
  }
  return withShopDb(
    /** 老路径可能命中多个修订，始终回到经营者名下最新的已发布版本。 */
    (db: DatabaseSync): string[] => {
      const lookup = db.prepare(`SELECT DISTINCT n.workspace_id FROM b1_note_reme_refs r JOIN b1_operating_notes n
        ON n.owner=r.owner AND n.shop=r.shop AND n.id=r.id WHERE r.owner=? AND r.shop=? AND r.path=?
        AND n.version=(SELECT MAX(p.version) FROM b1_operating_notes p WHERE p.owner=n.owner AND p.shop=n.shop AND p.id=n.id)
        AND n.workspace_id!='' LIMIT 3`);
      for (const path of paths) {
        for (const row of lookup.iterate(owner, shop, path)) {
          ids.add(String(row.workspace_id));
          if (ids.size >= 3) return [...ids];
        }
      }
      return [...ids];
    },
  );
}

/** 同一次外部提炼可以按键对账，发布失败后只做有限次恢复。 */
const captureLimits = {
  /** 首次处理加两次失败重试，避免长期故障时不断调用提炼服务。 */
  attempts: 3,
  /** 租约覆盖工作进程的轮询超时，进程退出后才允许重新认领。 */
  leaseMs: 240_000,
  /** 给失效的外部服务或本地存储留出恢复间隔。 */
  retryMs: 15_000,
} as const;

/** 按会话授权读取笔记整理进度，尚未发布的候选不会作为成功记录返回。 */
export function noteCaptureState(owner: string, shop: string, session: string): NoteCaptureState {
  requireOwnedShop(owner, shop);
  return withShopDb(
    /** 同一会话有多个任务时优先返回仍在执行的任务，否则报告最近一次的结果。 */
    (db: DatabaseSync): NoteCaptureState => {
      const business = checkSession(db, owner, shop, session) === "business";
      noteSchema(db);
      const autoCapture = consent(db, owner, shop, session);
      const now = Date.now();
      if (business) {
        if (!autoCapture) return { captureStatus: "idle", ...(remeShopEnabled(shop) && { autoCapture }) };
        captureSchema(db);
        const capture = db.prepare(`SELECT c.status,c.attempt,c.lease FROM b1_note_captures c
          JOIN b1_runs r ON r.id=c.run WHERE r.session=? AND r.owner=? AND r.scope=?
          ORDER BY (c.status IN ('queued','running','failed') AND (c.attempt<? OR (c.status='running' AND c.lease>?))) DESC,
          r.seq DESC LIMIT 1`).get(session, owner, shop, captureLimits.attempts, now);
        if (capture?.status === "queued" || capture?.status === "running" || capture?.status === "failed") {
          const retry = Number(capture.attempt) < captureLimits.attempts || (capture.status === "running" && Number(capture.lease) > now);
          return { autoCapture, captureStatus: retry ? "running" : "idle",
            captureNotice: !retry ? "本次经营笔记尚未发布，可从原话重新保存。"
              : capture.status === "failed" ? "经营笔记尚未发布，等待重试。" : "正在整理已授权的经营原话。" };
        }
        if (capture?.status === "skipped") return { autoCapture, captureStatus: "idle", captureNotice: "本次未提炼到可保存的经营事实。" };
        if (capture?.status === "published") return { autoCapture, captureStatus: "idle", captureNotice: "已将授权原话整理为新的经营笔记。" };
        return { autoCapture, captureStatus: "idle" };
      }
      const last = db.prepare(`SELECT status,lease FROM b1_note_jobs WHERE owner=? AND shop=? AND session=?
        ORDER BY (status='running' AND lease>?) DESC, created DESC LIMIT 1`).get(owner, shop, session, now);
      if (last?.status === "running" && Number(last.lease) > now) {
        return { autoCapture, captureStatus: "running", captureNotice: "正在整理本次会话的经营笔记。" };
      }
      if (last?.status === "failed" || last?.status === "running") {
        return { autoCapture, captureStatus: "idle", captureNotice: "此前的一条经营笔记未能整理完成，可从原消息再次保存。" };
      }
      return { autoCapture, captureStatus: "idle" };
    },
  );
}

/** 本轮自动整理队列。原文只存于受理记录，候选在发布前不进入经营笔记、工作区或召回路径。 */
function captureSchema(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS b1_note_captures(
      run TEXT PRIMARY KEY REFERENCES b1_runs(id) ON DELETE CASCADE, fingerprint TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('queued','running','failed','published','skipped')),
      attempt INTEGER NOT NULL DEFAULT 0, lease INTEGER NOT NULL DEFAULT 0, candidate TEXT);
    CREATE INDEX IF NOT EXISTS b1_capture_pending ON b1_note_captures(status,lease);
    CREATE TRIGGER IF NOT EXISTS b1_capture_revoke AFTER DELETE ON b1_sessions BEGIN
      DELETE FROM b1_note_consent WHERE session=OLD.id AND owner=OLD.owner AND shop=OLD.scope;
    END;
    CREATE TRIGGER IF NOT EXISTS b1_capture_stop AFTER UPDATE OF status ON b1_runs
      WHEN NEW.status IN ('stopping','stopped','failed','waiting') BEGIN
        DELETE FROM b1_note_captures WHERE run=NEW.id;
      END`);
}

/** 确认会话同意、本轮许可和实际原话仍然匹配。服务凭据与运营资料不会交给提炼进程。 */
function captureSource(db: DatabaseSync, run: Run): { source: NoteSource; fingerprint: string } {
  const { captureText } = contextSchema.parse(JSON.parse(run.input));
  if (!captureText || !consent(db, run.owner, run.scope, run.session) || !remeShopEnabled(run.scope)) {
    throw new ShopError(403, "请先开启本会话的自动整理，并明确选择可长期保存的原话。");
  }
  const source = verifiedQuote(db, run, captureText);
  return { source, fingerprint: digest(JSON.stringify([run.id, run.owner, run.scope, source])) };
}

/** 只在商户受理事务内入队，不接受工具提供的原话。未勾选本轮授权时不产生任何任务。 */
export function queueNoteCapture(db: DatabaseSync, run: Run): void {
  if (!contextSchema.parse(JSON.parse(run.input)).captureText) return;
  noteSchema(db);
  const { fingerprint } = captureSource(db, run);
  captureSchema(db);
  db.prepare("INSERT INTO b1_note_captures(run,fingerprint,status) VALUES(?,?,'queued')").run(run.id, fingerprint);
}

/** 仅对保留候选的已授权任务重试本地发布，不能让候选参与目录检索。 */
const candidateSchema = z.strictObject({
  title: z.string().min(1).max(85), body: z.string().min(1).max(30000), path: z.string().min(1),
});
/** 每次处理独占一个租约，失败只在有限次数内按相同外部请求编号重试。 */
interface CaptureTask {
  run: Run;
  source: NoteSource;
  attempt: number;
  requestId: string;
  candidate: z.infer<typeof candidateSchema> | null;
}

/** 核验失败立即撤销未发布候选；会话删除由外键同时清除任务。 */
function permittedCapture(db: DatabaseSync, run: Run, fingerprint: string): NoteSource | null {
  try {
    const checked = captureSource(db, run);
    if (run.status === "done" && checked.fingerprint === fingerprint) return checked.source;
  } catch (error) {
    if (!(error instanceof ShopError)) throw error;
  }
  db.prepare("DELETE FROM b1_note_captures WHERE run=?").run(run.id);
  return null;
}

/** 只领取成功结束轮次的授权内容，在数据库锁内决定哪些失租或未发布的候选可以恢复。 */
function claimCapture(db: DatabaseSync): CaptureTask | null {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='b1_note_captures'").get()) return null;
  return transaction(db,
    /** 有在途租约时不再提炼；进程崩溃后同一外部请求编号允许对账。 */
    (): CaptureTask | null => {
      const now = Date.now();
      const row = db.prepare(`SELECT c.run,c.attempt,c.fingerprint,c.candidate FROM b1_note_captures c
        JOIN b1_runs r ON r.id=c.run WHERE r.status='done' AND c.status IN ('queued','running','failed')
        AND c.attempt<? AND c.lease<=? ORDER BY r.seq LIMIT 1`).get(captureLimits.attempts, now);
      if (!row) return null;
      const run = readRun(db, String(row.run));
      const source = permittedCapture(db, run, String(row.fingerprint));
      if (!source) return null;
      const attempt = Number(row.attempt) + 1;
      db.prepare("UPDATE b1_note_captures SET status='running',attempt=?,lease=? WHERE run=?")
        .run(attempt, now + captureLimits.leaseMs, run.id);
      return { run, source, attempt, requestId: "capture:" + run.id,
        candidate: row.candidate ? candidateSchema.parse(JSON.parse(String(row.candidate))) : null };
    },
  );
}

/** 保存候选和最终发布前分别复核当前的租约代次、商户授权及来源，防止关闭后再开启使旧任务复活。 */
function activeCapture(db: DatabaseSync, task: CaptureTask): boolean {
  const row = db.prepare("SELECT fingerprint FROM b1_note_captures WHERE run=? AND attempt=? AND status='running' AND lease>?")
    .get(task.run.id, task.attempt, Date.now());
  return Boolean(row && permittedCapture(db, readRun(db, task.run.id), String(row.fingerprint)));
}

/** 工作进程每次轮询最多等待一次整理。外部提炼与本地发布分开提交，发布失败优先复用已取得的候选。 */
export async function processNoteCapture(signal: AbortSignal): Promise<boolean> {
  signal.throwIfAborted();
  const task = withShopDb(claimCapture);
  if (!task) return false;
  const { run, source, requestId } = task;
  try {
    const candidate = task.candidate ?? await distillOperatingNote(run.scope, digest(requestId), run.created_at,
      [source], false, signal);
    signal.throwIfAborted();
    if (!task.candidate) {
      const ready = writeChat(
        /** 先登记未发布结果。无合适经营事实时终止本次任务，无需再次提交。 */
        (db: DatabaseSync): boolean => {
          if (!activeCapture(db, task)) return false;
          if (!candidate) {
            db.prepare("UPDATE b1_note_captures SET status='skipped',lease=0 WHERE run=?").run(run.id);
            return false;
          }
          db.prepare("UPDATE b1_note_captures SET candidate=? WHERE run=?")
            .run(JSON.stringify(candidateSchema.parse(candidate)), run.id);
          return true;
        },
      );
      if (!ready) return true;
    }
    if (candidate) writeChat(
      /** 只有当前受理的原话可以新建一条笔记，自动整理不得更正已有版本。 */
      (db: DatabaseSync): void => {
        if (!activeCapture(db, task)) return;
        publishNoteVersion(db, run.owner, run.scope, { ...candidate, requestId, created: run.created_at,
          sources: [source], id: randomUUID(), version: 1 });
        db.prepare("UPDATE b1_note_captures SET status='published',lease=0,candidate=NULL WHERE run=?").run(run.id);
      },
    );
    return true;
  } catch (error) {
    writeChat(
      /** 失败不会释放新租约，也不重建被删除或撤销的任务。 */
      (db: DatabaseSync): void => {
        db.prepare(`UPDATE b1_note_captures SET status='failed',lease=?
          WHERE run=? AND attempt=? AND status='running'`).run(signal.aborted ? 0 : Date.now() + captureLimits.retryMs, run.id, task.attempt);
      },
    );
    signal.throwIfAborted();
    console.warn("[B1] 经营笔记尚未发布", { run: run.id, attempt: task.attempt, error: error instanceof Error ? error.name : "unknown" });
    return true;
  }
}
