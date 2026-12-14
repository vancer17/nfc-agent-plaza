/** 门店私有预览、照片转码及顾客公开读取；每次读取均核对当前保存的门店配置。 */
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ShopPhoto } from "@/domain/shops";
import { detectMedia, encodePhoto, probe, readUploadFile, requireVisual, withMediaSlot } from "@/server/media/processing";
import { expireUnlinkedPhotos, ensurePhotoTable, insertPhotoFile } from "./photo-files";
import { ShopError } from "./http";
import { getShop, requireOwnedShop, shopDataRoot, withShopDb } from "./store";

const photoRoot = () => join(shopDataRoot(), "photos");

function directoryFor(id: string): string {
  if (!/^photo_[a-f0-9-]{36}$/.test(id)) throw new ShopError(404, "照片不存在。");
  return join(photoRoot(), id);
}

/** 只有两种经过规范化的 WebP 输入顾客端，上传源文件随临时目录删除。 */
export async function uploadShopImage(owner: string, shopId: string, request: Request): Promise<ShopPhoto> {
  requireOwnedShop(owner, shopId);
  return withMediaSlot(async () => {
    const file = await readUploadFile(request);
    const bytes = Buffer.from(await file.arrayBuffer());
    const { kind, format } = detectMedia(bytes);
    if (kind !== "image") throw new ShopError(415, "门店照片支持 JPEG、PNG 和 WebP。");

    const stale = withShopDb((db) => expireUnlinkedPhotos(db, shopId));
    for (const id of stale) await rm(directoryFor(id), { force: true, recursive: true });
    const root = photoRoot();
    await mkdir(root, { recursive: true, mode: 0o700 });
    const dir = await mkdtemp(join(root, "upload-"));
    const id = "photo_" + randomUUID();
    const target = directoryFor(id);
    try {
      const input = join(dir, "source");
      const detail = join(dir, "detail.webp");
      const thumb = join(dir, "thumb.webp");
      await writeFile(input, bytes, { mode: 0o600 });
      requireVisual(await probe(input, format), "image");
      await encodePhoto(input, format, detail, 1280);
      await encodePhoto(detail, "webp_pipe", thumb, 360);
      await rm(input);
      const size = (await stat(detail)).size + (await stat(thumb)).size;
      await rename(dir, target);
      const uploadedAt = new Date().toISOString();
      try { withShopDb((db) => insertPhotoFile(db, shopId, id, size, uploadedAt)); }
      catch (error) { await rm(target, { recursive: true, force: true }); throw error; }
      return { id, uploadedAt, itemId: null, category: "exterior", caption: "", takenOn: "", visible: false, cover: false };
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
}

/** 管理预览可读自己的暂存图；顾客只能读本店当前已启用相册内的公开照片。 */
export async function readShopImage(shopId: string, photoId: string, request: Request, owner?: string): Promise<Response> {
  const dir = directoryFor(photoId);
  if (owner !== undefined) {
    requireOwnedShop(owner, shopId);
    const valid = withShopDb((db) => {
      ensurePhotoTable(db);
      return db.prepare("SELECT 1 FROM shop_photo_files WHERE id=? AND shop_id=?").get(photoId, shopId);
    });
    if (!valid) throw new ShopError(404, "照片不存在。");
  } else {
    const shop = getShop(shopId);
    const photo = shop?.photos.find((entry) => entry.id === photoId);
    if (!shop || shop.status !== "active" || !photo?.visible ||
        (photo.itemId !== null && !shop.items.some((item) => item.id === photo.itemId))) {
      throw new ShopError(404, "照片暂未开放。");
    }
  }
  const thumb = new URL(request.url).searchParams.get("size") === "thumb";
  const path = join(dir, thumb ? "thumb.webp" : "detail.webp");
  try {
    const info = await stat(path);
    return new Response(request.method === "HEAD" ? null : new Uint8Array(await readFile(path)), {
      headers: { "Content-Type": "image/webp", "Content-Length": String(info.size), "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" },
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new ShopError(404, "照片不存在。");
    throw error;
  }
}
