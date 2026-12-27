/** 碰卡导演任务的持久状态、素材授权、跨进程领取和私有成片登记。 */
import { currentA2Entry, historicalStoreCards, recordA2Entry, requireContentCard } from "./entry-scope";
import { randomUUID } from "node:crypto";
import { renameSync, rmSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import type { A2Asset, A2Shot } from "@/domain/a2/model";
import { A2_PHOTO_ROLE_LABELS, type A2GenerationPhoto, type A2GenerationJob, type GenerationStatus } from "@/domain/a2/generation";
import { isShopAppOpen, type ShopPhoto } from "@/domain/shops";
import { getShopByCard } from "@/server/shops/store";
import { getA2ShopPhotos, getA2ShopPhotoPath } from "@/server/shops/a2-photos";
import { A2Error } from "./http";
import { insertAssetRow, mediaPath, ownedAsset, withLibrary } from "./library";
import type { LianjingProjectRequest, PhotoRef } from "./lianjing";

const assetKey = z.string().min(1).max(100);
const schema = z.object({
  cardId: z.string().trim().min(1).max(80).toUpperCase(), requestId: z.uuid(),
  intent: z.string().trim().max(800).default(""), mode: z.enum(["auto", "review"]),
  autoCreative: z.boolean().optional(),
  customerAssetIds: z.array(assetKey).max(4),
  customerRoles: z.record(assetKey, z.enum(["subject","environment","storefront"])).optional(),
  merchantPhotoIds: z.array(assetKey).max(4),
  overlay: z.object({ shopName: z.boolean(), logoPhotoId: assetKey.optional() }).optional(),
}).strict();
type Input = z.infer<typeof schema>;
export interface Progress {
  uploads: number[];
  /** 保持已上传素材和上游项目的账号归属。 */
  account?: string;
  /** 临时中断超过自动重试预算时保留原阶段，须由任务拥有者主动恢复。 */
  resumeStage?: GenerationStatus;
  /** 旧版连镜或升级前的在途请求，仅能按独占的上传 ID 找回。 */
  creating?: boolean;
  /** 首次发送前固定请求与账号，重试时不受门店资料、模型配置变动影响。 */
  pendingProject?: { account: string; body: LianjingProjectRequest };
  project?: string;
  script?: string;
  title?: string;
  format?: string;
  edited?: boolean;
  renderAttempted?: boolean;
  renderSubmitted?: boolean;
  output?: number;
}
export interface JobRow {
  id: string; card: string; owner: string; status: GenerationStatus; payload: string; progress: string;
  plan: string | null; error: string | null; asset: string | null; work: string | null; lease: string;
  created: string; updated: string; attempts: number; due: number;
}
const activeWhere = "status IN ('queued','planning','rendering','finalizing')";

export function withGenerationLibrary<T>(run: (db: DatabaseSync) => T): T {
  return withLibrary(db => {
    db.exec("CREATE TABLE IF NOT EXISTS a2_generations (id TEXT PRIMARY KEY, owner TEXT NOT NULL, card TEXT NOT NULL, request_key TEXT NOT NULL, payload TEXT NOT NULL, status TEXT NOT NULL, progress TEXT NOT NULL, plan TEXT, error TEXT, asset TEXT, work TEXT, created TEXT NOT NULL, updated TEXT NOT NULL, due INTEGER NOT NULL DEFAULT 0, lease TEXT NOT NULL DEFAULT '', lease_until INTEGER NOT NULL DEFAULT 0, attempts INTEGER NOT NULL DEFAULT 0, UNIQUE(owner,request_key)); CREATE INDEX IF NOT EXISTS a2_generation_owner ON a2_generations(owner,card,created); CREATE INDEX IF NOT EXISTS a2_generation_work ON a2_generations(owner,card,work) WHERE work IS NOT NULL; CREATE INDEX IF NOT EXISTS a2_generation_due ON a2_generations(status,due,lease_until);");
    return run(db);
  });
}

export function jobInput(row: JobRow): Input { return JSON.parse(row.payload) as Input; }

/** 只投影顾客可见字段，保留恢复动作但不泄露上游编号。 */
function view(row: JobRow): A2GenerationJob {
  const input = jobInput(row);
  const progress = JSON.parse(row.progress) as Progress;
  return { id: row.id, cardId: row.card, intent: input.intent, mode: input.mode, status: row.status,
    autoCreative: input.autoCreative, referenceCount: input.customerAssetIds.length + input.merchantPhotoIds.length,
    plan: row.plan, error: row.error, asset: row.asset ? JSON.parse(row.asset) as A2Asset : null, workId: row.work,
    createdAt: row.created, updatedAt: row.updated,
    canRecoverOutput: row.status === "failed" && !!progress.output,
    canResume: row.status === "failed" && !!progress.resumeStage && !progress.output };
}

export function shopAt(card: string) {
  const shop = getShopByCard(card);
  if (!shop || !isShopAppOpen(shop, "a2")) throw new A2Error(404, "该点位暂未开放碰卡出片。");
  return shop;
}

/** 相册分类同时决定预览标签和交给导演的素材用途。 */
function merchantPhotoRole(category: ShopPhoto["category"]): A2GenerationPhoto["role"] {
  if (category === "item") return "subject";
  return category === "exterior" ? "storefront" : "environment";
}

export function generationGallery(card: string) {
  shopAt(card);
  const photos = getA2ShopPhotos(card).map(p => {
    const role = merchantPhotoRole(p.category);
    return {
      id: p.id, name: p.caption || (p.a2Role === "logo" ? "门店标识" : A2_PHOTO_ROLE_LABELS[role]),
      url: "/api/a2/shops/" + encodeURIComponent(card) + "/photos/" + p.id + "?size=thumb",
      role, logo: p.a2Role === "logo",
    };
  });
  return { merchantPhotos: photos.filter(p => !p.logo), logos: photos.filter(p => p.logo) };
}

/** 在建单与上游提交前检查一次当前授权，私有素材不经浏览器 Cookie URL 对外暴露。 */
export function generationRefs(owner: string, input: Input): PhotoRef[] {
  const { cardId: card, customerAssetIds, merchantPhotoIds } = input;
  shopAt(card);
  const photos = getA2ShopPhotos(card);
  const refs: PhotoRef[] = customerAssetIds.map(id => {
    const file = ownedAsset(owner, id);
    if (file.kind !== "image") throw new A2Error(422, "AI 出片当前支持参考照片；视频可在剪辑台使用。");
    return { path: mediaPath(file.id, "image"), role: input.customerRoles?.[id] ?? "subject", name: file.name };
  });
  for (const id of merchantPhotoIds) {
    const photo = photos.find(p => p.id === id && p.a2Role !== "logo");
    if (!photo) throw new A2Error(422, "门店参考照片已撤回或不属于该点位。");
    refs.push({ path: getA2ShopPhotoPath(card, id), role: merchantPhotoRole(photo.category), name: photo.caption });
  }
  if (input.overlay?.logoPhotoId && !photos.some(p => p.id === input.overlay?.logoPhotoId && p.a2Role === "logo"))
    throw new A2Error(422, "选择的品牌标识已撤回或不属于该店。");
  return refs;
}

/** 在调用外部服务前核验输入和归属。已落库的同键请求即使服务中断也应返回原任务。 */
export function inspectGeneration(owner: string, raw: unknown, merchantOwner?: string): {
  input: Input; previous?: A2GenerationJob;
} {
  const result = schema.safeParse(raw);
  if (!result.success) throw new A2Error(422, "请检查所选照片、生成方式和创作要求。");
  const input = result.data;
  requireContentCard(input.cardId, merchantOwner);
  const ids = [...input.customerAssetIds, ...input.merchantPhotoIds];
  if (ids.length > 4 || new Set(ids).size !== ids.length) throw new A2Error(422, "最多选择 4 张不重复的参考照片。");
  if (!ids.length && !input.intent && !input.autoCreative)
    throw new A2Error(422, "请选择 AI 自由发挥、指定拍摄方向、填写想法或添加参考照片。");
  // 具体创作要求和参考图优先，兼容仍带有默认选项的客户端。
  if (ids.length || input.intent || !input.autoCreative) delete input.autoCreative;
  if (Object.keys(input.customerRoles ?? {}).some(id => !input.customerAssetIds.includes(id))) throw new A2Error(422, "素材用途只能指定给本次选中的顾客照片。");
  const previous = submittedGeneration(owner, input);
  if (!previous) generationRefs(owner, input);
  return { input, previous };
}

/** 按所属会话和幂等键找回原单，同键不同内容一律拒绝。 */
function submittedGeneration(owner: string, input: Input): A2GenerationJob | undefined {
  const row = withGenerationLibrary(/** 仅查本次请求键。 */ (db: DatabaseSync) =>
    db.prepare("SELECT * FROM a2_generations WHERE owner=? AND request_key=?").get(owner, input.requestId)) as unknown as JobRow | undefined;
  if (!row) return undefined;
  if (row.payload !== JSON.stringify(input)) throw new A2Error(409, "本次提交编号已用于其他创作要求，请重新发起。");
  return view(row);
}

/** 就绪探测期间素材可能撤回，写入前复查授权与并发提交，不跨网络持有写锁。 */
export function createGeneration(owner: string, raw: unknown, merchantOwner?: string, account?: string): A2GenerationJob {
  const { input, previous } = inspectGeneration(owner, raw, merchantOwner);
  if (previous) return previous;
  const id = randomUUID(), now = new Date().toISOString();
  withGenerationLibrary(db => db.prepare("INSERT INTO a2_generations (id,owner,card,request_key,payload,status,progress,created,updated) VALUES(?,?,?,?,?,'queued',?,?,?) ON CONFLICT(owner,request_key) DO NOTHING")
    .run(id, owner, input.cardId, input.requestId, JSON.stringify(input), JSON.stringify({ uploads: [], account }), now, now));
  return submittedGeneration(owner, input)!;
}

export function listGenerations(owner: string, card: string): A2GenerationJob[] {
  const entry = currentA2Entry(card);
  const cards = historicalStoreCards(entry.shop.merchant.id);
  return withGenerationLibrary(db => (db.prepare("SELECT * FROM a2_generations WHERE owner=? AND card IN (" + cards.map(() => "?").join(",") + ") ORDER BY created DESC LIMIT 60")
    .all(owner, ...cards) as unknown as JobRow[]).map(view));
}

export function getGeneration(owner: string, id: string, cardId: string | null = null): A2GenerationJob {
  const row = withGenerationLibrary(db => db.prepare("SELECT * FROM a2_generations WHERE owner=? AND id=?").get(owner, id)) as unknown as JobRow | undefined;
  if (!row) throw new A2Error(404, "找不到这一条出片任务。");
  if (cardId !== null) recordA2Entry(row.card, cardId, "找不到这一条出片任务。");
  return view(row);
}

/** 确认分镜、仅重取成片或恢复原任务，不为中断的生成分配新项目。 */
export function approveGeneration(owner: string, id: string, raw: unknown): A2GenerationJob {
  if (z.strictObject({resume:z.literal(true)}).safeParse(raw).success) {
    const changed = withGenerationLibrary(/** 按服务端记录的阶段恢复，历史终态没有此字段。 */ (db: DatabaseSync) =>
      db.prepare(`UPDATE a2_generations SET status=json_extract(progress,'$.resumeStage'),
        progress=json_remove(progress,'$.resumeStage'),error=NULL,attempts=0,due=0,updated=?
        WHERE id=? AND owner=? AND status='failed' AND json_extract(progress,'$.resumeStage')
          IN ('queued','planning','rendering','finalizing')`).run(new Date().toISOString(),id,owner)).changes;
    const job = getGeneration(owner, id);
    if (!changed && job.status === "failed") throw new A2Error(409, "该任务无法从原进度恢复。");
    return job;
  }
  if (z.object({retryOutput:z.literal(true)}).strict().safeParse(raw).success) {
    const changed = withGenerationLibrary(db => db.prepare("UPDATE a2_generations SET status='finalizing',error=NULL,attempts=0,due=0,updated=? WHERE id=? AND owner=? AND status='failed' AND json_type(progress,'$.output')='integer'")
      .run(new Date().toISOString(), id, owner)).changes;
    const job = getGeneration(owner, id);
    if (!changed && job.status !== "finalizing" && job.status !== "succeeded") throw new A2Error(409, "该任务没有可重新取回的视频。");
    return job;
  }
  const parsed = z.object({ plan: z.string().trim().min(1).max(20000) }).strict().safeParse(raw);
  if (!parsed.success) throw new A2Error(422, "请输入 1 到 20000 字的分镜提示词。");
  const { plan } = parsed.data;
  const result = withGenerationLibrary(db => db.prepare("UPDATE a2_generations SET progress=json_set(progress,'$.edited',json(CASE WHEN plan<>? THEN 'true' ELSE 'false' END)), plan=?, status='rendering',updated=?,due=0 WHERE owner=? AND id=? AND status='review'")
    .run(plan, plan, new Date().toISOString(), owner, id));
  const job = getGeneration(owner, id);
  if (!result.changes && !(job.plan === plan && ["rendering","finalizing","succeeded"].includes(job.status))) throw new A2Error(409, "这条任务现在无法确认分镜。");
  return job;
}

/** 原子领取一次阶段推进；资源下载与推理轮询在事务以外进行。 */
export function claimGeneration(): JobRow | null {
  const now = Date.now();
  return (withGenerationLibrary(db => db.prepare("UPDATE a2_generations SET lease=?,lease_until=? WHERE id=(SELECT id FROM a2_generations WHERE " + activeWhere + " AND due<=? AND lease_until<=? ORDER BY due,created LIMIT 1) RETURNING *")
    .get(randomUUID(), now + 5*60_000, now, now)) as unknown as JobRow | undefined) ?? null;
}

export function checkpoint(row: JobRow, progress: Progress): void {
  const changed = withGenerationLibrary(db => db.prepare("UPDATE a2_generations SET progress=? WHERE id=? AND lease=?").run(JSON.stringify(progress), row.id, row.lease)).changes;
  if (!changed) throw new Error("该出片任务已由另一个工作进程接管。");
}

export function releaseGeneration(row: JobRow, status: GenerationStatus, progress: Progress, options: {
  plan?: string | null; error?: string; delay?: number; retry?: boolean;
} = {}): void {
  withGenerationLibrary(db => db.prepare("UPDATE a2_generations SET status=?,progress=?,plan=?,error=?,updated=?,due=?,lease='',lease_until=0,attempts=? WHERE id=? AND lease=?")
    .run(status, JSON.stringify(progress), options.plan ?? row.plan, options.error ?? null, new Date().toISOString(),
      Date.now() + (options.delay ?? 0), options.retry ? row.attempts+1 : 0, row.id, row.lease));
}

/** 将已写好的真实 MP4、单片段剪辑作品和任务完成状态同时提交。 */
export function completeGeneration(row: JobRow, title: string, source: string, file: { width:number; height:number; frames:number; bytes:number }): void {
  withGenerationLibrary(db => {
    db.exec("BEGIN IMMEDIATE");
    let installed: string | null = null;
    try {
      if (!db.prepare("SELECT 1 FROM a2_generations WHERE id=? AND lease=?").get(row.id, row.lease)) throw new Error("生成任务租约已失效。");
      const id = "gen_" + row.id, now = new Date().toISOString();
      const asset = insertAssetRow(db, row.owner, { ...file, id, name: title + ".mp4", kind: "video" });
      const shot: A2Shot = { id: randomUUID(), assetId: id, startFrame: 0, durationFrames: file.frames, text: "", fit:"contain", muted:false, replaceable:false };
      db.prepare("INSERT INTO records (id,owner,kind,card,name,platform,shots,version,updated) VALUES(?,?,'work',?,?,'douyin',?,1,?)")
        .run(row.id,row.owner,row.card,title,JSON.stringify([shot]),now);
      db.prepare("UPDATE a2_generations SET status='succeeded',asset=?,work=?,error=NULL,updated=?,lease='',lease_until=0 WHERE id=?")
        .run(JSON.stringify(asset),row.id,now,row.id);
      // 文件和数据库同盘。持有写锁并核验租约后才安装；失去租约的进程不会覆盖或删除新进程的产物。
      const target = mediaPath(id, "video");
      renameSync(source, target);
      installed = target;
      db.exec("COMMIT");
    } catch (error) {
      try { if (installed) rmSync(installed, {force:true}); }
      finally { db.exec("ROLLBACK"); }
      throw error;
    }
  });
}
