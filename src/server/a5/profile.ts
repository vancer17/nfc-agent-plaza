/** 碰卡店长的工作台资料与顾客投影。通过门店库事务发布，草稿与公开版本分开存放。 */
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { profileSchema, type A5Profile, type A5Settings, type A5Store } from "@/domain/a5/types";
import { catalogItemTypeLabel } from "@/domain/catalog-items";
import { selectItemCover, type ShopConfig } from "@/domain/shops";
import { RequestError } from "@/server/request";
import { transaction, withShopDb } from "@/server/shops/database";

/** 发布与停用同时校验门店和接待资料版本，避免管理员用旧表单重新公开已撤下资料。 */
export const versions = z.object({
  revision: z.number().int().nonnegative(), shopVersion: z.number().int().positive(),
}).strict();

/** 保存草稿保留历史发布版本，勾选发布时替换公开内容。 */
export const saveSettingsSchema = versions.extend({ profile: profileSchema, publish: z.boolean() });

/** 经营端写入操作。只有版本信息表示撤下公开版本。 */
type Update = z.infer<typeof versions> | z.infer<typeof saveSettingsSchema>;

/** 与门店共用一个数据库和事务，确保顾客读不到发布到一半的配置。 */
export function withManagerDb<T>(run: (db: DatabaseSync) => T): T {
  return withShopDb(/** 沿用门店独立应用的幂等建表机制。 */ (db): T => {
    db.exec(`CREATE TABLE IF NOT EXISTS a5_profiles(
      shop_id TEXT PRIMARY KEY REFERENCES shops(id), revision INTEGER NOT NULL,
      draft TEXT NOT NULL, published TEXT, release INTEGER NOT NULL
    )`);
    return transaction(db, () => run(db));
  });
}

/** 预览与编辑在同一个事务内按经营归属取门店，拒绝旧店及跨账号引用。 */
export function managedShop(db: DatabaseSync, owner: string, shopId: string): ShopConfig {
  const row = db.prepare("SELECT config FROM shops WHERE id=? AND owner=?").get(shopId, owner);
  if (!row) throw new RequestError(404, "找不到可管理的门店。");
  return JSON.parse(String(row.config));
}

/** 仅保留当前门店仍存在的项目及点位，移除的资料即使草稿尚未重存也不能公开。 */
function attached(shop: ShopConfig, profile: A5Profile): A5Profile {
  const ids = new Set(shop.items.map(/** 当前项目归属。 */ item => item.id));
  const points = new Set(shop.cards.map(/** 当前点位归属。 */ card => card.pointId));
  return {
    ...profile,
    items: profile.items.filter(/** 剔除失效项目。 */ item => ids.has(item.id)),
    points: profile.points.filter(/** 剔除失效点位。 */ point => points.has(point.pointId)),
  };
}

/** 未编辑的店铺默认没有顾客可见字段，经营者需主动确认。 */
function settings(db: DatabaseSync, shop: ShopConfig): A5Settings {
  const row = db.prepare("SELECT revision,draft,published IS NOT NULL AS released, draft IS NOT published AS changed FROM a5_profiles WHERE shop_id=?")
    .get(shop.merchant.id);
  return {
    revision: Number(row?.revision ?? 0), shopVersion: shop.version,
    hasChanges: !!row?.changed, published: !!row?.released && shop.enabledApps.includes("a5"),
    profile: row ? attached(shop, profileSchema.parse(JSON.parse(String(row.draft)))) : {
      introduction: "", guidance: "", showAddress: false, showHours: false, allowSelection: true,
      faqs: [], items: [], points: [],
    },
  };
}

/** 返回当前经营者的可编辑草稿与发布状态。 */
export function readSettings(owner: string, shopId: string): A5Settings {
  return withManagerDb(/** 同一视图读取版本。 */ db => settings(db, managedShop(db, owner, shopId)));
}

/** 防止引用其他店铺的项目或点位，保障每一条报价可以唯一追溯到项目。 */
export function validateProfile(shop: ShopConfig, profile: A5Profile): void {
  const valid = attached(shop, profile);
  if (new Set(valid.items.map(/** 按项目去重。 */ item => item.id)).size !== profile.items.length ||
      new Set(valid.points.map(/** 按点位去重。 */ point => point.pointId)).size !== profile.points.length) {
    throw new RequestError(422, "项目或点位重复、已移除或不属于当前门店，请重新核对。");
  }
}

/** 接待至少有一项全店可用的事实，点位补充说明不能成为唯一资料。 */
function hasInformation(shop: ShopConfig, profile: A5Profile): boolean {
  return !!(profile.introduction || profile.guidance || profile.faqs.length || profile.items.length ||
    (profile.showAddress && shop.merchant.address) || (profile.showHours && shop.merchant.businessHours));
}

