/** C1 持久化契约。由 Web 和独立 Node 进程共用，不依赖 Next、模型或客户端。 */
import { z } from "zod";
import type { DatabaseSync } from "node:sqlite";
import type { VariantRequest, BrandSettings } from "../../domain/c1/variants.ts";
import type { StudioCapabilities, StudioSubtitle, StudioPublication, StudioAction, StudioTurn, StudioVersion, StudioGenerated } from "../../domain/c1/studio.ts";

/** 每轮请求的用户输入。 */
export type CreateTurn = Extract<StudioAction, { action: "create" }> & {
  /** 仅服务端生成的批次计划与已确认风格快照，普通创作接口不可写入。 */
  batch?:{plan:VariantRequest; index:number; brand?:BrandSettings};
};
/** 只持久化工程和视频元数据。可访问的链接按请求身份生成。 */
export type GeneratedItem = Omit<StudioGenerated, "url">;
/** 生成素材通过报价关联到唯一的原始任务，后续版本无需重复拷贝。 */
export type RenderInfo = Pick<StudioVersion, "durationMs" | "width" | "height" | "clips" | "subtitles" | "editable" | "effects" | "logoId" | "sound" | "hasForeground" | "creativeNote"> & { generated?: GeneratedItem[] };
/** 只接受工作进程预定义的失败类别，不接收上游原始文本、参数或堆栈。 */
export const creationFailure = z.object({
  stage:z.enum(["plan_timeline_pro","revise_timeline","render_video","assistant"]),
  reason:z.enum(["parameters","sequence","execution","incomplete","limit","unchanged"]),
}).strict();
/** 未出片任务的业务结果独立于进程退出状态，允许失败时保留已经验收的候选。 */
export interface TurnExtras { failure?: z.infer<typeof creationFailure>; mix?: boolean; publication?: StudioPublication; transcript?: StudioSubtitle[]; candidates?: GeneratedItem[] }
/** 未渲染的产物只在相应类型的轮次中解包。 */
export function turnExtras(row: TurnRow): TurnExtras {
  return row.result && !row.version ? JSON.parse(row.result) as TurnExtras : {};
}

/** 仅最近一次成功试听可播放，失败、取消和正式混音都不能占用试听地址。 */
export function latestMix(db: DatabaseSync, session: string): TurnRow | undefined {
  return db.prepare(`SELECT * FROM c1_turns WHERE session=? AND status='completed' AND version IS NULL
    AND input->>'$.soundPreview'=1 AND result->>'$.mix'=1 ORDER BY rowid DESC LIMIT 1`)
    .get(session) as unknown as TurnRow | undefined;
}

/** 会话绑定内容归属和门店，不绑定可能停用的单个点位。 */
export interface SessionRow {
  id: string; owner: string; shop: string; title: string; updated: string;
  base: number | null; adopted: number | null;
}
/** 服务端分配独立任务编号，避免用浏览器的去重键作为文件路径。 */
export interface TurnRow {
  id: string; session: string; owner: string; request: string;
  input: string; status: StudioTurn["status"]; created: string; reply: string;
  version: number | null; result: string | null;
}

