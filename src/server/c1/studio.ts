/** 经营内容工作台。浏览器只能提交已获授权的素材和指令，路径、账号及版本号由服务端确定。 */
import { rm } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { mixIssue, studioAssetLimit, type StudioMusic, type StudioPublication, type StudioAction, type StudioSession, type StudioSource,
  type StudioState, type StudioTurn, type StudioVersion } from "@/domain/c1/studio";
import { currentA2Entry, requireContentCard } from "@/server/a2/entry-scope";
import { assetView, dataRoot, transaction, type AssetRow } from "@/server/a2/library";
import { generationGallery, withGenerationLibrary } from "@/server/a2/generation-store";
import { resolveMerchantContext } from "@/server/merchant-context";
import { RequestError } from "@/server/request";
import { timedLines } from "./jobs";
import { brands, extractBrand, manageBrand, selectedBrand } from "./brands";
import { enqueueVariant } from "./variants";
import { listStudioSources } from "./projects";
import { decideQuote, pendingQuote, releaseQuotes } from "./charges";
import { derivedAccess, independentPreview } from "./eligibility";
import { latestMix, generationReceipt, generationMessage, turnExtras, generatedMedia, originTask, initializeStudio, readTurns, renderInfo, turnInput, studioCapabilities, workerReady, type CreateTurn,
  type SessionRow, type TurnRow } from "./storage";

/** 每次请求重新核验门店身份。传入任何卡都不能改变账号。 */
interface Scope { photos: NonNullable<StudioState["shopPhotos"]>; owner: string; shop: string; card: string; session: string | null }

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
  const { merchantPhotos, logos } = generationGallery(card);
  const photos = [...merchantPhotos, ...logos].map(/** 相册仅列出经营者明确授权出片使用的原件。 */ p => ({
    id: p.id, name: p.name, logo: p.logo, url: p.url.split("?")[0], kind:"image" as const,
    durationFrames:null, width:0, height:0,
  }));
  return { owner: merchant.contentOwner, shop: currentA2Entry(card).shop.merchant.id, photos, card, session };
}

/** 带会话编号的操作必须属于本店、本账号。 */
function requireSession(db: DatabaseSync, scope: Scope): SessionRow {
  const row = db.prepare("SELECT * FROM c1_sessions WHERE id=? AND owner=? AND shop=?")
    .get(scope.session, scope.owner, scope.shop) as unknown as SessionRow | undefined;
  if (!row) throw new RequestError(404, "找不到本店的创作会话。");
  return row;
}

/** 只接受本店成功归档的原片和用户明确挑选的个人上传，其他店铺成片不能当作上传重新提交。 */
function selectMaterials(db: DatabaseSync, scope: Scope, action: Pick<CreateTurn,"onlySelected"|"assetIds"|"previewVersion"|"reference">, sources: StudioSource[]): void {
  const allowed = new Set<string>();
  for (const item of sources) allowed.add(item.asset.id);
  const photos = new Set(scope.photos.map(/** 只接受授权图库的标识。 */ photo => photo.id));
  if (action.onlySelected && (!action.assetIds.length || action.previewVersion || action.reference))
    throw new RequestError(422, "仅使用所选素材时请移除历史稿引用，并选择需要的素材。");
  const lookup = db.prepare("SELECT 1 FROM assets WHERE id=? AND owner=?");
  const insert = db.prepare("INSERT OR IGNORE INTO c1_materials(session,asset) VALUES (?,?)");
  for (const id of action.assetIds) {
    if (!photos.has(id) && ((!id.startsWith("usr_") && !allowed.has(id)) || !lookup.get(id, scope.owner))) {
      throw new RequestError(404, "所选素材已移除或不属于当前门店。");
    }
    insert.run(scope.session, id);
  }
  const rows = db.prepare("SELECT asset FROM c1_materials WHERE session=?").all(scope.session);
  if (rows.length > studioAssetLimit) throw new RequestError(422, `每个作品最多使用 ${studioAssetLimit} 份素材。`);
  for (const { asset } of rows) {
    const id = String(asset);
    if (!id.startsWith("usr_") && !allowed.has(id) && !photos.has(id))
      throw new RequestError(409, "原片或本店资料已撤回，请新建作品以免误用。");
  }
}

/** 每次请求只信任本作品已登记且当前账号仍有权读取的原片和店照。 */
function materialAccess(db:DatabaseSync, scope:Scope, session:string) {
  const photos = new Set(scope.photos.map(/** 已核验出片授权。 */ item => item.id));
  const valid = new Set<string>();
  const rows = db.prepare(`SELECT m.asset,a.id FROM c1_materials m LEFT JOIN assets a
    ON m.asset=a.id AND a.owner=? WHERE m.session=?`).all(scope.owner,session);
  for (const row of rows) {
    const id = String(row.asset);
    if (id.startsWith("photo_") ? photos.has(id) : row.id === id) valid.add(id);
  }
  return derivedAccess(db,session,valid);
}

