/** C1 任务队列仓储。除了抢占、停止、交付等短事务，渲染期间不持有数据库锁。 */
import { generationReceipt } from "./storage.ts";
import type { DatabaseSync } from "node:sqlite";
import { advanceVariant } from "./variants.ts";
import { computedItems, computationLimit, turnExtras, readTurns, renderInfo, turnInput, type GeneratedItem, type TurnExtras, type RenderInfo, type TurnRow } from "./storage.ts";

/** 工作进程获得的最小授权上下文。 */
export interface Job extends TurnRow { shop: string }
/** 独立程序可以访问的媒体，文件路径仅由可信的工作进程生成。 */
export interface Material { id: string; name: string; kind: string; bytes: number; logo?: boolean }

/** 进程排他锁由服务入口持有，异常退出留下的运行任务不自动重复调用付费模型。 */
export function recoverInterrupted(db: DatabaseSync): void {
  db.exec("BEGIN IMMEDIATE");
  try {
    // 接单与首次排队之间也可能中断。只恢复同作品已消费的原单，已有轮询保留原截止时间。
    // 素材到手后不重放创作模型，纯预览可由本地回执直接完成。
    const now = Date.now();
    db.exec("DELETE FROM c1_polls WHERE turn IN (SELECT id FROM c1_turns WHERE status NOT IN ('queued','running'))");
    const running = db.prepare(`SELECT t.id,t.session,q.id AS charge,q.proposal FROM c1_turns t
      JOIN c1_charges q ON q.owner=t.owner AND q.state='used'
      JOIN c1_turns original ON original.id=q.turn AND original.session=t.session AND original.owner=t.owner
      WHERE t.status='running' AND (q.turn=t.id OR t.input->>'$.resumeAssetId'='g-'||q.id)`).all();
    for (const row of running) {
      const entry = generationReceipt(db,String(row.session),"g-"+row.charge);
      if (!entry?.resumable) continue;
      if (entry.asset ? JSON.parse(String(row.proposal)).spec.previewOnly !== true :
        !/^[a-zA-Z0-9_-]{1,128}$/.test(entry.providerTask ?? "")) continue;
      db.prepare(`INSERT INTO c1_polls(turn,charge,due,deadline) VALUES(?,?,?,?)
        ON CONFLICT(turn) DO NOTHING`).run(row.id,row.charge,now,now+1800000);
      db.prepare(`UPDATE c1_turns SET status='queued',reply='已恢复原生成任务，等待查询…'
        WHERE id=? AND EXISTS(SELECT 1 FROM c1_polls WHERE turn=? AND charge=?)`).run(row.id,row.id,row.charge);
    }
    db.exec("DELETE FROM c1_polls WHERE turn IN (SELECT id FROM c1_turns WHERE status='running')");
    const rows = db.prepare(`UPDATE c1_turns SET status='failed',reply=CASE WHEN EXISTS
    (SELECT 1 FROM c1_charges WHERE turn=c1_turns.id AND state='used')
    THEN '创作服务已重启。已发出的生成请求仍可能计费，请核对后再试。' ELSE '创作服务已重启，请重新发送要求。' END
    WHERE status='running' RETURNING *`).all() as unknown as TurnRow[];
    for (const row of rows) advanceVariant(db,row,turnInput(row).batch);
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

/** 保持在线状态，使页面可区分排队、离线和等待模型响应。 */
export function heartbeat(db: DatabaseSync): void {
  db.prepare(`INSERT INTO c1_worker(singleton,heartbeat) VALUES(1,?)
    ON CONFLICT(singleton) DO UPDATE SET heartbeat=excluded.heartbeat`).run(Date.now());
}

/** 以单次条件更新领取一条待处理任务。 */
export function claimJob(db: DatabaseSync): Job | null {
  const row = db.prepare(`UPDATE c1_turns SET status='running'
    WHERE id=(SELECT id FROM c1_turns WHERE status='queued'
      AND NOT EXISTS(SELECT 1 FROM c1_polls p WHERE p.turn=c1_turns.id AND p.due>?)
      ORDER BY created,rowid LIMIT 1) AND status='queued'
    RETURNING *, (SELECT shop FROM c1_sessions s WHERE s.id=c1_turns.session) AS shop`).get(Date.now());
  return row ? row as unknown as Job : null;
}

/** 取消与结束存在竞争时，只有仍在运行的任务可以提交产物。 */
export function activeJob(db: DatabaseSync, id: string): boolean {
  return !!db.prepare("SELECT 1 FROM c1_turns WHERE id=? AND status='running'").get(id);
}

/** 只考虑同一人同一作品紧邻本轮的任务，不跨越停止、另开话题或已经成功的版本。 */
export function previousTurn(db:DatabaseSync, job:Job):TurnRow | undefined {
  return db.prepare(`SELECT * FROM c1_turns WHERE session=? AND owner=? AND rowid <
    (SELECT rowid FROM c1_turns WHERE id=?) ORDER BY rowid DESC LIMIT 1`)
    .get(job.session,job.owner,job.id) as unknown as TurnRow | undefined;
}

/** 在排队结束后与交付前分别复查当前经营者和门店的实际开放状态。 */
export function authorizedShop(shops: DatabaseSync, job: Job): boolean {
  return !!shops.prepare(`SELECT 1 FROM shops s JOIN users u ON u.owner_key=s.owner
    WHERE s.id=? AND u.content_owner=? AND json_extract(s.config,'$.status')='active'
    AND EXISTS(SELECT 1 FROM json_each(s.config,'$.enabledApps') WHERE value='a2')`).get(job.shop, job.owner);
}

/** 所有输入都必须仍存在于本人的内容库。素材删除时停止本轮，不能偷偷换片。 */
export function jobMaterials(db: DatabaseSync, job: Job, shops?: DatabaseSync): Material[] {
  const rows = db.prepare(`SELECT m.asset AS id,a.name,a.kind,a.bytes FROM c1_materials m
    LEFT JOIN assets a ON a.id=m.asset AND a.owner=? WHERE m.session=? ORDER BY m.rowid`).all(job.owner, job.session);
  const inputs: Material[] = [];
  const action = turnInput(job);
  for (const row of rows) {
    const id = String(row.id);
    if (action.onlySelected && !action.assetIds.includes(id)) continue;
    if (/^photo_[a-f0-9-]{36}$/.test(id)) {
      const photo = shops && authorizedPhoto(shops,job,id);
      if (!photo) throw new Error("门店照片已撤回");
      inputs.push({ id, name: String(photo.name || (photo.logo ? "门店标识" : "本店照片")),
        kind:"image", bytes:0, logo:!!photo.logo });
      continue;
    }
    if (!row.name || !["image","video"].includes(String(row.kind)) || !/^[a-zA-Z0-9_-]+$/.test(String(row.id)))
      throw new Error("原始素材不可用");
    inputs.push({ id: String(row.id), name: String(row.name), kind: String(row.kind), bytes: Number(row.bytes) });
  }
  if (action.assetIds.some(/** 任何已指定文件丢失都不能静默替换。 */ id => !inputs.some(
    /** 匹配当前素材。 */ material => material.id === id))) throw new Error("所选资料缺失");
  return inputs;
}

/** 真正生成且仍未被停止的成片才能更新续改基础，已采用版由用户单独决定。 */
export function finishJob(db: DatabaseSync, job: Job, reply: string, result?: RenderInfo, extras?: TurnExtras): boolean {
  const {candidates = [], ...other} = extras ?? {};
  const input = turnInput(job);
  if ((result || candidates.length) && input.readOnly) throw new Error("只读请求不能新建版本或保存候选");
  // 试听和正式改稿共用验片流程。只给正式改稿分配版号，试听文件不进入可恢复的历史。
  if (other.failure && result) throw new Error("失败任务不能提交成片");
  if (input.soundPreview && !other.failure) {
    if (!input.sound || !result?.sound || candidates.length) throw new Error("未生成混音试听");
    result = undefined;
    other.mix = true;
  }
  const content = result ?? (Object.keys(other).length ? other : undefined);
  const batch = input.batch;
  db.exec("BEGIN IMMEDIATE");
  try {
    const number = result ? Number(db.prepare("SELECT max(version) AS n FROM c1_turns WHERE session=?")
      .get(job.session)?.n ?? 0) + 1 : null;
    const changed = db.prepare(`UPDATE c1_turns SET reply=?,status=?,version=?,result=?
      WHERE id=? AND status='running'`).run(reply, other.failure ? "failed" : "completed", number, content ? JSON.stringify(content) : null, job.id);
    if (changed.changes) {
      if (candidates.length) {
        if (candidates.length + computedItems(db,job.session).length > computationLimit)
          throw new Error("本作品计算素材已达上限");
        // 模型可在沙箱中读取所有挂载的源文件，按整组可见输入保守绑定依赖。
        const ids = input.onlySelected ? input.assetIds : db.prepare("SELECT asset FROM c1_materials WHERE session=?")
          .all(job.session).map(/** 取本次可见的原始素材。 */ row => String(row.asset));
        const insert = db.prepare("INSERT INTO c1_computed(id,turn,asset,inputs) VALUES(?,?,?,?)");
        for (const item of candidates) {
          if (!/^c-[a-f0-9-]{36}$/.test(item.id)) throw new Error("计算素材编号不合法");
          insert.run(item.id,job.id,JSON.stringify(item),JSON.stringify(ids));
        }
      }
      db.prepare("UPDATE c1_sessions SET updated=?,base=coalesce(?,base) WHERE id=?")
        .run(new Date().toISOString(), result?.editable && !batch ? number : null, job.session);
      advanceVariant(db,job,batch);
    }
    db.exec("COMMIT");
    return !!changed.changes;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

/** 只更新仍在运行的任务，不能覆盖取消与失败文案。 */
export function reportJob(db: DatabaseSync, job: Job, message: string): void {
  db.prepare("UPDATE c1_turns SET reply=? WHERE id=? AND status='running'").run(message, job.id);
}

/** 仅在尚未停止或完成时记录对外错误，日志和用户消息分开。 */
export function failJob(db: DatabaseSync, job: Job, message: string): void {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = db.prepare("UPDATE c1_turns SET status='failed',reply=? WHERE id=? AND status='running'").run(message,job.id);
    if (result.changes) advanceVariant(db,job,turnInput(job).batch);
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

/** 从对应版本的已交付记录还原选区，当前要求和历史点评使用相同的时间坐标。 */
function resolvedPart(info: RenderInfo | null | undefined, ref: ReturnType<typeof turnInput>["reference"]) {
  if (!ref || !info) return;
  const items = ref.kind === "generated" ? info.generated ?? [] : ref.kind === "clip" ? info.clips : info.subtitles;
  const part = items.find(/** 稳定编号来自服务端记录。 */ item => item.id === ref.id);
  if (part) return { ...part, kind:ref.kind, version:ref.version };
}

/** 按提交顺序保留未完成的诉求。旧授权、停止决定和失败任务都不能变成已交付的版本。 */
export function jobHistory(db: DatabaseSync, job: Job) {
  if (turnInput(job).onlySelected) return [];
  const batch = turnInput(job).batch;
  const turns = readTurns(db,job.session).filter(/** 当前报价获批后仍为同一任务。 */ row =>
    row.id !== job.id && (!batch || turnInput(row).batch?.plan.requestId !== batch.plan.requestId) && !turnInput(row).soundPreview && (row.status === "completed" || row.status === "failed" || row.status === "stopped"));
  const versions = new Map(turns.map(/** 按成片版本定位，避免跨版本串用同名片段。 */ row => [row.version,row]));
  return turns.slice(-10).map(/** 历史选区仅供理解对话，不会变成本轮素材授权。 */ row => {
    const input = turnInput(row);
    const target = input.reference && versions.get(input.reference.version);
    const context = {baseVersion:input.onlySelected ? null : input.baseVersion, previewVersion:input.previewVersion,
      assetIds:input.assetIds, candidateId:input.candidateId, onlySelected:input.onlySelected, reference:resolvedPart(target && renderInfo(target), input.reference)};
    if (row.status !== "completed") {
      const reply = row.status === "stopped" ? "用户已停止，请勿自动恢复。" :
        "上次未交付新稿。若用户继续，沿用原目标，按当前授权核实已有素材，不重购。上次结果 · " + row.reply;
      return {prompt:input.prompt,reply,context:{...context,status:row.status,failure:turnExtras(row).failure}};
    }
    const note = renderInfo(row)?.creativeNote;
    const receipt = row.version ? "第 " + row.version + " 版 · " + row.reply : row.reply;
    const reply = note ? "AI 创作说明（仅供参考）\n" + note + "\n系统核验的成片信息\n" + receipt : receipt;
    return {prompt:input.prompt, reply, context};
  });
}

/** 工作进程按同一会话内的稳定编号读取改稿上下文，外部指令不能指定路径。 */
export function revisionContext(db: DatabaseSync, job: Job): {
  preview?: {version: number; id: string; durationMs: number};
  base?: {version: number; id: string}; reference?: string;
  generated: GeneratedItem[]; previous: {version: number; id: string}[];
} {
  const input = turnInput(job);
  const previous: {version: number; id: string}[] = [];
  const generated: GeneratedItem[] = [];
  if (input.onlySelected) return { previous, generated };
  const parts = readTurns(db, job.session).reverse();
  const siblings = new Set<string>();
  let preview: {version: number; id: string; durationMs: number} | undefined;
  let base: {version: number; id: string} | undefined, reference: string | undefined;
  for (const row of parts) {
    // 同批次可能只交付计算候选，没有版号。按来源任务隔离，仍计入作品总额度。
    if (input.batch && turnInput(row).batch?.plan.requestId === input.batch.plan.requestId) {
      siblings.add(row.id);
      continue;
    }
    if (!row.version || row.status !== "completed") continue;
    const info = renderInfo(row);
    if (!info) continue;
    const version = {version: row.version, id: row.id};
    if (row.version === input.previewVersion) preview = {...version, durationMs:input.speech
      ? Math.min(info.durationMs,info.clips.at(-1)?.endMs ?? info.durationMs) : info.durationMs};
    const ref = input.reference;
    if (ref?.version === row.version) {
      reference = JSON.stringify(resolvedPart(info,ref));
    }
    if (!info.editable || input.readOnly) continue;
    if (row.version !== input.baseVersion) previous.push(version);
    else {
      base = version;
      generated.push(...info.generated ?? []);
    }
  }
  if (!input.readOnly && !input.speech && !input.sound) {
    const ids = new Set(generated.map(/** 避免重复挂载已在基础版本的文件。 */ item => item.id));
    for (const {turn,asset} of computedItems(db,job.session)) {
      if (siblings.has(turn)) continue;
      if (!ids.has(asset.id)) generated.push(asset);
      if (input.candidateId === asset.id) reference = JSON.stringify(asset);
    }
  }
  if (input.candidateId?.startsWith("g-") && !input.readOnly && !input.speech && !input.sound) {
    const receipt = generationReceipt(db,job.session,input.candidateId);
    if (!receipt?.asset || (receipt.status !== "completed" && !receipt.recovered)) throw new Error("候选已失效");
    const asset = receipt.asset;
    if (asset.kind === "music") reference = JSON.stringify({...asset,id:"music_"+asset.id.slice(2)});
    else {
      if (!generated.some(item => item.id === asset.id)) generated.push(asset);
      reference = JSON.stringify(asset);
    }
  }
  if (input.resumeAssetId) {
    // 已付费的短片改画在恢复时仍需从原候选里取回本地声音。仅按同一作品的授权记录重新挂载。
    const order = generationReceipt(db,job.session,input.resumeAssetId);
    const source = order && JSON.parse(order.proposal).spec?.source;
    if (typeof source === "string" && source.startsWith("g-") && !generated.some(item => item.id === source)) {
      const original = generationReceipt(db,job.session,source);
      if (!original?.asset || original.asset.kind !== "transition") throw new Error("原镜头已失效");
      generated.push(original.asset);
    }
  }
  if (input.candidateId && !reference) throw new Error("候选素材不可用");
  if (input.reference && !reference) throw new Error("版本引用不可用");
  if (input.previewVersion && !preview) throw new Error("预览版本不可用");
  if (!input.readOnly && input.baseVersion !== null && !base) throw new Error("不能读取续改版本");
  return { base, preview, previous, reference, generated };
}

/** 供通用计算使用的成片时间线。只在用户本轮带入口播稿时读取本地识别内容。 */
export function previewMaterials(db:DatabaseSync, job:Job) {
  const input = turnInput(job);
  const version = input.previewVersion;
  if (!version || input.onlySelected || input.speech || input.sound) return;
  const row = db.prepare("SELECT * FROM c1_turns WHERE session=? AND version=? AND status='completed'")
    .get(job.session,version) as unknown as TurnRow | undefined;
  const info = row && renderInfo(row);
  if (!info) throw new Error("预览版本不可用");
  const timeline = {clips:info.clips, subtitles:info.subtitles, effects:info.effects};
  if (!input.transcriptVersion) return {timeline};
  if (input.transcriptVersion !== version || input.publish || input.resumeAssetId ||
    (!input.readOnly && input.baseVersion !== version)) throw new Error("口播稿版本不匹配");
  const transcript = timedLines(db,job.session,version);
  if (!transcript.length) throw new Error("本版口播稿不可用");
  return {timeline,transcript};
}

/** 独立进程对照门店当前的出片授权重新解析素材角色，不信任浏览器传入的图层类型。 */
function authorizedPhoto(shops: DatabaseSync, job: Job, id: string) {
  return shops.prepare(`SELECT p.value->>'$.caption' AS name,
    (p.value->>'$.a2Role')='logo' AS logo
    FROM shops s, json_each(s.config,'$.photos') p WHERE s.id=?
    AND p.value->>'$.id'=? AND p.value->>'$.a2Enabled'=1`).get(job.shop, id);
}

/** 只投影当前门店的创作资料，以配置版本识别执行期间的撤权或修改。 */
export function shopContext(shops: DatabaseSync, job: Job) {
  const row = shops.prepare(`SELECT config->>'$.version' AS revision, config->>'$.merchant.name' AS name,
    config->>'$.merchant.address' AS address, config->>'$.merchant.businessHours' AS hours,
    config->>'$.merchant.description' AS description FROM shops WHERE id=?`).get(job.shop);
  if (!row) throw new Error("找不到当前门店");
  return { revision: Number(row.revision), name: String(row.name ?? ""), address: String(row.address ?? ""),
    hours: String(row.hours ?? ""), description: String(row.description ?? "") };
}

/** 只读取本人已选成片对应的创作信息，按当前门店的历史点位复核。没有分镜时仍允许看片。 */
export function originalBrief(db: DatabaseSync, shops: DatabaseSync, job: Job, id: string) {
  const row = db.prepare(`SELECT card,substr(payload->>'$.intent',1,800) AS intent,substr(plan,1,4000) AS plan
    FROM a2_generations WHERE owner=? AND status='succeeded' AND work IS NOT NULL
    AND CASE WHEN json_valid(asset) THEN asset->>'$.id' END=? ORDER BY created DESC LIMIT 1`).get(job.owner,id);
  if (!row || !shops.prepare("SELECT 1 FROM shop_points WHERE shop_id=? AND card=?").get(job.shop,row.card))
    throw new Error("碰卡出片归属已变化");
  return { intent:String(row.intent ?? ""), plan:String(row.plan ?? "") };
}

/** 优先使用该版的独立字幕，没有时按成片编号取本地识别回执。字幕起止不接受前端改写。 */
export function timedLines(db: DatabaseSync, session: string, version: number): RenderInfo["subtitles"] {
  const row = db.prepare("SELECT * FROM c1_turns WHERE session=? AND version=? AND status='completed'")
    .get(session,version) as unknown as TurnRow | undefined;
  const info = row && renderInfo(row);
  if (!info) return [];
  if (info.subtitles.length) return info.subtitles;
  const found = db.prepare(`SELECT result FROM c1_turns WHERE session=? AND status='completed'
    AND input->>'$.speech.action'='transcribe' AND input->>'$.previewVersion'=? ORDER BY rowid DESC LIMIT 1`)
    .get(session,version) as unknown as TurnRow | undefined;
  return found ? turnExtras(found).transcript ?? [] : [];
}
