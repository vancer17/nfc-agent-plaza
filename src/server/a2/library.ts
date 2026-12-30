import { currentA2Entry, historicalStoreCards, recordA2Entry, requireContentCard } from "./entry-scope";
/** A2 顾客资料持久层：私有素材、作品与可复用个人母版。 */
import { randomUUID } from "node:crypto";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { isShopAppOpen } from "@/domain/shops";
import { getShopByCard } from "@/server/shops/store";
import { getA2Assets } from "@/config/a2-samples";
import { getServerRuntimeConfig } from "@/config/runtime";
import type { A2Asset, A2Record } from "@/domain/a2/model";
import { A2Error } from "./http";

/** 所有工程帧数以 30fps 计算。 */
const MAX_FRAMES = 30 * 60;
const shotSchema = z.object({
  id: z.string().min(1).max(100), assetId: z.string().min(1).max(180).nullable(),
  startFrame: z.number().int().min(0).max(MAX_FRAMES), durationFrames: z.number().int().min(1).max(MAX_FRAMES),
  text: z.string().max(80), textStyle: z.enum(["subtitle", "title"]).optional(),
  focusX: z.number().min(0).max(100).optional(), focusY: z.number().min(0).max(100).optional(), fit: z.enum(["cover", "contain"]), muted: z.boolean(), replaceable: z.boolean(),
}).strict();

const recordSchema = z.object({
  id: z.string().min(1).max(80).optional(), kind: z.enum(["work", "template"]), cardId: z.string().min(1).max(80),
  name: z.string().trim().min(1).max(64), platform: z.enum(["douyin", "xiaohongshu"]),
  shots: z.array(shotSchema).min(1).max(12), version: z.number().int().positive().optional(),
}).strict();

export interface AssetRow {
  id: string; name: string; kind: "image" | "video"; frames: number | null; width: number; height: number; bytes: number;
}
export interface RecordRow {
  editor?: "occ";
  id: string; kind: "work" | "template"; card: string; name: string; platform: "douyin" | "xiaohongshu";
  shots: string; version: number; updated: string;
}

/** 私有根目录位于站点 public 以外，测试与部署可显式指定。 */
export function dataRoot(): string {
  const root = getServerRuntimeConfig().storage.a2DataDir;
  mkdirSync(join(root, "media"), { recursive: true, mode: 0o700 });
  return root;
}

/** 每次操作打开短连接，SQLite 事务保护跨请求和跨进程写入。 */
export function withLibrary<T>(run: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(join(dataRoot(), "library.sqlite"));
  try {
    db.exec(`PRAGMA busy_timeout=3000; PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS assets (
        id TEXT PRIMARY KEY, owner TEXT NOT NULL, name TEXT NOT NULL, kind TEXT NOT NULL,
        frames INTEGER, width INTEGER NOT NULL, height INTEGER NOT NULL, bytes INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS assets_owner ON assets(owner);
      CREATE TABLE IF NOT EXISTS records (
        id TEXT PRIMARY KEY, owner TEXT NOT NULL, kind TEXT NOT NULL, card TEXT NOT NULL, name TEXT NOT NULL,
        platform TEXT NOT NULL, shots TEXT NOT NULL, version INTEGER NOT NULL, updated TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS records_owner_card ON records(owner,card);
      CREATE TABLE IF NOT EXISTS occ_projects (
        record TEXT PRIMARY KEY, folder TEXT NOT NULL UNIQUE, revision INTEGER NOT NULL, sources TEXT NOT NULL);`);
    return run(db);
  } finally { db.close(); }
}

/** 将验证、版本检查和写入包裹在同一写事务中。 */
export function transaction<T>(db: DatabaseSync, run: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try { const result = run(); db.exec("COMMIT"); return result; }
  catch (error) { db.exec("ROLLBACK"); throw error; }
}

/** 核验当前点位的出片权限，返回经营者明确启用的样片。 */
export function publishedAssets(cardId: string): A2Asset[] {
  const shop = getShopByCard(cardId);
  if (!shop || !isShopAppOpen(shop, "a2")) throw new A2Error(404, "该点位暂未开放碰卡出片。");
  return getA2Assets(shop.a2SamplePack);
}

/** 从内部记录构造无需暴露私有路径的素材对象。 */
export function assetView(row: AssetRow): A2Asset {
  return { id: row.id, name: row.name, kind: row.kind, url: "/api/a2/assets/" + row.id,
    durationFrames: row.frames, width: row.width, height: row.height };
}

/** 还原已通过时间线校验的持久化作品。 */
export function recordView(row: RecordRow): A2Record {
  return { ...(row.editor ? { editor: row.editor } : {}), id: row.id, kind: row.kind, name: row.name, cardId: row.card, platform: row.platform,
    shots: JSON.parse(row.shots), version: row.version, updatedAt: row.updated };
}