/** 验证引用落在本会话实际可编辑的版本中。 */
function checkedVersion(db: DatabaseSync, session: string, version: number, access:ReturnType<typeof derivedAccess>) {
  const row = db.prepare("SELECT * FROM c1_turns WHERE session=? AND version=?")
    .get(session, version) as unknown as TurnRow | undefined;
  const info = row && renderInfo(row);
  if (!info || !access.version(info)) throw new RequestError(404, "找不到这份成片。");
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

/** 确认付费的任务也要遵守同一账号和服务总排队上限。 */
function requireCapacity(db: DatabaseSync, owner: string): void {
  const load = db.prepare(`SELECT count(*) AS total,coalesce(sum(owner=?),0) AS mine FROM c1_turns
    WHERE status IN ('queued','running')`).get(owner)!;
  if (Number(load.total) >= 20 || Number(load.mine) >= 2) throw new RequestError(429, "创作任务较多，请稍后再试。");
}

/** 在短事务中提交任务或停止运行。长任务独立执行，断开浏览器不会丢失。 */
function update(db: DatabaseSync, scope: Scope, action: Exclude<StudioAction,{action:"saveBrand"}>, sources: StudioSource[]): string {
  const now = new Date().toISOString();
  if (action.action === "variants") {
    const previous = db.prepare("SELECT session,input FROM c1_turns WHERE owner=? AND request=?")
      .get(scope.owner,action.requestId);
    if (previous) {
      const plan = turnInput(previous as unknown as TurnRow).batch?.plan;
      if (scope.session !== previous.session || JSON.stringify(plan) !== JSON.stringify(action))
        throw new RequestError(409,"本次请求已经提交，请刷新作品。");
      return requireSession(db,scope).id;
    }
  }
  if (action.action === "create") {
    const prior = priorRequest(db, scope, action);
    if (prior) return prior;
    if (!workerReady(db)) throw new RequestError(503, "创作助手暂时离线，已有作品仍可查看和下载。");
    const features = studioCapabilities(db);
    if (!action.sound && !action.speech && features?.assistant === false)
      throw new RequestError(503,"尚未配置云端助手，仍可本地编辑。");
    if (action.musicPreview && (!features?.generation?.includes("music") || !action.baseVersion ||
      action.speech || action.sound || action.resumeAssetId || action.onlySelected || action.readOnly ||
      action.publish || action.reference || action.candidateId || action.previewVersion !== action.baseVersion ||
      action.assetIds.length || action.prompt.length > 500))
      throw new RequestError(422,"当前无法生成原创音乐，请检查服务和配乐要求。");
    if (action.speech?.action === "transcribe" && action.speech.cloud && !features?.cloudSpeech)
      throw new RequestError(503,"云端识别暂不可用。");
    if (action.speech?.action === "transcribe" && !action.speech.cloud && features?.localSpeech === false)
      throw new RequestError(503,"本机未安装口播识别组件。");
    if (!scope.session) {
      const id = randomUUID();
      db.prepare("INSERT INTO c1_sessions(id,owner,shop,title,updated) VALUES(?,?,?,?,?)")
        .run(id, scope.owner, scope.shop, Array.from(action.prompt).slice(0, 30).join(""), now);
      scope = { ...scope, session: id };
    }
  }
  const session = requireSession(db, scope);
  if (action.action === "approve" || action.action === "decline") {
    if (action.action === "approve" && !workerReady(db)) throw new RequestError(503, "请待服务恢复后再确认。");
    if (action.action === "approve") {
      requireCapacity(db, scope.owner);
      // 询价和确认之间原片可能已删除，须按当前权限复核。
      const turn = db.prepare("SELECT input FROM c1_turns WHERE session=? AND request=?")
        .get(session.id, action.requestId) as unknown as TurnRow | undefined;
      if (turn) selectMaterials(db, scope, turnInput(turn), sources);
    }
    if (!decideQuote(db, session.id, action.requestId, action.quoteId, action.action === "approve"))
      throw new RequestError(409, "这份报价已经处理或不属于本轮，请刷新。");
    return session.id;
  }
  if (pendingQuote(db, session.id)) throw new RequestError(409, "请先确认或放弃待处理的生成请求。");
  if (action.action === "stop") {
    const changed = db.prepare(`UPDATE c1_turns SET status='stopped',reply=CASE WHEN EXISTS
      (SELECT 1 FROM c1_charges WHERE turn=c1_turns.id AND state='used')
      THEN '已停止创作。已发出的生成请求仍可能计费。' ELSE '已停止创作。' END
      WHERE session=? AND (request=? OR input->>'$.batch.plan.requestId'=?) AND status IN ('queued','running')`)
      .run(session.id, action.requestId, action.requestId);
    if (!changed.changes) throw new RequestError(409, "任务已经结束，请刷新查看。");
    db.prepare(`UPDATE c1_charges SET state='declined' WHERE state='approved' AND turn IN
      (SELECT id FROM c1_turns WHERE session=? AND request=?)`).run(session.id, action.requestId);
    return session.id;
  }
  if (db.prepare("SELECT 1 FROM c1_turns WHERE session=? AND status IN ('queued','running')").get(session.id))
    throw new RequestError(409, "上一轮仍在创作中，可以等待或停止它。");
  const access = materialAccess(db,scope,session.id);
  if (action.action === "adopt" || action.action === "branch") {
    const info = checkedVersion(db,session.id,action.version,access);
    if (action.action === "branch" && !info.editable) throw new RequestError(409, "这版仅可预览和导出。");
    db.prepare("UPDATE c1_sessions SET adopted=?,base=?,updated=? WHERE id=?")
      .run(action.action === "adopt" ? action.version : session.adopted,
        info.editable ? action.version : session.base, now, session.id);
    return session.id;
  }
  if (action.action === "renameBrand" || action.action === "deleteBrand") {
    manageBrand(db,scope,action);
    return session.id;
  }
  if (action.baseVersion !== session.base) throw new RequestError(409, "创作基础版已在其他页面更改，请刷新后再发。");
  if (action.action === "variants") {
    if (!workerReady(db)) throw new RequestError(503,"创作服务暂时离线。");
    if (studioCapabilities(db)?.assistant === false && action.items.some(item => item.direction))
      throw new RequestError(503,"助手离线，仍可换画幅和风格。");
    if (!checkedVersion(db,session.id,action.baseVersion,access).editable) throw new RequestError(409,"这版不可编辑。");
    requireCapacity(db,scope.owner);
    const count = Number(db.prepare("SELECT count(*) AS n FROM c1_turns WHERE session=?").get(session.id)?.n);
    if (count + action.items.length > 200) throw new RequestError(409,"当前作品记录较多，请减少候选或新建创作。");
    if (new Set(action.items.map(/** 相同要求不重复排队。 */ item => JSON.stringify(item))).size !== action.items.length ||
        action.items.some(/** 纯换风格的候选可不附创意和画幅。 */ item => !item.aspect && !item.direction && !action.brand))
      throw new RequestError(422,"请为每个方案选择不同的画幅或描述不同要求。");
    const brand = selectedBrand(db,scope,action.brand);
    if (action.logoId && (!brand?.logo || !scope.photos.some(/** 只接收本次授权的真实标志。 */
        item => item.logo && item.id === action.logoId))) throw new RequestError(422,"请重新选择本店标志。");
    selectMaterials(db,scope,{assetIds:action.logoId ? [action.logoId] : []},sources);
    enqueueVariant(db,session.id,scope.owner,{plan:action,index:0,brand});
    db.prepare("UPDATE c1_sessions SET updated=? WHERE id=?").run(now,session.id);
    return session.id;
  }
  const receipt = action.resumeAssetId && generationReceipt(db,session.id,action.resumeAssetId);
  const independent = !!receipt && independentPreview(receipt.proposal);
  if (action.resumeAssetId) {
    const entry = receipt;
    if (!access.allowed(action.resumeAssetId)) throw new RequestError(404,"本作品没有可恢复的素材。");
    if (entry && entry.failure) throw new RequestError(409, generationMessage(entry)!);
    if (!entry || !entry.resumable) throw new RequestError(404,"本作品没有可恢复的素材。");
    if (action.speech || action.sound || action.publish || action.readOnly ||
      !!action.onlySelected !== !!entry.original.onlySelected ||
      JSON.stringify(action.assetIds) !== JSON.stringify(entry.original.assetIds))
      throw new RequestError(422,"请使用生成时选定的素材继续剪辑。");
  }
  if (!action.onlySelected && !action.readOnly && !action.resumeAssetId && action.baseVersion !== null)
    checkedVersion(db,session.id,action.baseVersion,access);
  if (action.publish && (!action.previewVersion || !action.readOnly || action.assetIds.length || action.reference))
    throw new RequestError(422, "发布准备只使用指定版本的成片。");
  if (!independent && action.previewVersion !== undefined) checkedVersion(db,session.id,action.previewVersion,access);
  if (action.transcriptVersion !== undefined) {
    if (action.onlySelected || action.sound || action.speech || action.publish || action.resumeAssetId ||
      action.transcriptVersion !== action.previewVersion ||
      (!action.readOnly && action.previewVersion !== session.base) ||
      !timedLines(db,session.id,action.transcriptVersion).length)
      throw new RequestError(422, "请重新选择当前预览版的口播稿。");
  }
  if (action.soundPreview && !action.sound) throw new RequestError(422,"请指定要试听的声音设置。");
  if (action.sound) {
    if (action.speech || action.publish || !action.previewVersion || action.previewVersion !== session.base ||
      action.readOnly || action.assetIds.length || action.reference)
      throw new RequestError(422,"请从正在编辑的版本调整声音。");
    const track = action.sound.musicId ? db.prepare("SELECT durationMs FROM c1_music WHERE session=? AND id=?")
      .get(session.id,action.sound.musicId) : undefined;
    if (action.sound.musicId && !track) throw new RequestError(404,"找不到这份授权配乐。");
    const target = checkedVersion(db,session.id,action.previewVersion,access);
    const issue = mixIssue(action.sound,target.clips.at(-1)?.endMs ?? target.durationMs,Number(track?.durationMs));
    if (issue) throw new RequestError(422,issue);
  }
  if (action.speech) {
    const identify = action.speech.action === "transcribe";
    if (action.publish || !action.previewVersion || !!action.readOnly !== identify || action.assetIds.length
      || action.reference || (!identify && action.previewVersion !== session.base))
      throw new RequestError(422,"请选择要校对或剪辑的版本。");
    if (action.speech.action === "transcribe" && action.speech.cloud && checkedVersion(db,session.id,action.previewVersion,access).durationMs>300000)
      throw new RequestError(422,"云端识别仅支持五分钟以内的音频。");
    const lines = timedLines(db,session.id,action.previewVersion);
    if (identify && lines.length) throw new RequestError(409,"已存在可编辑字幕，请重新打开。");
    if (action.speech.action === "edit") {
      const entries = action.speech.lines;
      if (entries.length !== lines.length || entries.every(/** 不允许删除整部作品。 */ item => item.deleted)
        || entries.some(/** 不能替换时间位置或打乱顺序。 */ (item,index) => item.id !== lines[index].id))
        throw new RequestError(422,"字幕顺序已变更或全部删除，请重新核对。");
    }
  }
  if (action.candidateId) {
    if (action.onlySelected || action.readOnly || action.reference || action.speech || action.sound || action.resumeAssetId)
      throw new RequestError(422, "请在创作模式中单独引用候选。");
    const cloud = generationReceipt(db,session.id,action.candidateId);
    if (!access.allowed(action.candidateId) || (action.candidateId.startsWith("g-") &&
      !(cloud?.asset && (cloud.status === "completed" || cloud.recovered))))
      throw new RequestError(404, "这份候选素材已不可用。");
  }
  if (action.reference) {
    const ref = action.reference;
    const target = action.readOnly ? action.previewVersion ?? session.base : session.base;
    if (ref.version !== target) throw new RequestError(409, "请先选定要继续修改的版本。");
    const v = checkedVersion(db,session.id,ref.version,access);
    const parts = ref.kind === "generated" ? v.generated ?? [] : ref.kind === "subtitle" ? v.subtitles : v.clips;
    if (!parts.some(/** 确认当前版中存在所引用的片段。 */ part => part.id === ref.id))
      throw new RequestError(422, "找不到所选片段。");
  }
  requireCapacity(db, scope.owner);
  if (Number(db.prepare("SELECT count(*) AS n FROM c1_turns WHERE session=?").get(session.id)?.n) >= 200) {
    // 达到普通创作上限后也能取回未交付的原任务。只允许原要求，成功后不能借同一回执继续新创作。
    if (!receipt || (receipt.status !== "failed" && receipt.status !== "stopped") || receipt.original.prompt !== action.prompt ||
      db.prepare("SELECT 1 FROM c1_turns WHERE session=? AND input->>'$.resumeAssetId'=? AND status='completed'")
        .get(session.id,action.resumeAssetId!))
      throw new RequestError(409, "当前作品记录较多，请新建创作。");
  }
  // 纯文字生成的独立预览不会读取作品其他原片，撤权后仍允许按原任务号取回。
  if (!independent) selectMaterials(db, scope, action, sources);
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
  let mix: StudioSession["mix"];
  const access = materialAccess(db,scope,session.id);
  const hidden = new Set<number>();
  const pending = pendingQuote(db, session.id);
  const receipts = new Map(db.prepare(`SELECT q.turn,q.id FROM c1_charges q JOIN c1_turns t ON t.id=q.turn
    JOIN c1_generations r ON r.charge=q.id WHERE t.session=? AND q.state='used'`).all(session.id)
    .map(/** 首次生成与后续续作共享同一份回执。 */ item => [String(item.turn),"g-"+item.id]));
  for (const row of readTurns(db, session.id)) {
    const input = turnInput(row);
    const quote = pending?.request === row.request ? pending.quote : undefined;
    const extras = turnExtras(row);
    const result = renderInfo(row);
    if (result && row.version && !access.version(result)) hidden.add(row.version);
    const blocked = !!row.version && hidden.has(row.version);
    const hiddenPreview = !!input.previewVersion && hidden.has(input.previewVersion);
    if (extras.mix && input.soundPreview && input.sound && input.previewVersion) {
      const url = "/api/c1/studio/media?" + new URLSearchParams({cardId:scope.card,sessionId:session.id,mix:row.request});
      mix = hiddenPreview ? undefined : {url,version:input.previewVersion,sound:input.sound};
      continue;
    }
    if (extras.transcript?.length) {
      const target = versions.find(/** 识别回执只属于被识别的成片。 */ v => v.version === input.previewVersion);
      if (target) target.transcript = extras.transcript;
    }
    let recovery: StudioTurn["recovery"], reply = row.reply;
    const id = input.resumeAssetId ?? receipts.get(row.id);
    if (id && access.allowed(id) && (row.status === "failed" || row.status === "stopped")) {
      const entry = generationReceipt(db,session.id,id);
      const saved = generationMessage(entry);
      reply = extras.failure && saved ? row.reply + saved : saved ?? row.reply;
      if (entry?.resumable && !entry.recovered) {
        const url = "/api/c1/studio/media?"+new URLSearchParams({cardId:scope.card,sessionId:session.id,receipt:id});
        recovery = {id, asset: entry.asset && {...entry.asset,url}};
      }
    }
    const candidates = access.computed.flatMap(/** 同一轮次既可能保存新候选，也可能直接出片。 */ item =>
      item.turn !== row.id ? [] : [{...item.asset, url:"/api/c1/studio/media?" +
        new URLSearchParams({cardId:scope.card,sessionId:session.id,candidate:item.asset.id})}]);
    if (row.status === "completed" && !row.version && id && access.allowed(id)) {
      const item = generationReceipt(db,session.id,id)?.asset;
      if (item) candidates.push({...item,url:"/api/c1/studio/media?"+
        new URLSearchParams({cardId:scope.card,sessionId:session.id,receipt:id})});
    }
    const hiddenCandidate = !!input.candidateId && !access.allowed(input.candidateId);
    if (blocked || hiddenCandidate || (id && !access.allowed(id)) || (hiddenPreview && !id && row.status === "completed")) {
      reply = "相关素材授权已撤回。";
    }
    turns.push({ batch:input.batch && {requestId:input.batch.plan.requestId,ordinal:input.batch.index+1,count:input.batch.plan.items.length},
      soundPreview:input.soundPreview, candidates:candidates.length ? candidates : undefined, candidateId:hiddenCandidate ? undefined : input.candidateId, recovery,
      publication:hiddenPreview ? undefined : extras.publication, speech:input.speech?.action, publish:input.publish, requestId: row.request, prompt: input.prompt, reply, createdAt: row.created,
      status: quote ? "confirming" : row.status, quote, version: blocked ? null : row.version, baseVersion: input.baseVersion,
      onlySelected: input.onlySelected, transcriptVersion:input.transcriptVersion, reference: input.reference, assetIds: input.assetIds, previewVersion: input.previewVersion, readOnly: input.readOnly });
    if (!result || !row.version || blocked) continue;
    const params = new URLSearchParams({ cardId: scope.card, sessionId: session.id, version: String(row.version) });
    const url = "/api/c1/studio/media?" + params;
    const generated = result.generated?.map(/** 只能通过当前门店和可见版本播放生成素材。 */ item => ({
      ...item, url: url + "&asset=" + encodeURIComponent(item.id),
    }));
    versions.push({ ...result, generated, version: row.version, parentVersion: input.onlySelected ? null : input.baseVersion,
      createdAt: row.created, url, downloadUrl: url + "&download=1" });
  }
  const ids = new Set(db.prepare("SELECT asset FROM c1_materials WHERE session=?").all(session.id)
    .map(/** 已加入当前作品的素材。 */ row => String(row.asset)));
  const photos = scope.photos.filter(/** 撤销授权后不再返回图像引用。 */ item => ids.has(item.id));
  const music = db.prepare("SELECT id,name,durationMs FROM c1_music WHERE session=? ORDER BY rowid DESC").all(session.id)
    .map(/** 可试听地址与当前门店和会话绑定。 */ item => musicView(scope.card,session.id,item));
  return { mix, music, id: session.id, title: session.title, updatedAt: session.updated, assets: [...assets.map(assetView), ...photos],
    baseVersion: session.base, adoptedVersion: session.adopted && hidden.has(session.adopted) ? null : session.adopted, turns, versions };
}

/** 读写共享同一门店授权与事务快照。 */
export function studioState(request: Request, action?: Exclude<StudioAction,{action:"saveBrand"}>): StudioState {
  const scope = scopeOf(request);
  const sources = listStudioSources(scope.owner, scope.card);
  return withGenerationLibrary(/** 会话和 A2 原片使用相同的私有库。 */ db => {
    initializeStudio(db);
    return transaction(db, /** 在提交后读取本次操作的确定状态。 */ () => {
      const id = action ? update(db, scope, action, sources) : scope.session;
      const rows = db.prepare("SELECT id,title,updated FROM c1_sessions WHERE owner=? AND shop=? ORDER BY updated DESC,rowid DESC")
        .all(scope.owner, scope.shop);
      const sessions = rows.map(/** 仅暴露选择会话需要的字段。 */ row => ({
        id: String(row.id), title: String(row.title), updatedAt: String(row.updated),
      }));
      return { sessions, sources, brands:brands(db,scope), shopPhotos: scope.photos, ready: workerReady(db), capabilities:studioCapabilities(db), session: id ? details(db, { ...scope, session: id }) : null };
    });
  });
}

/** 提取已选版本的风格。文件读取期间不占数据库锁，写入时重新校验会话和版本归属。 */
export async function saveStudioBrand(request:Request,action:Extract<StudioAction,{action:"saveBrand"}>):Promise<void> {
  /** 同一作品的已交付版本不可覆盖，只能被删除后重新创建作品。 */
  function source(db:DatabaseSync,scope:Scope) {
    const session = requireSession(db,scope);
    const row = db.prepare("SELECT * FROM c1_turns WHERE session=? AND status='completed' AND version=?")
      .get(session.id,action.version) as unknown as TurnRow | undefined;
    const info = row && renderInfo(row);
    if (!row || !info?.editable || !materialAccess(db,scope,session.id).version(info) || !/^[a-f0-9-]{36}$/.test(row.id)) throw new RequestError(404,"找不到这份可编辑成片。");
    return {id:row.id,logoId:info.logoId};
  }
  const version = withGenerationLibrary(/** 首次验证读取权限。 */ db => {
    initializeStudio(db);
    return source(db,scopeOf(request));
  });
  const settings = await extractBrand(join(dataRoot(),"c1",version.id,"snapshot.json"),version.logoId);
  const scope = scopeOf(request);
  withGenerationLibrary(/** 再次验证授权并原子保存样式。 */ db => transaction(db,/** 同步事务内没有媒体读写。 */ () => {
    if (source(db,scope).id !== version.id) throw new RequestError(409,"版本已变化，请重新选择。");
    manageBrand(db,scope,action,settings);
  }));
}

/** 每次使用指定预览版时重查门店、会话和完成状态。数据库事务中只处理记录，不读写媒体文件。 */
function withPreview<T>(request: Request, run: (db: DatabaseSync, row: TurnRow, version: number, params: URLSearchParams) => T): T {
  const scope = scopeOf(request);
  const params = new URL(request.url).searchParams, version = Number(params.get("version"));
  if (!Number.isSafeInteger(version) || version < 1 || params.getAll("version").length !== 1)
    throw new RequestError(400, "请选择一个成片版本。");
  return withGenerationLibrary(/** 数据库记录是可导出版本的唯一来源。 */ db => {
    initializeStudio(db);
    return transaction(db, /** 保存草稿和核验版本不可被并发删除打断。 */ () => {
      const session = requireSession(db, scope);
      const row = db.prepare("SELECT * FROM c1_turns WHERE session=? AND version=? AND status='completed'")
        .get(session.id, version) as unknown as TurnRow | undefined;
      if (!row?.result) throw new RequestError(404, "找不到这个版本。");
      const info = renderInfo(row);
    if (!info || !materialAccess(db,scope,session.id).version(info))
      throw new RequestError(404,"当前版本引用的素材已不可用。");
    return run(db,row,version,params);
    });
  });
}

/** 保留每版独立的手工编辑，比较浏览器打开时读取的修订号防止过期写入。 */
export function studioPublication(request: Request, change?: {revision:number; draft:StudioPublication}) {
  return withPreview(request, /** 只有已存在的成片才能拥有发布草稿。 */ (db,row,version) => {
    const saved = db.prepare("SELECT revision,draft FROM c1_publications WHERE session=? AND version=?").get(row.session,version);
    const revision = Number(saved?.revision ?? 0);
    if (!change) return {revision, draft:saved ? JSON.parse(String(saved.draft)) as StudioPublication : null};
    if (change.revision !== revision) throw new RequestError(409,"草稿已被修改，请重新打开后再保存。");
    const draft = change.draft, duration = renderInfo(row)!.durationMs;
    if ([draft.coverMs,...draft.candidates].some(/** 画面时间不能超出这一版。 */ ms => ms >= duration))
      throw new RequestError(422,"封面时间超出了这一版的时长。");
    db.prepare(`INSERT INTO c1_publications(session,version,revision,draft) VALUES(?,?,?,?)
      ON CONFLICT(session,version) DO UPDATE SET revision=excluded.revision,draft=excluded.draft`)
      .run(row.session,version,revision+1,JSON.stringify(draft));
    return {revision:revision+1,draft};
  });
}

/** 直接序列化已交付的独立字幕轨，时间与原版相同，不再调用模型。 */
export function studioCaptions(request: Request): Response {
  return withPreview(request, /** 只导出当前成片中确实存在的字幕。 */ (db,row,version) => {
    const lines = timedLines(db,row.session,version);
    if (!lines.length) throw new RequestError(404,"这一版没有独立字幕。");
    /** 作品最长十分钟，使用 UTC 格式化毫秒，避免本地时区偏移。 */
    const time = (ms:number): string => new Date(ms).toISOString().slice(11,23).replace(".",",");
    const data = lines.sort(/** 先出现的字幕先导出。 */ (a,b) => a.startMs-b.startMs)
      .map(/** 保留中文与单行换行，空行仅用于字幕分隔。 */ (line,i) =>
        [i+1, time(line.startMs)+" --> "+time(line.endMs), line.text.trim().replace(/\r?\n\s*\n/g,"\n")].join("\r\n")).join("\r\n\r\n");
    return new Response(data+"\r\n",{headers:{"Content-Type":"application/x-subrip; charset=utf-8",
      "Content-Disposition":'attachment; filename="studio-v'+version+'.srt"'}});
  });
}

/** 禁止客户端传入文件名或任务路径，所有读取以已交付任务为准。 */
export function studioVideo(request: Request): {file:string; headers:Headers} {
  const params = new URL(request.url).searchParams;
  if (params.has("mix")) {
    const scope = scopeOf(request);
    if (params.getAll("mix").length !== 1 || ["version","asset","candidate","receipt","download"].some(
      /** 试听不能作为成片或其他素材导出。 */ key => params.has(key))) throw new RequestError(400,"请指定一份混音试听。");
    return withGenerationLibrary(/** 文件名只从本店、本作品最近的成功试听记录取得。 */ db => {
      initializeStudio(db);
      const row = latestMix(db, requireSession(db,scope).id);
      if (!row || row.request !== params.get("mix")) throw new RequestError(404,"这份混音试听已失效。");
      const version = turnInput(row).previewVersion;
      if (!version) throw new RequestError(404,"这份混音试听已失效。");
      checkedVersion(db,row.session,version,materialAccess(db,scope,row.session));
      return {file:join(dataRoot(),"c1",row.id,"video.mp4"),headers:new Headers({"Content-Type":"video/mp4"})};
    });
  }
  if (params.has("candidate")) {
    const scope = scopeOf(request);
    const id = params.get("candidate");
    if (params.getAll("candidate").length !== 1 || params.has("asset") || params.has("version") || params.has("receipt"))
      throw new RequestError(400,"请指定一份候选素材。");
    return withGenerationLibrary(/** 仅候选交付时没有成片，沿用原轮次的存储目录。 */ db => {
      initializeStudio(db);
      const session = requireSession(db,scope);
      const item = materialAccess(db,scope,session.id).computed.find(/** 权限和编号必须同时匹配。 */ row => row.asset.id === id);
      if (!item) throw new RequestError(404,"找不到这份候选。");
      const {suffix,type} = generatedMedia(item.asset.kind);
      return {file:join(dataRoot(),"c1",item.turn,"generated",item.asset.id+suffix),
        headers:new Headers({"Content-Type":type})};
    });
  }
  if (params.has("receipt")) {
    const scope = scopeOf(request);
    const id = params.get("receipt") ?? "";
    if (params.getAll("receipt").length !== 1 || params.has("asset") || params.has("version"))
      throw new RequestError(400,"请指定一份生成素材。");
    return withGenerationLibrary(/** 失败轮次没有成片版本，独立验证作品和授权。 */ db => {
      initializeStudio(db);
      const session = requireSession(db,scope);
      const item = generationReceipt(db,session.id,id)?.asset;
      if (!item || !materialAccess(db,scope,session.id).allowed(id)) throw new RequestError(404,"找不到已保存素材。");
      const {suffix,type} = generatedMedia(item.kind);
      return { file:join(dataRoot(),"c1","receipts",session.id,id.slice(2),"generated",id+suffix),
        headers:new Headers({"Content-Type":type}) };
    });
  }
  return withPreview(request, /** 按受控任务编号定位对应版本文件。 */ (db,row,version,params) => {
    const asset = params.get("asset");
    if (asset !== null) {
      const item = renderInfo(row)!.generated?.find(
        /** 历史文件不能借其他版本的地址越权打开。 */ media => media.id === asset);
      const task = item && originTask(db, row.session, item.id);
      if (!item || !task || !/^[cg]-[0-9a-f-]{36}$/.test(asset)) throw new RequestError(404, "本版没有这份素材。");
      const {suffix,type} = generatedMedia(item.kind);
      return { file: join(dataRoot(), "c1", task, "generated", item.id + suffix),
        headers: new Headers({ "Content-Type": type }) };
    }
    const headers = new Headers({ "Content-Type": "video/mp4" });
    if (params.get("download") === "1") headers.set("Content-Disposition", 'attachment; filename="studio-v' + version + '.mp4"');
    return { file: join(dataRoot(), "c1", String(row.id), "video.mp4"), headers };
  });
}

/** 删除用户明确选定的本店作品。只回收该作品的渲染目录，公共素材和其他会话保持不变。 */
export async function deleteStudioSession(request: Request): Promise<void> {
  const scope = scopeOf(request);
  const jobs = withGenerationLibrary(/** 回收引用与任务记录在同一事务中，避免并发接单。 */ db => {
    initializeStudio(db);
    return transaction(db, /** 先核验当前门店、任务状态，再取出仅由服务端签发的目录编号。 */ () => {
      const session = requireSession(db, scope);
      const turns = readTurns(db, session.id);
      if (pendingQuote(db, session.id) || turns.some(/** 未结束的任务仍占用原片。 */ row =>
        row.status === "running" || row.status === "queued"))
        throw new RequestError(409, "请先停止创作或处理待确认的报价，再删除作品。");
      releaseQuotes(db, session.id);
      db.prepare("DELETE FROM c1_materials WHERE session=?").run(session.id);
      db.prepare("DELETE FROM c1_computed WHERE turn IN (SELECT id FROM c1_turns WHERE session=?)").run(session.id);
      db.prepare("DELETE FROM c1_turns WHERE session=?").run(session.id);
      db.prepare("DELETE FROM c1_sessions WHERE id=?").run(session.id);
      return turns.map(/** 只清理服务端的本轮输出。 */ row => row.id);
    });
  });
  if (scope.session) await rm(join(dataRoot(),"c1","receipts",scope.session),{recursive:true,force:true})
    .catch(/** 已解除作品和素材的引用。 */ () => console.error("[C1] 生成目录待清理",scope.session));
  if (scope.session) await rm(join(dataRoot(),"c1","music",scope.session),{recursive:true,force:true})
    .catch(/** 业务记录已删除，不再允许通过路由读取。 */ () => console.error("[C1] 配乐目录待清理",scope.session));
  for (const id of jobs) {
    if (/^[a-f0-9-]{36}$/.test(id)) {
      await rm(join(dataRoot(), "c1", id), { recursive:true, force:true, maxRetries:2 })
        .catch(/** 引用已解除，记录孤立文件供运维回收。 */ () => console.error("[C1] 作品目录待清理", id));
    }
  }
}

/** 将本作品的授权配乐编号转换成需再次鉴权的流式地址。 */
function musicView(card:string, session:string, item:Record<string,unknown>): StudioMusic {
  const params = new URLSearchParams({cardId:card, sessionId:session, id:String(item.id)});
  return {id:String(item.id),name:String(item.name),durationMs:Number(item.durationMs),url:"/api/c1/studio/music?"+params};
}

/** 上传前及落库前分别验证作品归属，读取时只接受本作品已登记的文件编号。 */
export function studioMusic(request:Request, operation:"prepare"|"listen"|{id:string; name:string; durationMs:number; bytes:number}) {
  const scope = scopeOf(request);
  return withGenerationLibrary(/** 转码期间不持有数据库事务。 */ db => {
    initializeStudio(db);
    return transaction(db, /** 最终提交时再次核验配额和会话。 */ () => {
      const session = requireSession(db,scope);
      const root = join(dataRoot(),"c1","music",session.id);
      if (operation === "listen") {
        const id = new URL(request.url).searchParams.get("id");
        if (!id || !/^music_[a-f0-9-]{36}$/.test(id) ||
            !db.prepare("SELECT 1 FROM c1_music WHERE session=? AND id=?").get(session.id,id))
          throw new RequestError(404,"此作品没有这份配乐。");
        return {root,file:join(root,id+".m4a")};
      }
      const total = db.prepare(`SELECT (SELECT count(*) FROM c1_music WHERE session=?) +
        (SELECT count(*) FROM c1_charges q JOIN c1_turns t ON t.id=q.turn
         LEFT JOIN c1_generations g ON g.charge=q.id
         WHERE t.session=? AND q.proposal->>'$.kind'='music' AND g.asset IS NULL AND g.providerFailure IS NULL
           AND (q.state IN ('waiting','approved') OR (q.state='used' AND (g.providerTask IS NOT NULL OR t.status='running')))) AS n`)
        .get(session.id,session.id);
      if (Number(total?.n) >= studioAssetLimit) throw new RequestError(413,"本作品的配乐数量已达到上限。");
      if (operation === "prepare") return {root};
      db.prepare("INSERT INTO c1_music(id,session,name,durationMs,bytes) VALUES(?,?,?,?,?)")
        .run(operation.id,session.id,operation.name,operation.durationMs,operation.bytes);
      return {root, music:musicView(scope.card,session.id,operation)};
    });
  });
}