/** 应用开关与公开内容一次生效，商家其他资料只读，不变更门店状态。 */
export function updateSettings(owner: string, shopId: string, change: Update): A5Settings {
  return withManagerDb(/** 校验后只更新 A5 及门店开关版本。 */ (db): A5Settings => {
    const shop = managedShop(db, owner, shopId);
    const current = settings(db, shop);
    if (current.revision !== change.revision || shop.version !== change.shopVersion) {
      throw new RequestError(409, "门店或接待资料已更新，请重新载入后核对。");
    }
    const profile = "profile" in change ? change.profile : current.profile;
    validateProfile(shop, profile);
    const publishing = "publish" in change && change.publish;
    const removing = !("publish" in change);
    if (publishing) {
      if (shop.status !== "active" || !shop.cards.length) throw new RequestError(422, "请先发布门店并保留至少一个入口。");
      if (!hasInformation(shop, profile)) throw new RequestError(422, "请先提供门店说明、公开信息、常见问题或项目。");
    }
    const revision = current.revision + 1;
    const data = JSON.stringify(profile);
    db.prepare(`INSERT INTO a5_profiles(shop_id,revision,draft,published,release) VALUES(?,?,?,?,?)
      ON CONFLICT(shop_id) DO UPDATE SET revision=excluded.revision,draft=excluded.draft,
        published=CASE WHEN ? THEN excluded.published ELSE published END,
        release=CASE WHEN ? THEN excluded.release ELSE release END`)
      .run(shopId, revision, data, publishing ? data : null, revision, Number(publishing || removing), Number(publishing || removing));
    if ((publishing || removing) && shop.enabledApps.includes("a5") !== publishing) {
      if (publishing) shop.enabledApps.push("a5");
      else shop.enabledApps = shop.enabledApps.filter(/** 保留其他应用。 */ app => app !== "a5");
      shop.version++;
      db.prepare("UPDATE shops SET config=? WHERE id=? AND owner=?").run(JSON.stringify(shop), shopId, owner);
    }
    return settings(db, shop);
  });
}

/** 顾客只读取已发布内容。草稿变更不使正在进行的通话失效。 */
export function releasedProfile(db: DatabaseSync, shop: ShopConfig): { profile: A5Profile; release: number } {
  const row = db.prepare("SELECT published,release FROM a5_profiles WHERE shop_id=?").get(shop.merchant.id);
  if (!row?.published) throw new RequestError(409, "本店暂未开放店长接待。");
  const profile = attached(shop, profileSchema.parse(JSON.parse(String(row.published))));
  if (!hasInformation(shop, profile)) throw new RequestError(409, "门店正在更新接待资料。");
  return { profile, release: Number(row.release) };
}

/** 单一公开投影，顾客与模型都只能看到商家已确认的字段。本店其他点位、内部标签及项目原描述不进入投影。 */
export function projectStore(shop: ShopConfig, pointId: string, profile: A5Profile, preview: boolean): A5Store {
  const point = shop.cards.find(/** 当前实体或线上点位。 */ entry => entry.pointId === pointId);
  if (!point && !(preview && !pointId)) throw new RequestError(409, "入口已更新，请重新进入。");
  const { id: shopId, name, address, businessHours } = shop.merchant;
  const items = new Map(shop.items.map(/** 仅从当前店的项目中匹配。 */ item => [item.id, item]));
  return {
    shopId, name, address: profile.showAddress ? address : "", hours: profile.showHours ? businessHours : "",
    pointLabel: point?.pointLabel ?? "线上门店",
    pointDetail: profile.points.find(/** 只公开当前点位的说明。 */ info => info.pointId === pointId)?.detail ?? "",
    introduction: profile.introduction, guidance: profile.guidance, faqs: profile.faqs,
    allowSelection: profile.allowSelection && !!profile.items.length,
    items: profile.items.map(/** 项目名称与照片遵循本店现有可见性，价格仅取发布版本。 */ info => {
      const item = items.get(info.id);
      if (!item) throw new RequestError(409, "门店项目已更新。");
      const image = selectItemCover(shop.photos, item);
      const base = preview ? `/api/merchant/shops/${shopId}/photos` : `/api/shop-photos/${shopId}`;
      return {
        ...info, name: item.name, typeLabel: catalogItemTypeLabel(item),
        imageUrl: image ? `${base}/${encodeURIComponent(image.id)}?size=thumb` : undefined,
      };
    }),
  };
}
