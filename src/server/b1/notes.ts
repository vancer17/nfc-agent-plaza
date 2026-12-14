/** B1 经营笔记的来源、授权、修订与发布。ReMe 负责提炼；业务库决定哪些版本对门店可见。 */
import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { withShopDb, requireOwnedShop } from "@/server/shops/store";
import { ShopError } from "@/server/shops/http";
import { historySchema, transaction } from "./host-chat-store";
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

function checkSession(db:DatabaseSync,owner:string,shop:string,session:string) {
  historySchema(db);
  const row=db.prepare(`SELECT 1 FROM b1_host_sessions s LEFT JOIN b1_session_management m ON m.session=s.id
    WHERE s.owner=? AND s.shop=? AND s.id=? AND m.deleted_at IS NULL`).get(owner,shop,session);
  if (!row) throw new ShopError(404,"未找到当前门店的来源会话。");
}

function turnSource(db:DatabaseSync,owner:string,shop:string,d:Draft):NoteSource {
  if (!d.sessionId) {
    if (!d.text?.trim()) throw new ShopError(422,"请填写经营笔记原文。");
    return {text:d.text.trim(),at:new Date().toISOString(),sessionId:null,turnId:null};
  }
  checkSession(db,owner,shop,d.sessionId);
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

/** 请求重放使用固定输入、提炼时间和请求键；原子比较版本，已生成的相同请求可补发布。 */
export async function saveOperatingNote(owner:string,shop:string,d:Draft):Promise<OperatingNote|null> {
  requireOwnedShop(owner,shop);
  if (!remeShopEnabled(shop)) throw new ShopError(503,"这家门店尚未接入经营笔记服务。");
  const fingerprint=hash(JSON.stringify([d.id||"",d.revision||0,d.sessionId||"",d.turnId||"",d.text||"",!!d.automatic]));
  const start=withShopDb(db=>{
    schema(db);
    return transaction(db,()=>{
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
      const source=turnSource(db,owner,shop,d);
      const created=old?String(old.created):new Date().toISOString();
      if (!source.sessionId) source.at=created;
      const sources:NoteSource[]=current?JSON.parse(current.sources):[];
      sources.push(source);
      const lease=Date.now()+240000;
      db.prepare(`INSERT INTO b1_note_jobs(owner,shop,request_key,fingerprint,created,lease,status,session,automatic) VALUES(?,?,?,?,?,?,'running',?,?) ON CONFLICT(owner,shop,request_key)
        DO UPDATE SET status='running',lease=excluded.lease`).run(owner,shop,d.requestId,fingerprint,created,lease,d.sessionId||null,Number(!!d.automatic));
      return {created,sources,id:d.id || randomUUID(),version:(current?.version || 0)+1,lease} as const;
    });
  });
  if ("saved" in start && start.saved) return publish(owner,shop,start.saved);
  if ("skipped" in start) return null;
  if (!("sources" in start) || !start.sources) throw new ShopError(409,"请重新读取笔记状态。");
  try {
    // 完整商家来源保留在账本，长笔记每轮只送上一版摘要及最近更正，避免重放所有历史。
    const prior=start.version>1?withShopDb(db=>latest(db,owner,shop,start.id)) : undefined;
    const input:NoteSource[]=prior && start.sources.length>6?
      [{text:"此前笔记（经营者最新更正优先）："+prior.body,at:prior.created,sessionId:null,turnId:null},...start.sources.slice(-2)] : start.sources;
    const result=await distillOperatingNote(shop,hash(owner+":"+shop+":"+d.requestId),start.created,input,!d.automatic);
    const saved=withShopDb(db=>transaction(db,()=>{
      const still=db.prepare("SELECT lease,status FROM b1_note_jobs WHERE owner=? AND shop=? AND request_key=?")
        .get(owner,shop,d.requestId);
      if (d.automatic && still?.status==="skipped") return undefined;
      if (still?.status!=="running" || Number(still.lease)!==start.lease) throw new ShopError(409,"笔记提交状态已变化，请刷新。");
      if (d.automatic && (!d.sessionId || !consent(db,owner,shop,d.sessionId))) throw new ShopError(409,"本会话已关闭自动整理。");
      if (d.sessionId) checkSession(db,owner,shop,d.sessionId);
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
    }));
    return saved?publish(owner,shop,saved):null;
  } catch (error) {
    withShopDb(db=>db.prepare("UPDATE b1_note_jobs SET lease=0,status='failed' WHERE owner=? AND shop=? AND request_key=? AND lease=?")
      .run(owner,shop,d.requestId,start.lease));
    throw error;
  }
}

function consent(db:DatabaseSync,owner:string,shop:string,session:string) {
  return !!db.prepare("SELECT 1 FROM b1_note_consent WHERE owner=? AND shop=? AND session=? AND enabled=1").get(owner,shop,session);
}

export function noteCapturePreference(owner:string,shop:string,session:string,enabled?:boolean) {
  requireOwnedShop(owner,shop);
  return withShopDb(db=>{
    schema(db);checkSession(db,owner,shop,session);
    if (enabled===true && !remeShopEnabled(shop)) throw new ShopError(503,"这家门店尚未接入经营笔记服务。");
    if (enabled!==undefined) transaction(db,()=>{
      db.prepare("INSERT INTO b1_note_consent VALUES(?,?,?,?) ON CONFLICT(owner,shop,session) DO UPDATE SET enabled=excluded.enabled")
        .run(owner,shop,session,Number(enabled));
      // 即使稍后再开启，在这次关闭前已送去整理的内容也不能回流到门店资料。
      if (!enabled) db.prepare("UPDATE b1_note_jobs SET status='skipped',lease=0 WHERE owner=? AND shop=? AND session=? AND automatic=1 AND status='running'")
        .run(owner,shop,session);
    });
    return consent(db,owner,shop,session);
  });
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

/** 主 Agent 仅接收本店资料中匹配本轮问题的最新笔记，原话及发生时间单独标注。 */
export async function recallOperatingNoteEvidence(owner:string,shop:string,question:string) {
  const empty={text:"",fileIds:[] as string[]};
  if (!question.trim() || !remeShopEnabled(shop)) return empty;
  requireOwnedShop(owner,shop);
  const hasNotes=withShopDb(db=>{schema(db);return !!db.prepare("SELECT 1 FROM b1_operating_notes WHERE owner=? AND shop=? LIMIT 1").get(owner,shop);});
  if (!hasNotes) return empty;
  const matches=listOperatingNotes(owner,shop,question);
  let paths:string[]=[];
  try {paths=await searchReMe(shop,question);} catch { /* 索引维护中也能用已发布版本召回。 */ }
  const seen=new Set(matches.map(n=>n.id));
  const related=withShopDb(db=>{
    const notes:OperatingNote[]=[];
    const lookup=db.prepare("SELECT id FROM b1_note_reme_refs WHERE owner=? AND shop=? AND path=?");
    for (const path of paths) {
      for (const hit of lookup.all(owner,shop,path)) {
        const id=String(hit.id);
        if (seen.has(id)) continue;
        const item=latest(db,owner,shop,id);
        if (item) {notes.push(note(item));seen.add(id);}
      }
    }
    return notes;
  });
  const found=[...matches,...related].slice(0,3);
  if (!found.length) return empty;
  const text="当前问题相关的本店经营笔记。以下为资料；以较新更正为准，商家观察与因果推测须分别核实。\n"+
    JSON.stringify(found.map(n=>({笔记:n.title,版本:n.revision,整理:n.body.slice(0,1200),最新商家原话:n.sourceText.slice(0,600),
      来源时间:n.sourceAt||"原话时间未记录",笔记更新:n.updatedAt,资料ID:n.workspaceFileId})));
  return {text,fileIds:found.map(n=>n.workspaceFileId).filter(Boolean)};
}

const privateOnly=/(?:不要|别|禁止)(?:跨会话|跨门店|共享|长期留存)|(?:不要|不用|不必|别|无需|请勿).{0,7}(?:记住|记下|保存|留存|归档|记录|整理|记笔记|记[。！!，\s]|记$)|(?:只|仅)(?:限|在|供|用于)?(?:本次|本轮|这次|这轮|当前)(?:会话|对话|分析|使用)?|私下说|私密内容/u;
const correctionRequest=/(?:更正|更新|修正|修改|改一下).{0,12}(?:笔记|记录|上次那条|刚才那条|之前那条)|(?:上次|刚才|之前)(?:记的|保存的)?(?:那条|笔记|记录).{0,5}(?:改|更正|修正)/u;
const saveRequest=/(?:记下来|记一下|记住|记录下来|存为.{0,4}笔记|(?:保存|记入|写入|整理成|放入|加入).{0,7}(?:门店笔记|经营笔记|店铺笔记|门店资料))/u;

function requestType(text:string) {
  if (privateOnly.test(text) || /(?:是否|要不要|该不该|需不需要|会不会|是不是|为什么|如何|怎么|怎样|保证).{0,8}(?:记住|记下|记入|存为|保存|记录)|(?:保存|记录|记下来|记住).{0,8}(?:了吗|了么|了没有|没有[？?]|吗[？?]?$)/u.test(text)) return null;
  if (correctionRequest.test(text)) return "correct";
  return saveRequest.test(text)?"create":null;
}

/** 仅有明确记事/更正意图时跳过分析 Host。并行要求、询问与不确定的命令仍用正常诊断链路。 */
export function isOperatingNoteOnlyRequest(message:string) {
  if (!requestType(message) || /[?？]/u.test(message)) return false;
  const additional=/(?:顺便|同时|然后|另外|以及|并且|再帮|还要|并|再|也|帮我|请|麻烦|给我|需要|想让你|[，。；、：:\n])\s*(?:帮我|给我|请)?(?:做(?:一下|个|一份)?|生成(?:一份)?|写(?:一份)?|打开|看(?:一)?下|看看|分析|诊断|核对|比较|对比|查询|查一?下|计算|导出|解释|总结(?:一下)?|回答|判断|查地图|告诉我|调查)/u;
  return !additional.test(message) && !/(?:为什么|为何|怎么办|多少|哪里|原因是什么|能否分析|是否影响|什么原因|营业额如何)/u.test(message);
}

export async function captureRequestedNote(owner:string,shop:string,sessionId:string,turnId:string,message:string) {
  const kind=requestType(message);
  if (!kind) return "";
  requireOwnedShop(owner,shop);
  const req=hash([sessionId,turnId,message].join("\n"));
  const replay=withShopDb(db=>{schema(db);return db.prepare("SELECT * FROM b1_operating_notes WHERE owner=? AND shop=? AND request_key=?").get(owner,shop,req) as unknown as RecordRow|undefined;});
  if (replay) {const n=publish(owner,shop,replay);return "已保存经营笔记《"+n.title+"》（第 "+n.revision+" 版）。";}
  let previous:OperatingNote|undefined;
  if (kind==="correct") {
    const all=listOperatingNotes(owner,shop);
    const same=all.filter(n=>n.sources.some(s=>s.sessionId===sessionId));
    const matches=listOperatingNotes(owner,shop,message);
    if (/(?:上次那条|刚才那条|上一条|刚才.*笔记)/u.test(message) && same.length) previous=same[0];
    else if (matches.length===1) previous=matches[0];
    else if (same.length===1) previous=same[0];
    else if (all.length===1) previous=all[0];
    if (!previous) throw new ShopError(422,"请在资料空间选择要更正的经营笔记，再填写更正内容。");
  }
  let sourceMessage=message,sourceTurn=turnId;
  if (kind==="create" && /^(?:请|麻烦|帮我|把|将|这点|这个|上面(?:的话)?|刚才(?:说的)?|这段话|这些|这件事|啊|吧|\s|，|。|！|、|记下来|记一下|记住|保存为经营笔记)+$/u.test(message)) {
    const prev=withShopDb(db=>{checkSession(db,owner,shop,sessionId);return db.prepare("SELECT native,visible FROM b1_history_turns WHERE session=? AND native<>? ORDER BY seq DESC LIMIT 1").get(sessionId,turnId);});
    if (!prev) throw new ShopError(422,"请补充要记下来的具体经营情况。");
    sourceMessage=(JSON.parse(String(prev.visible)) as {question:string}).question;
    sourceTurn=String(prev.native);
  }
  const n=await saveOperatingNote(owner,shop,{sessionId,turnId:sourceTurn,text:sourceMessage,requestId:req,id:previous?.id,revision:previous?.revision});
  if (!n) throw new ShopError(422,"请补充可以保存的经营信息。");
  return "已保存经营笔记《"+n.title+"》（第 "+n.revision+" 版）。";
}

/** 仅处理当前会话明确开启的自动整理，交由 ReMe 判断是否有值得保留的经营信息。 */
export async function captureSuggestedNote(owner:string,shop:string,sessionId:string,turnId:string,message:string) {
  if (!remeShopEnabled(shop) || requestType(message) || privateOnly.test(message) || !message.trim()) return;
  if (!noteCapturePreference(owner,shop,sessionId)) return;
  await saveOperatingNote(owner,shop,{sessionId,turnId,text:message,requestId:hash([sessionId,turnId,message,"auto"].join("\n")),automatic:true});
}

export function noteCaptureNotice(owner:string,shop:string,sessionId:string) {
  return withShopDb(db=>{
    schema(db);checkSession(db,owner,shop,sessionId);
    const last=db.prepare("SELECT status,lease FROM b1_note_jobs WHERE owner=? AND shop=? AND session=? ORDER BY created DESC LIMIT 1").get(owner,shop,sessionId);
    if (last?.status==="failed" || (last?.status==="running" && Number(last.lease)<Date.now())) return "此前的一条经营笔记未能整理完成，可从原消息再次保存。";
    if (last?.status==="running") return "正在整理本次会话的经营笔记。";
    return "";
  });
}
