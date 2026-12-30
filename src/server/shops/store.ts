/** 商家配置的 SQLite 存储；同一版门店资料驱动经营管理、顾客选店和评价生成。 */
import { initializeNewShopReplyPreferences } from "@/server/b2/preferences";
import { randomInt, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { getServerRuntimeConfig } from "@/config/runtime";
import { transaction, withShopDb } from "./database";
export { shopDataRoot, withShopDb } from "./database";
import type { CatalogItem, NfcCard } from "@/domain/a1/schema";
import {
  isShopAppOpen, publicShop, registerShopSchema, reviewTargetIssue, SHOP_CATEGORIES, shopConfigSchema,
  type CoverView, type ShopApp, type ShopConfig, type ShopPhoto,
} from "@/domain/shops";
import { ShopError } from "./http";
import { validateShopPhotoFiles } from "./photo-files";
export { publicShop };

interface ConfigRow { config: string }

function readRow(row: unknown): ShopConfig | null {
  return row ? JSON.parse((row as ConfigRow).config) as ShopConfig : null;
}

/** 返回完整的店铺配置，仅供服务端管理、顾客可见性检查和数据归属使用。 */
export function getShop(id: string): ShopConfig | null {
  return withShopDb((db) => readRow(db.prepare("SELECT config FROM shops WHERE id=?").get(id)));
}

/** 只读已登记门店，用于公开状态判断与分享信息；不签发线上入口。 */
export function getStorefrontShop(shopId: string): ShopConfig | null {
  return withShopDb(db => readRow(db.prepare("SELECT config FROM shops WHERE id=? AND owner IS NOT NULL").get(shopId)));
}

/** 历史卡号不会分配给另一点位，停用门店仍可被识别，删除点位后返回空。 */
export function getShopByCard(cardId: string): ShopConfig | null {
  return withShopDb(db => findShopByCard(db, cardId));
}

/** 可以在反馈写事务内读取同一版本的门店与点位。 */
export function findShopByCard(db: DatabaseSync, cardId: string): ShopConfig | null {
  const code = cardId.toUpperCase();
  const row = db.prepare(`SELECT s.config,p.point,e.card AS online_card FROM shops s
    JOIN shop_points p ON s.id=p.shop_id
    LEFT JOIN shop_storefront_entries e ON e.shop_id=s.id AND e.card=p.card
    WHERE p.card=? AND s.owner IS NOT NULL`).get(code);
  const shop = readRow(row);
  if (!shop) return null;
  if (row?.online_card) {
    const card = onlineCard(shop.merchant.id, String(row.point), code);
    return { ...shop, cards: [...shop.cards, card] };
  }
  return shop.cards.some(card => card.cardId === code) ? shop : null;
}

/** 仅列出已启用门店并移除私有照片及停用事实。 */
export function listPublicShops(app: ShopApp = "a1"): ShopConfig[] {
  return withShopDb((db) => db.prepare("SELECT config FROM shops WHERE owner IS NOT NULL AND json_extract(config,'$.status')='active' ORDER BY rowid DESC")
    .all().map((row) => readRow(row)!).filter(shop => isShopAppOpen(shop, app)).map(publicShop));
}

/** 当前经营者可管理的门店；旧公共卡不会被任意设备认领。 */
export function listOwnedShops(owner: string): ShopConfig[] {
  return withShopDb((db) => db.prepare("SELECT config FROM shops WHERE owner=? ORDER BY rowid DESC")
    .all(owner).map((row) => readRow(row)!));
}

function owned(db: DatabaseSync, owner: string, id: string): ShopConfig {
  const shop = readRow(db.prepare("SELECT config FROM shops WHERE id=? AND owner=?").get(id, owner));
  if (!shop) throw new ShopError(404, "找不到可管理的门店。");
  return shop;
}

/** 验证调用者是当前门店经营者，可供门店照片与反馈管理接口共同使用。 */
export function requireOwnedShop(owner: string, id: string): ShopConfig {
  return withShopDb((db) => owned(db, owner, id));
}

/** 生成唯一六位入口码并永久绑定到本店点位。调用方必须已取得写锁。 */
function allocateCard(db: DatabaseSync, shopId: string, pointId: string): string {
  const existing = db.prepare("SELECT card FROM shop_points WHERE shop_id=? AND point=?").get(shopId, pointId);
  if (existing) return String(existing.card);
  const alphabet = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
  for (;;) {
    const code = Array.from({ length: 6 }, () => alphabet[randomInt(alphabet.length)]).join("");
    if (!db.prepare("SELECT card FROM shop_points WHERE card=?").get(code)) {
      db.prepare("INSERT INTO shop_points(card,shop_id,point) VALUES(?,?,?)").run(code, shopId, pointId);
      return code;
    }
  }
}

/** 线上入口不进入日常可编辑配置，只在顾客入口解析结果中补入。 */
function onlineCard(shopId: string, pointId: string, cardId: string): NfcCard {
  return { merchantId: shopId, pointId, cardId, pointType: "online", pointLabel: "线上门店" };
}

function readStorefrontCard(db: DatabaseSync, shopId: string): NfcCard | null {
  const entry = db.prepare(`SELECT e.card,p.point FROM shop_storefront_entries e
    JOIN shop_points p ON p.card=e.card AND p.shop_id=e.shop_id WHERE e.shop_id=?`).get(shopId);
  return entry ? onlineCard(shopId, String(entry.point), String(entry.card)) : null;
}

/** 持久的门店级入口；公开状态由调用页面检查，创建入口不会改动门店版本。 */
export function getShopStorefrontEntry(shopId: string): { shop: ShopConfig; card: NfcCard } | null {
  return withShopDb(db => {
    const shop = readRow(db.prepare("SELECT config FROM shops WHERE id=? AND owner IS NOT NULL").get(shopId));
    if (!shop) return null;
    const existing = readStorefrontCard(db, shopId);
    const card = existing ?? transaction(db, () => {
      const current = readStorefrontCard(db, shopId);
      if (current) return current;
      const pointId = randomUUID();
      const cardId = allocateCard(db, shopId, pointId);
      db.prepare("INSERT INTO shop_storefront_entries(shop_id,card) VALUES(?,?)").run(shopId, cardId);
      return onlineCard(shopId, pointId, cardId);
    });
    return { shop: { ...shop, cards: [...shop.cards, card] }, card };
  });
}

/** 首店与边缘站点的绑定须和建店共用写事务。标记独立保留，删店后不可重新认领。 */
function allocateShopId(db: DatabaseSync): string {
  const { bindFirstShop, siteShopId } = getServerRuntimeConfig().monitor;
  if (!bindFirstShop || !siteShopId || !z.uuid().safeParse(siteShopId).success) return randomUUID();
  db.exec(`CREATE TABLE IF NOT EXISTS monitor_first_shop (
    singleton INTEGER PRIMARY KEY CHECK(singleton=1), shop_id TEXT NOT NULL)`);
  const claimed = db.prepare(`INSERT INTO monitor_first_shop(singleton,shop_id)
    SELECT 1,? WHERE NOT EXISTS(SELECT 1 FROM shops)
    ON CONFLICT(singleton) DO NOTHING`).run(siteShopId);
  return claimed.changes === 1 ? siteShopId : randomUUID();
}

/** 注册门店时只建立通用空配置和一个入口，项目与维度由经营者配置。 */
export function createShop(owner: string, input: unknown): ShopConfig {
  const { name, category } = registerShopSchema.parse(input);
  return withShopDb((db) => transaction(db, () => {
    const id = allocateShopId(db);
    const shop: ShopConfig = {
      merchant: { id, name, category, categoryLabel: SHOP_CATEGORIES[category], address: "", description: "", businessHours: "", reviewTargets: [] },
      status: "draft", enabledApps: [], a2SamplePack: null, version: 1, items: [], cards: [], facts: [], photos: [],
    };
    const insert = db.prepare("INSERT INTO shops(id,owner,config) VALUES(?,?,?)");
    insert.run(id, owner, JSON.stringify(shop));
    initializeNewShopReplyPreferences(db, owner, id);
    const pointId = randomUUID();
    shop.cards.push({ merchantId: id, pointId, cardId: allocateCard(db, id, pointId), pointType: "entrance", pointLabel: "门店入口" });
    db.prepare("UPDATE shops SET config=? WHERE id=?").run(JSON.stringify(shop), id);
    return shop;
  }));
}

function unique(values: string[], message: string): void {
  if (new Set(values).size !== values.length) throw new ShopError(422, message);
}

/** 保存前核验平台唯一性及编辑抽屉共用的跳转地址约束。 */
function checkTargets(shop: ShopConfig): void {
  unique(shop.merchant.reviewTargets.map(/** 核对配置平台。 */ t => t.platform), "同一评价平台只能配置一次。");
  unique(shop.merchant.reviewTargets.map(/** 核对平台记录。 */ t => t.id), "评价平台配置标识不能重复。");
  for (const target of shop.merchant.reviewTargets) {
    const issue = reviewTargetIssue(target);
    if (issue) throw new ShopError(422, issue.message);
    if (target.needsConfirmation || (target.poiId && !target.verifiedAt)) throw new ShopError(422, "请核对评价平台分店后再保存。");
  }
}

/** 旧客户端只识别网页和应用地址。未修改的入口保留核对信息，切换网页时不再沿用旧分店。 */
function reconcileReviewTargets(prev: ShopConfig, next: ShopConfig): void {
  for (const target of next.merchant.reviewTargets) {
    if (target.poiId || target.reviewAppUrl || target.targetType || target.verifiedAt) continue;
    const old = prev.merchant.reviewTargets.find(item => item.id === target.id && item.platform === target.platform);
    if (!old?.poiId || (target.appUrl && old.appUrl !== target.appUrl)) continue;
    if (old.webUrl === target.webUrl) Object.assign(target, old, { displayName: target.displayName });
    else delete target.appUrl;
  }
}

function checkReferences(shop: ShopConfig): void {
  const itemIds = new Set(shop.items.map((item) => item.id));
  unique(shop.items.map((item) => item.id), "评价项目标识重复。");
  unique(shop.cards.map((card) => card.pointId), "入口点位标识重复。");
  unique(shop.facts.map((fact) => JSON.stringify([fact.itemId, fact.id])), "同一范围内的事实标识重复。");
  unique(shop.facts.map((fact) => JSON.stringify([fact.itemId, fact.label])), "同一范围内的事实文案重复。");
  unique(shop.photos.map((photo) => photo.id), "同一张照片只能放置一次。");
  if ([...shop.items, ...shop.cards].some((record) => record.merchantId !== shop.merchant.id)) {
    throw new ShopError(422, "评价项目或点位不属于当前门店。");
  }
  if ([...shop.photos, ...shop.facts].some((record) => record.itemId !== null && !itemIds.has(record.itemId))) {
    throw new ShopError(422, "图片或评价项关联了不存在的评价项目。");
  }
  if (shop.photos.filter((photo) => photo.cover).length > 1 || shop.photos.some((photo) =>
    (photo.cover && (!photo.visible || photo.itemId !== null)) || (photo.itemId !== null) !== (photo.category === "item"))) {
    throw new ShopError(422, "请检查照片归属，门店封面必须是公开的门店照片。");
  }
  if (shop.status === "active" && shop.enabledApps.length && !shop.cards.length) {
    throw new ShopError(422, "开通顾客应用前，请至少保留一个入口。");
  }
  checkTargets(shop);
}

/** 恢复旧版草稿省略的取景和项目资料，并核验显式指定的主图属于本项目且对顾客可见。 */
function reconcileCatalogSettings(prev: ShopConfig, next: ShopConfig): void {
  const views = new Map<string, CoverView>();
  for (const photo of prev.photos) if (photo.coverView) views.set(photo.id, photo.coverView);
  const photos = new Map<string, ShopPhoto>();
  for (const photo of next.photos) {
    // 取景跟随照片编号；重置时显式提交完整展示。
    const view = views.get(photo.id);
    if (view && !photo.coverView) photo.coverView = view;
    photos.set(photo.id, photo);
  }

  const previous = new Map<string, CatalogItem>();
  for (const item of prev.items) previous.set(item.id, item);
  for (const item of next.items) {
    const before = previous.get(item.id);
    // 旧版整店草稿尚无公开资料字段。显式提交空介绍或暂不标价时才清除原值。
    if (item.publicDescription === undefined && before?.publicDescription !== undefined) item.publicDescription = before.publicDescription;
    if (item.price === undefined && before?.price !== undefined) item.price = before.price;
    const old = before?.mainPhotoId;
    const omitted = item.mainPhotoId === undefined;
    if (omitted && old !== undefined) item.mainPhotoId = old;
    if (item.mainPhotoId == null) continue;
    const photo = photos.get(item.mainPhotoId);
    if (photo?.visible && photo.itemId === item.id) continue;
    // 隐藏或删除原主图后切回自动选择，重新公开时也不抢回主图。新指定的无效引用必须拒绝。
    if (omitted || (item.mainPhotoId === old && (!photo || photo.itemId === item.id))) {
      item.mainPhotoId = null;
      continue;
    }
    throw new ShopError(422, "项目主图必须是该项目中对顾客展示的照片。");
  }
}

/** 核验版本、全部归属和真实照片文件后一次提交；未保存配置不会影响已公开门店。 */
export function saveShop(owner: string, id: string, input: unknown): ShopConfig {
  const next = shopConfigSchema.parse(input);
  return withShopDb((db) => transaction(db, () => {
    const prev = owned(db, owner, id);
    if (next.merchant.id !== id || next.merchant.category !== prev.merchant.category) throw new ShopError(422, "门店标识与登记业态不可更换。");
    if (next.version !== prev.version) throw new ShopError(409, "门店资料已更新，请重新载入后再保存。");
    // 接待资料与店长开关只能同事务发布，旧客户端也不能通过整店保存意外关闭接待。
    if (next.enabledApps.includes("a5") !== prev.enabledApps.includes("a5")) {
      throw new ShopError(422, "请在碰卡 AI 店长中发布或暂停接待。");
    }
    // 线上入口由服务端维护；管理配置不得伪造、接管或覆盖其卡号与点位。
    const storefront = readStorefrontCard(db, id);
    if (next.cards.some(card => card.pointType === "online" ||
        (storefront && (card.pointId === storefront.pointId || card.cardId === storefront.cardId)))) {
      throw new ShopError(422, "线上门店入口由系统维护，不能修改。");
    }
    // 旧版保存请求省略地图字段时，保留当前入口。显式 null 才移除。
    if (next.merchant.mapPin === undefined && prev.merchant.mapPin !== undefined) next.merchant.mapPin = prev.merchant.mapPin;
    reconcileReviewTargets(prev, next);
    checkReferences(next);
    reconcileCatalogSettings(prev, next);
    validateShopPhotoFiles(db, id, next.photos);
    next.merchant.categoryLabel = prev.merchant.categoryLabel;
    for (const card of next.cards) {
      const code = allocateCard(db, id, card.pointId);
      if (card.cardId && card.cardId !== code) throw new ShopError(422, "点位和入口码不匹配。");
      card.cardId = code;
    }
    next.version++;
    db.prepare("UPDATE shops SET config=? WHERE id=? AND owner=?").run(JSON.stringify(next), id, owner);
    return next;
  }));
}
