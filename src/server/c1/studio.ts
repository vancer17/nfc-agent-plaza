/** 经营内容工作台。浏览器只能提交已获授权的素材和指令，路径、账号及版本号由服务端确定。 */
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { studioAssetLimit, type StudioAction, type StudioSession, type StudioSource,
  type StudioState, type StudioTurn, type StudioVersion } from "@/domain/c1/studio";
import { currentA2Entry, requireContentCard } from "@/server/a2/entry-scope";
import { assetView, dataRoot, transaction, type AssetRow } from "@/server/a2/library";
import { withGenerationLibrary } from "@/server/a2/generation-store";
import { resolveMerchantContext } from "@/server/merchant-context";
import { RequestError } from "@/server/request";
import { listStudioSources } from "./projects";
import { initializeStudio, readTurns, renderInfo, turnInput, workerReady, type CreateTurn,
  type SessionRow, type TurnRow } from "./storage";

/** 每次请求重新核验门店身份。传入任何卡都不能改变账号。 */
interface Scope { owner: string; shop: string; card: string; session: string | null }

/** 含重复标识的请求不参与作用域选择。 */
function scopeOf(request: Request): Scope {
  const merchant = resolveMerchantContext(request);
  const query = new URL(request.url).searchParams;
  const card = query.get("cardId")?.trim().toUpperCase();
  const session = query.get("sessionId");
  if (!card || card.length > 80 || query.getAll("cardId").length !== 1 ||
      query.getAll("sessionId").length > 1 || (session !== null && !/^[a-f0-9-]{36}$/.test(session))) {
    throw new RequestError(400, "请从当前门店重新打开创作工作台。");
  }
  requireContentCard(card, merchant.owner);
  return { owner: merchant.contentOwner, shop: currentA2Entry(card).shop.merchant.id, card, session };
}

/** 带会话编号的操作必须属于本店、本账号。 */
function requireSession(db: DatabaseSync, scope: Scope): SessionRow {
  const row = db.prepare("SELECT * FROM c1_sessions WHERE id=? AND owner=? AND shop=?")
    .get(scope.session, scope.owner, scope.shop) as unknown as SessionRow | undefined;
  if (!row) throw new RequestError(404, "找不到本店的创作会话。");
  return row;
}

/** 只接受本店成功归档的原片和用户明确挑选的个人上传，其他店铺成片不能当作上传重新提交。 */
function selectMaterials(db: DatabaseSync, scope: Scope, action: CreateTurn, sources: StudioSource[]): void {
  const allowed = new Set<string>();
  for (const item of sources) allowed.add(item.asset.id);
  const lookup = db.prepare("SELECT 1 FROM assets WHERE id=? AND owner=?");
  const insert = db.prepare("INSERT OR IGNORE INTO c1_materials(session,asset) VALUES (?,?)");
  for (const id of action.assetIds) {
    if ((!id.startsWith("usr_") && !allowed.has(id)) || !lookup.get(id, scope.owner)) {
      throw new RequestError(404, "所选素材已移除或不属于当前门店。");
    }
    insert.run(scope.session, id);
  }
  const rows = db.prepare("SELECT asset FROM c1_materials WHERE session=?").all(scope.session);
  if (!rows.length) throw new RequestError(422, "请先选一条碰卡成片或上传素材。");
  if (rows.length > studioAssetLimit) throw new RequestError(422, `每个作品最多使用 ${studioAssetLimit} 份素材。`);
  for (const { asset } of rows) {
    const id = String(asset);
    if (!id.startsWith("usr_") && !allowed.has(id)) throw new RequestError(409, "原片已不可用，请另建作品。");
  }
}

/** 验证引用落在本会话实际可编辑的版本中。 */
function checkedVersion(db: DatabaseSync, session: string, version: number) {
  const row = db.prepare("SELECT * FROM c1_turns WHERE session=? AND version=?")
    .get(session, version) as unknown as TurnRow | undefined;
  const info = row && renderInfo(row);
  if (!info) throw new RequestError(404, "找不到这份成片。");
  return info;
}

