/** 上传成功的门店图片文件索引，配置保存事务决定照片何时成为相册内容。 */
import type { DatabaseSync } from "node:sqlite";
import type { ShopPhoto } from "@/domain/shops";
import { RequestError as ShopError } from "@/server/request";

/** 草稿文件从上传或移出相册的时间起保留一天，允许取消、重试与并发编辑。 */
const DRAFT_LIFETIME = 24 * 60 * 60 * 1000;

/** SQLite 文件索引不保存二进制数据。 */
export function ensurePhotoTable(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS shop_photo_files (
    id TEXT PRIMARY KEY, shop_id TEXT NOT NULL, uploaded_at TEXT NOT NULL,
    bytes INTEGER NOT NULL, unlinked_at INTEGER
  ); CREATE INDEX IF NOT EXISTS shop_photo_files_shop ON shop_photo_files(shop_id, unlinked_at);`);
}

/** 在店铺配置写入的同一事务内检查文件归属，将本次草稿应用到其引用关系。 */
export function validateShopPhotoFiles(db: DatabaseSync, shopId: string, photos: ShopPhoto[]): void {
  ensurePhotoTable(db);
  const select = db.prepare("SELECT uploaded_at FROM shop_photo_files WHERE id=? AND shop_id=?");
  for (const photo of photos) {
    const row = select.get(photo.id, shopId);
    if (!row || row.uploaded_at !== photo.uploadedAt) throw new ShopError(422, "这张照片已过期或不属于当前门店，请重新上传。");
  }
  db.prepare("UPDATE shop_photo_files SET unlinked_at=? WHERE shop_id=? AND unlinked_at IS NULL").run(Date.now(), shopId);
  const keep = db.prepare("UPDATE shop_photo_files SET unlinked_at=NULL WHERE id=? AND shop_id=?");
  for (const photo of photos) keep.run(photo.id, shopId);
}

/** 清理已过期且未被引用的图片登记，用返回值清理相应文件。 */
export function expireUnlinkedPhotos(db: DatabaseSync, shopId: string): string[] {
  ensurePhotoTable(db);
  const removed = db.prepare("DELETE FROM shop_photo_files WHERE shop_id=? AND unlinked_at < ? RETURNING id").all(shopId, Date.now() - DRAFT_LIFETIME);
  return removed.map((row) => String(row.id));
}

/** 以一个 SQL 语句完成容量校验与插入，避免并发上传跨越容量边界。 */
export function insertPhotoFile(db: DatabaseSync, shopId: string, id: string, bytes: number, uploadedAt: string): void {
  ensurePhotoTable(db);
  const inserted = db.prepare(`INSERT INTO shop_photo_files(id,shop_id,uploaded_at,bytes,unlinked_at)
    SELECT ?,?,?,?,? WHERE (SELECT count(*) < 512 AND coalesce(sum(bytes),0)+? <= ? FROM shop_photo_files WHERE shop_id=?)`)
    .run(id, shopId, uploadedAt, bytes, Date.now(), bytes, 512 * 1024 * 1024, shopId);
  if (!inserted.changes) throw new ShopError(413, "门店照片空间已满，请整理相册后再试。");
}
