/** 商家配置的 SQLite 存储；同一版门店资料驱动经营管理、顾客选店和评价生成。 */
import { randomInt, randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { GENERAL_REVIEW_OPTIONS, INDUSTRY_REVIEW_TAGS } from "@/config/industry-facts";
import type { MerchantCategory, NfcCard } from "@/domain/a1/schema";
import {
  isShopAppOpen, publicShop, registerShopSchema, SHOP_CATEGORIES, shopConfigSchema,
  type ShopApp, type ShopConfig, type ShopFact,
} from "@/domain/shops";
import { RequestError as ShopError } from "@/server/request";
import { validateShopPhotoFiles } from "./photo-files";
export { publicShop };

interface ConfigRow { config: string }

/** 门店数据和图片与 A2 顾客个人素材分别持久保存。 */
export function shopDataRoot(): string {
  const root = resolve(/*turbopackIgnore: true*/ process.env.SHOP_DATA_DIR || ".shop-data");
  mkdirSync(root, { recursive: true, mode: 0o700 });
  return root;
}

/** 回滚本次配置、点位、媒体校验涉及的所有数据库修改。 */
function transaction<T>(db: DatabaseSync, run: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = run();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

const dimensionNames: Readonly<Record<string, string>> = {
  restaurant_wait_time: "等位", restaurant_noodle_texture: "口感", restaurant_broth_flavor: "汤底",
  restaurant_food_freshness: "食材", restaurant_scallion_aroma: "香味", restaurant_portion: "分量",
  restaurant_service: "服务", restaurant_environment: "环境", ktv_soundproofing: "隔音",
  ktv_audio_quality: "音响", ktv_song_library: "曲库", ktv_song_ordering: "点歌",
  ktv_cleanliness: "环境", ktv_service: "服务", ktv_price: "价格", hotel_checkin: "办理入住",
  hotel_room_cleanliness: "清洁", hotel_bed_comfort: "床品", hotel_soundproofing: "隔音",
  hotel_water_facility: "热水", hotel_breakfast: "早餐", hotel_service: "服务",
};

/** 旧版安装曾公开的内置卡号。签发新码时一并保留，避免已印二维码指向其他店铺。 */
const oldSampleCards = new Map([
  ["N8D2A1", "merchant_noodle"], ["K5V7B2", "merchant_ktv"], ["H9T3L4", "merchant_hotel"],
]);

/** 逐版升级门店关系表，已印制的实体卡号和历史访问保留不变。 */
function initializeShopSchema(db: DatabaseSync): void {
  if (Number(db.prepare("PRAGMA user_version").get()?.user_version) >= 2) return;
  db.exec("PRAGMA journal_mode=WAL");
  transaction(db, () => {
    const version = Number(db.prepare("PRAGMA user_version").get()?.user_version);
    if (version < 1) {
      db.exec(`CREATE TABLE IF NOT EXISTS shops (id TEXT PRIMARY KEY, owner TEXT, config TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS shops_owner ON shops(owner);
        CREATE TABLE IF NOT EXISTS shop_points (card TEXT PRIMARY KEY, shop_id TEXT NOT NULL REFERENCES shops(id),
          point TEXT NOT NULL, UNIQUE(shop_id,point));`);
      const archive = db.prepare(`UPDATE shops SET config=json_set(config, '$.status','paused', '$.enabledApps',json('[]'), '$.a2SamplePack',null,
          '$.version', json_extract(config,'$.version')+1)
        WHERE id=? AND owner IS NULL AND EXISTS(SELECT 1 FROM shop_points WHERE shop_id=shops.id AND card=?)`);
      for (const [card, shopId] of oldSampleCards) archive.run(shopId, card);
      db.exec(`UPDATE shops SET config=json_set(config, '$.enabledApps',
        json(CASE WHEN owner IS NOT NULL AND json_extract(config,'$.status') IN ('active','paused') THEN '["a1"]' ELSE '[]' END),
        '$.a2SamplePack', null, '$.version', json_extract(config,'$.version')+1) WHERE json_type(config,'$.enabledApps') IS NULL;`);
    }
    if (version < 2) {
      db.exec(`CREATE TABLE IF NOT EXISTS shop_storefront_entries (
        shop_id TEXT PRIMARY KEY REFERENCES shops(id), card TEXT NOT NULL UNIQUE REFERENCES shop_points(card));`);
      // 旧访问保持点位来源；线上入口在本版本之后才会产生。
      const visitColumns = db.prepare("PRAGMA table_info(store_visits)").all();
      if (visitColumns.length && !visitColumns.some(column => column.name === "source")) {
        db.exec("ALTER TABLE store_visits ADD COLUMN source TEXT NOT NULL DEFAULT 'point' CHECK(source IN ('point','store_link'))");
      }
      db.exec("PRAGMA user_version=2");
    }
  });
}

/** 每次打开短连接时检查版本；新库只创建表，升级在一个写事务中完成。 */
export function withShopDb<T>(run: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(join(shopDataRoot(), "shops.sqlite"));
  try {
    db.exec("PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON");
    initializeShopSchema(db);
    return run(db);
  } finally { db.close(); }
}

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

/** 检查经营创作的点位归属；应用本身仍需验证点位开放状态。 */
export function ownsShopCard(owner: string, card: string): boolean {
  return withShopDb(/** 仅核对真实关联，不读取其他主体配置。 */ (db): boolean => !!db.prepare(
    "SELECT 1 FROM shop_points p JOIN shops s ON s.id=p.shop_id WHERE s.owner=? AND p.card=?",
  ).get(owner, card.trim().toUpperCase()));
}

/** 仅列出已启用门店，移除私有照片及停用事实。经营内容库只列出本主体门店。 */
export function listPublicShops(app: ShopApp = "a1", owner?: string): ShopConfig[] {
  return withShopDb((db) => db.prepare(`SELECT config FROM shops WHERE owner IS NOT NULL
    AND (? IS NULL OR owner=?) AND json_extract(config,'$.status')='active' ORDER BY rowid DESC`)
    .all(owner ?? null, owner ?? null).map((row) => readRow(row)!).filter(shop => isShopAppOpen(shop, app)).map(publicShop));
}

/** 未指定范围时读取本经营主体全部门店；空授权列表始终返回空。 */
export function listOwnedShops(owner: string, shopIds?: readonly string[] | null): ShopConfig[] {
  return withShopDb((db) => db.prepare(`SELECT config FROM shops WHERE owner=?
      AND (? IS NULL OR id IN (SELECT value FROM json_each(?))) ORDER BY rowid DESC`)
    .all(owner, shopIds ? 1 : null, JSON.stringify(shopIds ?? [])).map((row) => readRow(row)!));
}

/** 经营主体共用的内容未分店，只有覆盖所有现有门店的店员才可接触。 */
export function coversAllOwnedShops(owner: string, shopIds: readonly string[]): boolean {
  if (!shopIds.length) return false;
  return withShopDb(db => {
    const row = db.prepare(`SELECT count(*) AS total, sum(id NOT IN (SELECT value FROM json_each(?))) AS missing
      FROM shops WHERE owner=?`).get(JSON.stringify(shopIds), owner);
    return Boolean(row?.total) && row?.missing === 0;
  });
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
    if (!oldSampleCards.has(code) && !db.prepare("SELECT card FROM shop_points WHERE card=?").get(code)) {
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

/** 现有行业事实用作新店初始选项，经营者可按需增删和调整。 */
function initialFacts(category: MerchantCategory): ShopFact[] {
  if (category === "internet_cafe") {
    return [
      { id: "cafe_seat_comfort", dimension: "座椅", label: "椅背支撑舒服", enabled: true },
      { id: "cafe_seat_space", dimension: "座位", label: "座位空间宽敞", enabled: true },
      { id: "cafe_screen_glare", dimension: "屏幕", label: "屏幕有些反光", enabled: false },
      { id: "cafe_desk_depth", dimension: "桌面深度", label: "桌面有点挤", enabled: false },
    ].map((fact) => ({ ...fact, itemId: null }));
  }
  return INDUSTRY_REVIEW_TAGS.filter((tag) => tag.category === category).map((tag) => ({
    id: tag.id, dimension: dimensionNames[tag.id] ?? tag.canonicalLabel, label: tag.canonicalLabel,
    enabled: GENERAL_REVIEW_OPTIONS.some((option) => option.tagId === tag.id), itemId: null,
  }));
}

/** 注册门店时配好行业选项和一个通用入口，草稿尚未公开。 */
export function createShop(owner: string, input: unknown): ShopConfig {
  const { name, category } = registerShopSchema.parse(input);
  return withShopDb((db) => transaction(db, () => {
    const id = randomUUID();
    const shop: ShopConfig = {
      merchant: { id, name, category, categoryLabel: SHOP_CATEGORIES[category], address: "", description: "", businessHours: "", reviewTargets: [] },
      status: "draft", enabledApps: [], a2SamplePack: null, version: 1, items: [], cards: [], facts: initialFacts(category), photos: [],
    };
    const insert = db.prepare("INSERT INTO shops(id,owner,config) VALUES(?,?,?)");
    insert.run(id, owner, JSON.stringify(shop));
    const pointId = randomUUID();
    shop.cards.push({ merchantId: id, pointId, cardId: allocateCard(db, id, pointId), pointType: "entrance", pointLabel: "门店入口" });
    db.prepare("UPDATE shops SET config=? WHERE id=?").run(JSON.stringify(shop), id);
    return shop;
  }));
}

function unique(values: string[], message: string): void {
  if (new Set(values).size !== values.length) throw new ShopError(422, message);
}

function checkTargets(shop: ShopConfig): void {
  unique(shop.merchant.reviewTargets.map((t) => t.platform), "同一评价平台只能配置一次。");
  for (const target of shop.merchant.reviewTargets) {
    const url = new URL(target.webUrl);
    const domain = target.platform === "dianping" ? "dianping.com" : "meituan.com";
    if (url.protocol !== "https:" || (url.hostname !== domain && !url.hostname.endsWith("." + domain)) ||
        url.username || url.password || (target.appUrl && target.appUrl !== (target.platform === "dianping" ? "dianping://" : "imeituan://"))) {
      throw new ShopError(422, "请填写对应评价平台的 HTTPS 门店链接。");
    }
  }
}

function checkReferences(shop: ShopConfig): void {
  const itemIds = new Set(shop.items.map((item) => item.id));
  unique(shop.items.map((item) => item.id), "评价对象标识重复。");
  unique(shop.cards.map((card) => card.pointId), "入口点位标识重复。");
  unique(shop.facts.map((fact) => JSON.stringify([fact.itemId, fact.id])), "同一范围内的事实标识重复。");
  unique(shop.facts.map((fact) => JSON.stringify([fact.itemId, fact.label])), "同一范围内的事实文案重复。");
  unique(shop.photos.map((photo) => photo.id), "同一张照片只能放置一次。");
  if ([...shop.items, ...shop.cards].some((record) => record.merchantId !== shop.merchant.id)) {
    throw new ShopError(422, "对象或点位不属于当前门店。");
  }
  if ([...shop.photos, ...shop.facts].some((record) => record.itemId !== null && !itemIds.has(record.itemId))) {
    throw new ShopError(422, "图片或事实关联了不存在的评价对象。");
  }
  if (shop.photos.filter((photo) => photo.cover).length > 1 || shop.photos.some((photo) =>
    (photo.cover && (!photo.visible || photo.itemId !== null)) || (photo.itemId !== null) !== (photo.category === "item"))) {
    throw new ShopError(422, "请检查照片归属，门店封面必须是公开的门店照片。");
  }
  if (shop.status === "active" && shop.enabledApps.length && !shop.cards.length) {
    throw new ShopError(422, "开通顾客应用前，请至少保留一个入口。");
  }
  if (isShopAppOpen(shop, "a1") && !shop.facts.some(fact => fact.enabled && fact.itemId === null)) {
    throw new ShopError(422, "启用到店评价前，请启用一个门店通用事实。");
  }
  checkTargets(shop);
}

/** 核验版本、全部归属和真实照片文件后一次提交；未保存配置不会影响已公开门店。 */
export function saveShop(owner: string, id: string, input: unknown): ShopConfig {
  const next = shopConfigSchema.parse(input);
  return withShopDb((db) => transaction(db, () => {
    const prev = owned(db, owner, id);
    if (next.merchant.id !== id || next.merchant.category !== prev.merchant.category) throw new ShopError(422, "门店标识与登记业态不可更换。");
    if (next.version !== prev.version) throw new ShopError(409, "门店资料已更新，请重新载入后再保存。");
    // 线上入口由服务端维护；管理配置不得伪造、接管或覆盖其卡号与点位。
    const storefront = readStorefrontCard(db, id);
    if (next.cards.some(card => card.pointType === "online" ||
        (storefront && (card.pointId === storefront.pointId || card.cardId === storefront.cardId)))) {
      throw new ShopError(422, "线上门店入口由系统维护，不能修改。");
    }
    // 旧版保存请求省略地图字段时，保留当前入口。显式 null 才移除。
    if (next.merchant.mapPin === undefined && prev.merchant.mapPin !== undefined) next.merchant.mapPin = prev.merchant.mapPin;
    // 旧客户端保存其他字段时可能省略取景。按原照片保留，重置时显式提交完整展示。
    const views = new Map(prev.photos.map(photo => [photo.id, photo.coverView]));
    for (const photo of next.photos) {
      const view = views.get(photo.id);
      if (view && photo.itemId === null && !photo.coverView) photo.coverView = view;
    }
    checkReferences(next);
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