/** 顾客素材与母版可跨点位复用；作品按同店入口恢复，外店母版固定镜头按权限退化。 */
export function listLibrary(owner: string, cardId: string) {
  const code = cardId.toUpperCase();
  const entry = currentA2Entry(code);
  const storeCards = new Set(historicalStoreCards(entry.shop.merchant.id));
  const merchantAssets = publishedAssets(code);
  return withLibrary((db) => {
    const assets = (db.prepare("SELECT * FROM assets WHERE owner=? ORDER BY rowid DESC").all(owner) as unknown as AssetRow[]).map(assetView);
    const records = (db.prepare("SELECT r.*, CASE WHEN p.record IS NOT NULL THEN 'occ' END AS editor FROM records r LEFT JOIN occ_projects p ON p.record=r.id WHERE r.owner=? ORDER BY r.updated DESC,r.rowid DESC").all(owner) as unknown as RecordRow[])
      .filter(row => storeCards.has(row.card) || row.kind === "template")
      .map(row => ({ ...recordView(row), canUpdateFromEntry: storeCards.has(row.card) }));
    const allowed = new Set([...merchantAssets, ...assets].map((asset) => asset.id));
    const templates = records.filter((r) => r.kind === "template").map((template) => ({
      ...template, shots: template.shots.map((shot) => shot.assetId !== null && !allowed.has(shot.assetId)
        ? { ...shot, assetId: null, startFrame: 0, replaceable: true } : shot),
    }));
    return { assets, works: records.filter((r) => r.kind === "work"), templates };
  });
}

/** 通过拥有者和素材 ID 双键定位已正规化的文件。 */
export function ownedAsset(owner: string, id: string): AssetRow {
  const row = withLibrary((db) => db.prepare("SELECT * FROM assets WHERE owner=? AND id=?").get(owner, id)) as unknown as AssetRow | undefined;
  if (!row) throw new A2Error(404, "找不到这份素材。");
  return row;
}

/** 返回服务端受控的媒体文件地址。 */
export function mediaPath(id: string, kind: "video" | "image"): string {
  return join(dataRoot(), "media", id + (kind === "video" ? ".mp4" : ".webp"));
}

/** 计入配额并登记新的私有素材。 */
export function insertAsset(owner: string, row: AssetRow): A2Asset {
  return withLibrary((db) => transaction(db, () => insertAssetRow(db, owner, row)));
}

/** 在调用方事务中同时核验配额并登记素材，生成任务可原子登记作品。 */
export function insertAssetRow(db: DatabaseSync, owner: string, row: AssetRow): A2Asset {
  const used = db.prepare("SELECT count(*) AS n, coalesce(sum(bytes),0) AS size FROM assets WHERE owner=?").get(owner)!;
  if (Number(used.n) >= 40 || Number(used.size) + row.bytes > 200 * 1024 * 1024) throw new A2Error(413, "个人素材空间已满，请先清理不用的素材。");
  db.prepare("INSERT INTO assets(id,owner,name,kind,frames,width,height,bytes) VALUES(?,?,?,?,?,?,?,?)")
    .run(row.id, owner, row.name, row.kind, row.frames, row.width, row.height, row.bytes);
  return assetView(row);
}

