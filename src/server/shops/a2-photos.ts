/** 碰卡出片单独核验门店授权。相册展示不授予生成模型使用权。 */
import { join } from "node:path";
import { isShopAppOpen, type ShopPhoto } from "@/domain/shops";
import { RequestError } from "@/server/request";
import { getShopByCard, shopDataRoot } from "./store";

/** 获取当前点位已被经营者选用于出片的照片，保留门店排序。 */
export function getA2ShopPhotos(cardId: string): ShopPhoto[] {
  const shop = getShopByCard(cardId);
  if (!shop || !isShopAppOpen(shop, "a2")) throw new RequestError(404, "本点位暂未开放碰卡出片。");
  return shop.photos.filter(photo => photo.a2Enabled === true);
}

/** 每次获取文件前复查门店归属和当前用途授权。 */
export function getA2ShopPhotoPath(cardId: string, photoId: string, thumb = false): string {
  if (!/^photo_[a-f0-9-]{36}$/u.test(photoId) || !getA2ShopPhotos(cardId).some(photo => photo.id === photoId)) {
    throw new RequestError(404, "门店已移除该出片素材。");
  }
  return join(shopDataRoot(), "photos", photoId, thumb ? "thumb.webp" : "detail.webp");
}
