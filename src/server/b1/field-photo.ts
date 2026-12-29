/** 已归档的 B1 现场照片只允许原会话按既有引用回看，不再生成副本或提供识别结果。 */
import "server-only";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { ShopError } from "@/server/shops/http";
import { withShopDb } from "@/server/shops/store";
import { referencedFile } from "./run-field-store";

/** 归档回看受登录身份、当前门店和已有会话共同约束。 */
type Scope = { owner: string; shop: string; sessionId: string };

/** 仅按当前会话引用回看照片。 */
export function readFieldPhoto(scope: Scope, photoId: string): Response {
  if (!z.uuid().safeParse(photoId).success || !z.uuid().safeParse(scope.sessionId).success) throw new ShopError(400, "现场照片链接格式无效。");
  const { owner, shop, sessionId } = scope;
  const bytes = withShopDb(
    /** 不允许仅凭工作区文件编号直接下载其他会话的照片。 */
    (db: DatabaseSync): Uint8Array | undefined => {
      const exists = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?");
      if (!exists.get("b1_photo_versions") || !referencedFile(db, owner, shop, sessionId, "photo", photoId, photoId)) return;
      const row = db.prepare("SELECT image FROM b1_photo_versions WHERE file=?").get(photoId);
      return row?.image instanceof Uint8Array ? row.image : undefined;
    },
  );
  if (!bytes) throw new ShopError(404, "这张照片不在当前会话中。");
  return new Response(new Uint8Array(bytes), { headers: { "Content-Type": "image/webp", "Cache-Control": "private, no-store" } });
}
