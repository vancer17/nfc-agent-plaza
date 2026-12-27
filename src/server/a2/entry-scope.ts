/** 私人作品按门店恢复，记录的原始点位仍永久保留。 */
import { isShopAppOpen } from "@/domain/shops";
import { RequestError as A2Error } from "@/server/request";
import { getShopByCard, getShopStorefrontEntry, getStorefrontShop, withShopDb } from "@/server/shops/store";

/** 顾客入口沿用公开点位校验。经营内容只能关联当前账号下的点位。 */
export function requireContentCard(cardId: string, merchantOwner?: string): void {
  if (merchantOwner === undefined) return;
  const owned = withShopDb(db => db.prepare(`SELECT 1 FROM shop_points p JOIN shops s ON s.id=p.shop_id
    WHERE p.card=? AND s.owner=?`).get(cardId.trim().toUpperCase(), merchantOwner));
  if (!owned) throw new A2Error(404, "找不到当前账号的创作点位。");
}

export function historicalCardShopId(cardId: string): string | null {
  return withShopDb(db => {
    const row = db.prepare(`SELECT p.shop_id FROM shop_points p JOIN shops s ON s.id=p.shop_id
      WHERE p.card=? AND s.owner IS NOT NULL`).get(cardId.toUpperCase());
    return row ? String(row.shop_id) : null;
  });
}

export function historicalStoreCards(shopId: string): string[] {
  return withShopDb(db => db.prepare(`SELECT p.card FROM shop_points p JOIN shops s ON s.id=p.shop_id
    WHERE p.shop_id=? AND s.owner IS NOT NULL`).all(shopId).map(row => String(row.card)));
}

/** 新的访问/创作仍必须从本店当前已开放的入口进入。 */
export function currentA2Entry(cardId: string) {
  const code = cardId.trim().toUpperCase();
  const shop = getShopByCard(code);
  if (!shop || !isShopAppOpen(shop, "a2")) throw new A2Error(404, "该点位暂未开放碰卡出片。");
  return { cardId: code, shop };
}

/** 已验证拥有者的旧记录可由本店另一入口恢复；删除点位不撤销本店作品归属。 */
export function recordA2Entry(sourceCard: string, requestedCard: string | null = null,
  missing = "找不到当前门店的作品。") {
  if (requestedCard !== null) {
    const entry = currentA2Entry(requestedCard);
    if (historicalCardShopId(sourceCard) !== entry.shop.merchant.id) throw new A2Error(404, missing);
    return entry;
  }
  if (getShopByCard(sourceCard)) return currentA2Entry(sourceCard);
  const shopId = historicalCardShopId(sourceCard);
  const shop = shopId ? getStorefrontShop(shopId) : null;
  if (!shop || !isShopAppOpen(shop, "a2")) throw new A2Error(404, "该点位暂未开放碰卡出片。");
  const entry = getShopStorefrontEntry(shop.merchant.id)!;
  return { cardId: entry.card.cardId, shop: entry.shop };
}