/** 校验镜头、素材归属和乐观版本，再保存作品或个人母版。 */
export function saveRecord(owner: string, input: unknown, merchantOwner?: string): A2Record {
  const parsed = recordSchema.safeParse(input);
  if (!parsed.success) throw new A2Error(422, "请检查名称、平台和镜头参数。");
  const draft = parsed.data;
  draft.cardId = draft.cardId.toUpperCase();
  requireContentCard(draft.cardId, merchantOwner);
  const published = publishedAssets(draft.cardId);
  if (new Set(draft.shots.map((s) => s.id)).size !== draft.shots.length || draft.shots.reduce((sum, s) => sum + s.durationFrames, 0) > MAX_FRAMES)
    throw new A2Error(422, "镜头标识须唯一且成片不可超过 60 秒。");
  return withLibrary((db) => transaction(db, () => {
    const existing = draft.id ? db.prepare("SELECT * FROM records WHERE owner=? AND id=?").get(owner, draft.id) as unknown as RecordRow | undefined : undefined;
    if (draft.id && !existing) throw new A2Error(404, "找不到这条记录。");
    if (existing && db.prepare("SELECT 1 FROM occ_projects WHERE record=?").get(existing.id)) throw new A2Error(409, "作品已进入新版剪辑台，请重新打开作品。");
    if (existing && existing.kind !== draft.kind) throw new A2Error(422, "已有记录的类型不可更换。");
    if (existing) recordA2Entry(existing.card, draft.cardId, "找不到当前门店的作品或母版。");
    if (existing && existing.version !== draft.version) throw new A2Error(409, "记录已在其他页面更新，请刷新后再保存。");
    const merchantAssets = new Map(published.map((a) => [a.id, a]));
    const lookup = db.prepare("SELECT * FROM assets WHERE owner=? AND id=?");
    const shots = draft.shots.map((shot) => {
      if (shot.assetId !== null) {
        const row = lookup.get(owner, shot.assetId) as unknown as AssetRow | undefined;
        const asset = merchantAssets.get(shot.assetId) ?? (row && assetView(row));
        if (!asset) throw new A2Error(422, "素材已移除或当前点位不可使用。");
        if (asset.kind === "video" && asset.durationFrames !== null && shot.startFrame + shot.durationFrames > asset.durationFrames)
          throw new A2Error(422, "所选视频的可用片段短于镜头时长。");
        if (asset.kind === "image" && shot.startFrame !== 0) throw new A2Error(422, "图片镜头的素材起点应为零。");
      } else if (draft.kind === "work" || !shot.replaceable) throw new A2Error(422, "请为所有固定镜头选择素材。");
      return draft.kind === "template" && shot.replaceable ? { ...shot, assetId: null, startFrame: 0 } : shot;
    });
    const id = existing?.id ?? randomUUID(), updatedAt = new Date().toISOString(), version = (existing?.version ?? 0) + 1;
    if (existing) db.prepare("UPDATE records SET name=?,platform=?,shots=?,version=?,updated=? WHERE owner=? AND id=?")
      .run(draft.name, draft.platform, JSON.stringify(shots), version, updatedAt, owner, id);
    else db.prepare("INSERT INTO records(id,owner,kind,card,name,platform,shots,version,updated) VALUES(?,?,?,?,?,?,?,?,?)")
      .run(id, owner, draft.kind, draft.cardId, draft.name, draft.platform, JSON.stringify(shots), version, updatedAt);
    return { id, kind: draft.kind, cardId: existing?.card ?? draft.cardId, canUpdateFromEntry: true,
      name: draft.name, platform: draft.platform, shots, version, updatedAt };
  }));
}

/** 删除自己的作品或母版，素材和其他记录继续保留。 */
export function deleteRecord(owner: string, id: string): void {
  const folder = withLibrary(db => transaction(db, () => {
    if (!db.prepare("DELETE FROM records WHERE owner=? AND id=?").run(owner,id).changes) throw new A2Error(404,"找不到这条记录。");
    const binding = db.prepare("DELETE FROM occ_projects WHERE record=? RETURNING folder").get(id);
    return binding?.folder;
  }));
  if (typeof folder === "string" && /^[a-f0-9-]{36,64}$/u.test(folder)) {
    for (const parent of ["editor", "editor-cache"]) rmSync(join(/*turbopackIgnore: true*/ dataRoot(),parent,folder), {recursive:true,force:true});
  }
}

/** 删除前检查该顾客所有点位的作品及母版引用，避免留下失效镜头。 */
export function removeAsset(owner: string, id: string): string {
  return withLibrary((db) => transaction(db, () => {
    const row = db.prepare("SELECT * FROM assets WHERE owner=? AND id=?").get(owner, id) as unknown as AssetRow | undefined;
    if (!row) throw new A2Error(404, "找不到这份素材。");
    const dependent = db.prepare(`SELECT r.name FROM records r LEFT JOIN occ_projects p ON p.record=r.id WHERE r.owner=? AND
      (EXISTS(SELECT 1 FROM json_each(p.sources) WHERE value=?)
       OR (p.record IS NULL AND EXISTS(SELECT 1 FROM json_each(r.shots) WHERE json_extract(value,'$.assetId')=?))) LIMIT 1`).get(owner, id, id);
    if (dependent) throw new A2Error(409, "素材仍被「" + dependent.name + "」使用，请先替换该镜头或删除引用记录。");
    // 同一写事务中检查工作台的原片依赖。尚未创建过工作台的旧库没有对应表。
    if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='c1_materials'").get()) {
      const draft = db.prepare(`SELECT s.title FROM c1_materials m JOIN c1_sessions s ON s.id=m.session
        WHERE m.asset=? AND s.owner=? LIMIT 1`).get(id, owner);
      if (draft) throw new A2Error(409, "内容工作台的「" + draft.title + "」仍在使用这份素材，请先在创作记录中处理该作品。");
    }
    db.prepare("DELETE FROM assets WHERE owner=? AND id=?").run(owner, id);
    return mediaPath(id, row.kind);
  }));
}