/** 重发相同请求只返回原会话，不能串用其他门店或其他提示。 */
function priorRequest(db: DatabaseSync, scope: Scope, action: CreateTurn): string | null {
  const previous = db.prepare("SELECT session,input FROM c1_turns WHERE owner=? AND request=?")
    .get(scope.owner, action.requestId);
  if (!previous) return null;
  if (previous.input !== JSON.stringify(action) || (scope.session && scope.session !== previous.session))
    throw new RequestError(409, "本次请求已提交，请刷新作品。");
  return requireSession(db, { ...scope, session: String(previous.session) }).id;
}

/** 在短事务中提交任务或停止运行。长任务独立执行，断开浏览器不会丢失。 */
function update(db: DatabaseSync, scope: Scope, action: StudioAction, sources: StudioSource[]): string {
  const now = new Date().toISOString();
  if (action.action === "create") {
    const prior = priorRequest(db, scope, action);
    if (prior) return prior;
    if (!workerReady(db)) throw new RequestError(503, "创作助手暂时离线，已有作品仍可查看和下载。");
    if (!scope.session) {
      const id = randomUUID();
      db.prepare("INSERT INTO c1_sessions(id,owner,shop,title,updated) VALUES(?,?,?,?,?)")
        .run(id, scope.owner, scope.shop, Array.from(action.prompt).slice(0, 30).join(""), now);
      scope = { ...scope, session: id };
    }
  }
  const session = requireSession(db, scope);
  if (action.action === "stop") {
    const changed = db.prepare(`UPDATE c1_turns SET status='stopped',reply='已停止创作。'
      WHERE session=? AND request=? AND status IN ('queued','running')`).run(session.id, action.requestId);
    if (!changed.changes) throw new RequestError(409, "任务已经结束，请刷新查看。");
    return session.id;
  }
  if (db.prepare("SELECT 1 FROM c1_turns WHERE session=? AND status IN ('queued','running')").get(session.id))
    throw new RequestError(409, "上一轮仍在创作中，可以等待或停止它。");
  if (action.action === "adopt" || action.action === "branch") {
    const info = checkedVersion(db, session.id, action.version);
    if (action.action === "branch" && !info.editable) throw new RequestError(409, "这版仅可预览和导出。");
    db.prepare("UPDATE c1_sessions SET adopted=?,base=?,updated=? WHERE id=?")
      .run(action.action === "adopt" ? action.version : session.adopted,
        info.editable ? action.version : session.base, now, session.id);
    return session.id;
  }
  if (action.baseVersion !== session.base) throw new RequestError(409, "创作基础版已在其他页面更改，请刷新后再发。");
  if (action.reference) {
    const ref = action.reference;
    if (ref.version !== session.base) throw new RequestError(409, "请先选定要继续修改的版本。");
    const v = checkedVersion(db, session.id, ref.version);
    const parts = ref.kind === "subtitle" ? v.subtitles : v.clips;
    if (!parts.some(/** 确认当前版中存在所引用的片段。 */ part => part.id === ref.id))
      throw new RequestError(422, "找不到所选片段。");
  }
  const load = db.prepare(`SELECT count(*) AS total,coalesce(sum(owner=?),0) AS mine FROM c1_turns
    WHERE status IN ('queued','running')`).get(scope.owner)!;
  if (Number(load.total) >= 20 || Number(load.mine) >= 2) throw new RequestError(429, "创作任务较多，请稍后再试。");
  if (Number(db.prepare("SELECT count(*) AS n FROM c1_turns WHERE session=?").get(session.id)?.n) >= 200)
    throw new RequestError(409, "当前作品记录较多，请新建创作。");
  selectMaterials(db, scope, action, sources);
  db.prepare("INSERT INTO c1_turns(id,session,owner,request,input,created,status) VALUES(?,?,?,?,?,?,'queued')")
    .run(randomUUID(), session.id, scope.owner, action.requestId, JSON.stringify(action), now);
  db.prepare("UPDATE c1_sessions SET updated=? WHERE id=?").run(now, session.id);
  return session.id;
}