/** 任务与产物一对一。没有实际成片的追问、失败或停止不会分配版号。 */
export function initializeStudio(db: DatabaseSync): void {
  // 仅含供应商明确确认的失败终态。空值兼容旧任务、运行中和暂时无法核实的任务。
  const failureColumn = "providerFailure TEXT CHECK(providerFailure IN ('FAILED','CANCELED'))";
  db.exec(`
    CREATE TABLE IF NOT EXISTS c1_sessions (
      id TEXT PRIMARY KEY, owner TEXT NOT NULL, shop TEXT NOT NULL, title TEXT NOT NULL,
      updated TEXT NOT NULL, base INTEGER, adopted INTEGER);
    CREATE INDEX IF NOT EXISTS c1_recent ON c1_sessions(owner,shop,updated DESC);
    CREATE TABLE IF NOT EXISTS c1_turns (
      id TEXT PRIMARY KEY, session TEXT NOT NULL REFERENCES c1_sessions(id), owner TEXT NOT NULL,
      request TEXT NOT NULL, input TEXT NOT NULL, created TEXT NOT NULL, reply TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL CHECK(status IN ('queued','running','failed','stopped','completed')),
      version INTEGER, result TEXT, UNIQUE(owner,request), UNIQUE(session,version));
    CREATE INDEX IF NOT EXISTS c1_queue ON c1_turns(status,created);
    CREATE UNIQUE INDEX IF NOT EXISTS c1_active ON c1_turns(session) WHERE status IN ('queued','running');
    CREATE TABLE IF NOT EXISTS c1_materials (
      session TEXT NOT NULL REFERENCES c1_sessions(id), asset TEXT NOT NULL, PRIMARY KEY(session,asset));
    CREATE TABLE IF NOT EXISTS c1_charges (
      id TEXT PRIMARY KEY, turn TEXT UNIQUE NOT NULL REFERENCES c1_turns(id), owner TEXT NOT NULL,
      proposal TEXT NOT NULL, cost INTEGER NOT NULL CHECK(cost>0),
      state TEXT NOT NULL CHECK(state IN ('waiting','declined','approved','used')), authorized INTEGER);
    CREATE TABLE IF NOT EXISTS c1_generations (
      charge TEXT PRIMARY KEY REFERENCES c1_charges(id) ON DELETE CASCADE,
      providerTask TEXT, asset TEXT, ${failureColumn});
    -- 只记录供应商回传的用量与按公开单价的估算，十亿分之一元。实际结算以供应商账单为准。
    CREATE TABLE IF NOT EXISTS c1_usage (
      charge TEXT PRIMARY KEY REFERENCES c1_charges(id) ON DELETE CASCADE,
      units TEXT NOT NULL, estimatedNano INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS c1_polls (
      turn TEXT PRIMARY KEY REFERENCES c1_turns(id) ON DELETE CASCADE,
      charge TEXT NOT NULL REFERENCES c1_generations(charge) ON DELETE CASCADE,
      due INTEGER NOT NULL, deadline INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS c1_cost ON c1_charges(owner,authorized);
    CREATE TABLE IF NOT EXISTS c1_past_cost (owner TEXT NOT NULL, cost INTEGER NOT NULL, authorized INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS c1_music (
      id TEXT PRIMARY KEY, session TEXT NOT NULL REFERENCES c1_sessions(id) ON DELETE CASCADE,
      name TEXT NOT NULL, durationMs INTEGER NOT NULL, bytes INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS c1_music_session ON c1_music(session);
    -- 本地计算素材随来源任务一并回收。inputs 保留可见原件的编号，供读取前复核其当前授权。
    CREATE TABLE IF NOT EXISTS c1_computed (
      id TEXT PRIMARY KEY, turn TEXT NOT NULL REFERENCES c1_turns(id) ON DELETE CASCADE,
      asset TEXT NOT NULL, inputs TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS c1_computed_turn ON c1_computed(turn);
    CREATE TABLE IF NOT EXISTS c1_publications (
      session TEXT NOT NULL REFERENCES c1_sessions(id) ON DELETE CASCADE, version INTEGER NOT NULL,
      revision INTEGER NOT NULL, draft TEXT NOT NULL, PRIMARY KEY(session,version));
    CREATE TABLE IF NOT EXISTS c1_capabilities (singleton INTEGER PRIMARY KEY CHECK(singleton=1), features TEXT NOT NULL);
    -- 本店主动保存的可复用设置，独立于作品生命周期，不包含媒体或费用授权。
    CREATE TABLE IF NOT EXISTS c1_brands (
      id TEXT PRIMARY KEY, owner TEXT NOT NULL, shop TEXT NOT NULL, name TEXT NOT NULL,
      revision INTEGER NOT NULL, settings TEXT NOT NULL, UNIQUE(owner,shop,name));
    CREATE TABLE IF NOT EXISTS c1_worker (singleton INTEGER PRIMARY KEY CHECK(singleton=1), heartbeat INTEGER NOT NULL);
  `);
  const present = db.prepare("SELECT 1 FROM pragma_table_info('c1_generations') WHERE name='providerFailure'");
  if (!present.get()) {
    try { db.exec("ALTER TABLE c1_generations ADD COLUMN " + failureColumn); }
    catch (error) {
      // Web 和工作进程可能同时首次打开旧库。只接受另一进程已完成迁移的情形。
      if (!present.get()) throw error;
    }
  }
}

/** 已验证的请求只在入库前解析用户输入，读回同一个应用版本写入的结构。 */
export function turnInput(row: TurnRow): CreateTurn {
  return JSON.parse(row.input) as CreateTurn;
}

/** 返回有实际文件的版本摘要。 */
export function renderInfo(row: TurnRow): RenderInfo | null {
  return row.version && row.result ? JSON.parse(row.result) as RenderInfo : null;
}

/** 一次最多交付的成片和记录条数有上限，历史按提交顺序读取。 */
export function readTurns(db: DatabaseSync, session: string): TurnRow[] {
  return db.prepare("SELECT * FROM c1_turns WHERE session=? ORDER BY rowid").all(session) as unknown as TurnRow[];
}

/** 以时间戳区分可接单服务和已离线的历史队列。 */
export function workerReady(db: DatabaseSync): boolean {
  const last = db.prepare("SELECT heartbeat FROM c1_worker WHERE singleton=1").get();
  return !!last && Date.now() - Number(last.heartbeat) < 30_000;
}

/** 文件类型来自已验证的供应商回执。请求和模型均不能直接指定扩展名。 */
export function generatedMedia(kind: GeneratedItem["kind"]): { suffix:string; type:string } {
  if (kind === "music") return {suffix:".m4a", type:"audio/mp4"};
  if (kind === "voice" || kind === "effect") return {suffix:".wav", type:"audio/wav"};
  if (kind === "transition") return {suffix:".mp4", type:"video/mp4"};
  return {suffix:".png", type:"image/png"};
}

