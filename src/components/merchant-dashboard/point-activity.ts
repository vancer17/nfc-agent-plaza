/** 点位访问次数与累计开卡归因。已移除点位沿用统计记录里的名称。 */
import { pointTypeLabel, type ShopConfig } from "@/domain/shops";
import type { StoreVisit } from "@/server/shops/activity";
import type { MemberRecord } from "@/server/a3/members";

type MemberSource = Pick<MemberRecord, "shopId" | "cardId" | "pointLabel"> & { source?: "store_link" | "point" };
interface PointRow {
  id: string;
  label: string;
  shopId: string;
  shop: string;
  removed: boolean;
  type: string;
  count: number;
  members: number;
}

/** 按入口码合并门店、访问、开卡信息，现有点位类型沿用门店管理的展示规则。 */
export function pointActivity(shops: ShopConfig[], visits: StoreVisit[], cards: MemberSource[]): PointRow[] {
  const names = new Map(shops.map(shop => [shop.merchant.id, shop.merchant.name]));
  const rows = new Map<string, PointRow>();
  for (const { merchant, cards } of shops) {
    for (const point of cards) {
      rows.set(point.cardId, { id: point.cardId, label: point.pointLabel, shopId: merchant.id, shop: merchant.name,
        removed: false, type: pointTypeLabel(point.pointType), count: 0, members: 0 });
    }
  }
  function sourceRow(source: MemberSource) {
    const existing = rows.get(source.cardId);
    if (existing) return existing;
    const shopName = names.get(source.shopId);
    if (!shopName) return undefined;
    const online = source.source === "store_link";
    const archived = { id: source.cardId, label: source.pointLabel, shopId: source.shopId, shop: shopName,
      removed: !online, type: online ? "线上门店入口" : "未记录", count: 0, members: 0 };
    rows.set(source.cardId, archived);
    return archived;
  }
  for (const visit of visits) {
    const row = sourceRow(visit);
    if (row) row.count += visit.count;
  }
  for (const card of cards) {
    const row = sourceRow(card);
    if (row) row.members++;
  }
  return [...rows.values()];
}
