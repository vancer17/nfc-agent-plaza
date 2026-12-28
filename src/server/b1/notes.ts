/** B1 经营笔记的来源、授权、修订与发布。ReMe 负责提炼；业务库决定哪些版本对门店可见。 */
import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { NoteCaptureState } from "@/domain/b1/history";
import { withShopDb, requireOwnedShop } from "@/server/shops/store";
import { ShopError } from "@/server/shops/http";
import { contextSchema } from "./chat-input";
import { chatSchema } from "./chat-store";
import { currentScope } from "./group-scope";
import { transaction } from "./host-chat-store";
import { distillOperatingNote, remeShopEnabled, searchReMe, type NoteSource } from "./notes-reme";
import { insertWorkspaceNote,saveWorkspaceNote,workspaceSchema } from "./workspace-store";

export interface OperatingNote {
  id:string;title:string;body:string;revision:number;sourceText:string;sourceAt:string|null;
  sourceSessionId:string|null;sourceTurnId:string|null;updatedAt:string;workspaceFileId:string;
  sources:NoteSource[];
}
interface Draft {text?:string;sessionId?:string;turnId?:string;requestId:string;id?:string;revision?:number;automatic?:boolean}
interface RecordRow {id:string;version:number;title:string;body:string;sources:string;created:string;workspace_id:string;request_key:string}
const hash=(s:string)=>createHash("sha256").update(s).digest("hex");