/** 已消费的授权只在原作品内可查，交付素材和供应商任务号独立于成片版本。 */
export function generationReceipt(db: DatabaseSync, session: string, id: string) {
  if (!/^g-[0-9a-f-]{36}$/.test(id)) return;
  const row = db.prepare(`SELECT t.id,t.input,t.status,t.request,q.proposal,r.providerTask,r.providerFailure,r.asset,
    EXISTS(SELECT 1 FROM c1_turns u WHERE u.session=t.session AND u.status='completed'
      AND u.input->>'$.resumeAssetId'='g-'||q.id) AS recovered FROM c1_generations r
    JOIN c1_charges q ON q.id=r.charge JOIN c1_turns t ON t.id=q.turn AND t.owner=q.owner
    WHERE t.session=? AND q.id=? AND q.state='used'`).get(session,id.slice(2));
  if (!row) return;
  const asset = row.asset ? JSON.parse(String(row.asset)) as GeneratedItem : undefined;
  if (asset && asset.id !== id) throw new Error("生成回执与授权不匹配");
  const providerTask = row.providerTask ? String(row.providerTask) : undefined;
  const failure = !asset && (row.providerFailure === "FAILED" || row.providerFailure === "CANCELED")
    ? row.providerFailure : undefined;
  return { asset, recovered:!!row.recovered, status:row.status, providerTask, failure, resumable: !!asset || (!!providerTask && !failure),
    request: String(row.request), original: JSON.parse(String(row.input)) as CreateTurn, proposal: String(row.proposal) };
}

/** 失败、停止及重启后的历史轮次共享同一份回执说明，绝不暴露任务号或供应商原文。 */
export function generationMessage(entry: ReturnType<typeof generationReceipt>): string | undefined {
  if (entry?.asset) return "素材已保存，成片未完成。可直接使用这份素材重试剪辑。";
  if (entry?.failure) {
    const result = entry.failure === "CANCELED" ? "已取消" : "失败";
    return (JSON.parse(entry.proposal).kind === "transition" ? "过渡镜头生成" : "生成任务") + result + "，原任务已结束。如需重新生成，请发起新请求。费用以供应商账单为准。";
  }
  if (entry?.providerTask) return JSON.parse(entry.proposal).kind === "transition" ?
    "已记录原视频任务，可以继续查询，无需重新生成。" : "已记录原任务，可以继续查询，无需重新生成。";
}

/** 同作品内的计算候选按交付顺序读取。只使用已成功提交的原始轮次，不从版本反推来源。 */
export function computedItems(db:DatabaseSync, session:string): {turn:string; asset:GeneratedItem; inputs:string[]}[] {
  return db.prepare(`SELECT c.turn,c.asset,c.inputs FROM c1_computed c JOIN c1_turns t ON t.id=c.turn
    WHERE t.session=? AND t.status IN ('completed','failed') ORDER BY c.rowid`).all(session)
    .map(/** 只有宿主可写入素材信息和输入授权。 */ row => ({
      turn:String(row.turn), asset:JSON.parse(String(row.asset)) as GeneratedItem,
      inputs:JSON.parse(String(row.inputs)) as string[],
    }));
}

/** 单个作品的额外计算文件总数受限，避免无界增加每轮所需的拷贝和挂载。 */
export const computationLimit = 24;

/** 独立生成目录与视频任务目录分开回收，兼容历史版本随稿存放的生成素材。 */
export function originTask(db: DatabaseSync, session: string, asset: string): string | undefined {
  if (/^c-[0-9a-f-]{36}$/.test(asset)) {
    const source = db.prepare(`SELECT t.id FROM c1_computed c JOIN c1_turns t ON t.id=c.turn
      WHERE c.id=? AND t.session=? AND t.status IN ('completed','failed')`).get(asset,session);
    return source && String(source.id);
  }
  if (!/^g-[0-9a-f-]{36}$/.test(asset)) return;
  const receipt = generationReceipt(db,session,asset);
  if (receipt) return receipt.asset ? "receipts/" + session + "/" + asset.slice(2) : undefined;
  const row = db.prepare(`SELECT t.id FROM c1_turns t JOIN c1_charges q ON t.id=q.turn
    WHERE t.session=? AND t.version IS NOT NULL AND q.state='used' AND q.id=?`).get(session,asset.slice(2));
  return row && String(row.id);
}

/** 仅用于描述本机装配情况，实际操作还要检查工作进程心跳。 */
export function studioCapabilities(db:DatabaseSync): StudioCapabilities | undefined {
  const row = db.prepare("SELECT features FROM c1_capabilities WHERE singleton=1").get();
  return row ? JSON.parse(String(row.features)) as StudioCapabilities : undefined;
}