/** 只返回当前会话引用的素材和公开投影，不发送任务目录、工作快照或引擎参数。 */
function details(db: DatabaseSync, scope: Scope): StudioSession {
  const session = requireSession(db, scope);
  const assets = db.prepare(`SELECT a.* FROM c1_materials m JOIN assets a ON a.id=m.asset
    WHERE m.session=? AND a.owner=? ORDER BY m.rowid`).all(session.id, scope.owner) as unknown as AssetRow[];
  const turns: StudioTurn[] = [], versions: StudioVersion[] = [];
  for (const row of readTurns(db, session.id)) {
    const input = turnInput(row);
    turns.push({ requestId: row.request, prompt: input.prompt, reply: row.reply, createdAt: row.created,
      status: row.status, version: row.version, baseVersion: input.baseVersion,
      reference: input.reference, assetIds: input.assetIds });
    const result = renderInfo(row);
    if (!result || !row.version) continue;
    const params = new URLSearchParams({ cardId: scope.card, sessionId: session.id, version: String(row.version) });
    const url = "/api/c1/studio/media?" + params;
    versions.push({ ...result, version: row.version, parentVersion: input.baseVersion,
      createdAt: row.created, url, downloadUrl: url + "&download=1" });
  }
  return { id: session.id, title: session.title, updatedAt: session.updated, assets: assets.map(assetView),
    baseVersion: session.base, adoptedVersion: session.adopted, turns, versions };
}

/** 读写共享同一门店授权与事务快照。 */
export function studioState(request: Request, action?: StudioAction): StudioState {
  const scope = scopeOf(request);
  const sources = listStudioSources(scope.owner, scope.card);
  return withGenerationLibrary(/** 会话和 A2 原片使用相同的私有库。 */ db => {
    initializeStudio(db);
    return transaction(db, /** 在提交后读取本次操作的确定状态。 */ () => {
      const id = action ? update(db, scope, action, sources) : scope.session;
      const rows = db.prepare("SELECT id,title,updated FROM c1_sessions WHERE owner=? AND shop=? ORDER BY updated DESC,rowid DESC LIMIT 100")
        .all(scope.owner, scope.shop);
      const sessions = rows.map(/** 仅暴露选择会话需要的字段。 */ row => ({
        id: String(row.id), title: String(row.title), updatedAt: String(row.updated),
      }));
      return { sessions, sources, ready: workerReady(db), session: id ? details(db, { ...scope, session: id }) : null };
    });
  });
}

/** 按当前用户、门店、作品与版本查找成片，禁止客户端传入文件名或任务路径。 */
export function studioVideo(request: Request): { file: string; headers: Headers } {
  const scope = scopeOf(request);
  const params = new URL(request.url).searchParams, version = Number(params.get("version"));
  if (!Number.isSafeInteger(version) || version < 1 || params.getAll("version").length !== 1)
    throw new RequestError(400, "请选择一个成片版本。");
  return withGenerationLibrary(/** 数据库记录是可导出版本的唯一来源。 */ db => {
    initializeStudio(db);
    const session = requireSession(db, scope);
    const row = db.prepare("SELECT id FROM c1_turns WHERE session=? AND version=? AND status='completed'").get(session.id, version);
    if (!row) throw new RequestError(404, "找不到这个版本。");
    const headers = new Headers({ "Content-Type": "video/mp4" });
    if (params.get("download") === "1") headers.set("Content-Disposition", 'attachment; filename="studio-v' + version + '.mp4"');
    return { file: join(dataRoot(), "c1", String(row.id), "video.mp4"), headers };
  });
}