function schema(db:DatabaseSync) {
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
  if (!db.prepare("PRAGMA table_info(b1_note_jobs)").all().some(c=>c.name==="automatic"))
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
    if (d.automatic || input.evidenceScope !== "store" || input.skip) {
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

function note(row:RecordRow):OperatingNote {
  const sources=JSON.parse(row.sources) as NoteSource[],last=sources.at(-1)!;
  return {id:row.id,title:row.title,body:row.body,revision:row.version,updatedAt:row.created,workspaceFileId:row.workspace_id,
    sourceText:last.text,sourceSessionId:last.sessionId,sourceTurnId:last.turnId,sourceAt:last.at,sources};
}

function latest(db:DatabaseSync,owner:string,shop:string,id:string) {
  return db.prepare("SELECT * FROM b1_operating_notes WHERE owner=? AND shop=? AND id=? ORDER BY version DESC LIMIT 1")
    .get(owner,shop,id) as unknown as RecordRow|undefined;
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

/** 受理笔记请求后只会重放已提交版本、跳过已撤销任务或返回持有租约的提炼输入。 */
type Submission = { saved: RecordRow } | { skipped: true } | {
  created: string; sources: NoteSource[]; id: string; version: number; lease: number;
};

/** 请求重放使用固定输入、提炼时间和请求键。提交前在同一事务内复核来源、权限与版本。 */
export async function saveOperatingNote(owner:string,shop:string,d:Draft):Promise<OperatingNote|null> {
  requireOwnedShop(owner,shop);
  if (!remeShopEnabled(shop)) throw new ShopError(503,"这家门店尚未接入经营笔记服务。");
  const fingerprint=hash(JSON.stringify([d.id||"",d.revision||0,d.sessionId||"",d.turnId||"",d.text||"",!!d.automatic]));
  const start=withShopDb(
    /** 在业务库登记待提炼的来源和版本。 */
    (db: DatabaseSync): Submission => {
      schema(db);
      return transaction(db,
        /** 仅同一请求未提交且无活动租约时允许认领。 */
        (): Submission => {
          const old=db.prepare("SELECT * FROM b1_note_jobs WHERE owner=? AND shop=? AND request_key=?").get(owner,shop,d.requestId);
          if (old && old.fingerprint!==fingerprint) throw new ShopError(409,"这次提交的内容已变化，请重新保存。");
          const saved=db.prepare("SELECT * FROM b1_operating_notes WHERE owner=? AND shop=? AND request_key=?")
            .get(owner,shop,d.requestId) as unknown as RecordRow|undefined;
          if (saved) return {saved} as const;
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
    const result=await distillOperatingNote(shop,hash(owner+":"+shop+":"+d.requestId),start.created,input,!d.automatic);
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
          if ((latest(db,owner,shop,start.id)?.version || 0)!==start.version-1) throw new ShopError(409,"经营笔记已有新版本，请刷新后再更正。");
          if (result) {
            workspaceSchema(db);
            const source=start.sources.at(-1)!;
            const fileId=insertWorkspaceNote(db,owner,shop,{noteId:start.id,revision:start.version,title:result.title,
              markdown:result.body,sessionId:source.sessionId || undefined,turnId:source.turnId || undefined});
            db.prepare("INSERT INTO b1_operating_notes VALUES(?,?,?,?,?,?,?,?,?,?)").run(
              owner,shop,start.id,start.version,result.title,result.body,JSON.stringify(start.sources),start.created,fileId,d.requestId);
            db.prepare("INSERT INTO b1_note_reme_refs VALUES(?,?,?,?,?)").run(owner,shop,start.id,start.version,result.path);
          }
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

function consent(db:DatabaseSync,owner:string,shop:string,session:string) {
  return !!db.prepare("SELECT 1 FROM b1_note_consent WHERE owner=? AND shop=? AND session=? AND enabled=1").get(owner,shop,session);
}

/** 仅为既有原生资料会话保留自动提炼设置，业务会话只允许通过明确的保存动作写入。 */
export function noteCapturePreference(owner: string, shop: string, session: string, enabled: boolean): boolean {
  requireOwnedShop(owner,shop);
  return withShopDb(
    /** 旧设置必须归属本店，不能借业务会话编号开启自动整理。 */
    (db: DatabaseSync): boolean => {
      schema(db);
      if (checkSession(db, owner, shop, session) !== "legacy") throw new ShopError(403, "本会话不支持自动整理笔记。");
      if (enabled===true && !remeShopEnabled(shop)) throw new ShopError(503,"这家门店尚未接入经营笔记服务。");
      transaction(db,
        /** 关闭选择与取消在途提炼任务同事务提交。 */
        (): void => {
          db.prepare("INSERT INTO b1_note_consent VALUES(?,?,?,?) ON CONFLICT(owner,shop,session) DO UPDATE SET enabled=excluded.enabled")
            .run(owner,shop,session,Number(enabled));
          // 即使稍后再开启，在这次关闭前已送去整理的内容也不能回流到门店资料。
          if (!enabled) db.prepare("UPDATE b1_note_jobs SET status='skipped',lease=0 WHERE owner=? AND shop=? AND session=? AND automatic=1 AND status='running'")
            .run(owner,shop,session);
        },
      );
      return consent(db,owner,shop,session);
    },
  );
}
export function readOperatingNote(owner:string,shop:string,id:string,revision?:number) {
  requireOwnedShop(owner,shop);
  const item=withShopDb(db=>{schema(db);return revision?db.prepare("SELECT * FROM b1_operating_notes WHERE owner=? AND shop=? AND id=? AND version=?").get(owner,shop,id,revision) as unknown as RecordRow|undefined:latest(db,owner,shop,id)});
  if (!item) throw new ShopError(404,"未找到本店的经营笔记。");
  return publish(owner,shop,item);
}

const segmenter=new Intl.Segmenter("zh-CN",{granularity:"word"});
const stop=new Set(["门店","我们","这个","那条","一下","之前","上次","一下子","记录","经营","笔记","请问","查询","最近","是否","为什么","可能","记得","相关","怎么","本店","可以"]);
function searchWords(q:string) {
  return [...new Set(Array.from(segmenter.segment(q.toLowerCase())).filter(x=>x.isWordLike && x.segment.length>=2 && !stop.has(x.segment)).map(x=>x.segment))].slice(0,16);
}
export function listOperatingNotes(owner:string,shop:string,q=""):OperatingNote[] {
  requireOwnedShop(owner,shop);
  const words=searchWords(q);
  if (q.trim() && !words.length) return [];
  const rows=withShopDb(db=>{
    schema(db);
    const projection="(n.title || ' ' || n.body || ' ' || n.sources)";
    const where=words.length?" AND ("+words.map(()=>"instr(lower("+projection+"),?)>0").join(" OR ")+")":"";
    const order=words.length?words.map(()=>"CASE WHEN instr(lower("+projection+"),?)>0 THEN 1 ELSE 0 END").join("+")+" DESC,":"";
    return db.prepare(`SELECT n.* FROM b1_operating_notes n WHERE owner=? AND shop=? AND version=(
      SELECT MAX(p.version) FROM b1_operating_notes p WHERE p.owner=n.owner AND p.shop=n.shop AND p.id=n.id)
      ${where} ORDER BY ${order} created DESC LIMIT 50`).all(owner,shop,...words,...words) as unknown as RecordRow[];
  });
  return rows.map(row=>note(row));
}

/** 仅按需查找本店已发布的笔记编号。上游索引不能提供正文或决定可见版本，实际读取交给资料工具。 */
export async function recallOperatingNoteFiles(
  owner: string, shop: string, question: string, signal?: AbortSignal,
): Promise<string[]> {
  if (!question.trim() || !remeShopEnabled(shop)) return [];
  requireOwnedShop(owner, shop);
  const hasNotes = withShopDb(
    /** 未接入笔记或从未发布的门店无需调用索引。 */
    (db: DatabaseSync): boolean => {
      schema(db);
      return !!db.prepare("SELECT 1 FROM b1_operating_notes WHERE owner=? AND shop=? LIMIT 1").get(owner, shop);
    },
  );
  if (!hasNotes) return [];
  const ids = new Set<string>();
  for (const note of listOperatingNotes(owner, shop, question)) {
    if (note.workspaceFileId) ids.add(note.workspaceFileId);
    if (ids.size >= 3) return [...ids];
  }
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

/** 按会话授权读取笔记整理进度，旧任务的租约过期后停止轮询并提示可重试。 */
export function noteCaptureState(owner: string, shop: string, session: string): NoteCaptureState {
  requireOwnedShop(owner, shop);
  return withShopDb(
    /** 同一会话有多个任务时优先返回仍在执行的任务，否则报告最近一次的结果。 */
    (db: DatabaseSync): NoteCaptureState => {
      if (checkSession(db, owner, shop, session) === "business") return { captureStatus: "idle" };
      schema(db);
      const autoCapture = consent(db, owner, shop, session);
      const now = Date.now();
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
