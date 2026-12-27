/** 门店入口访问与已确认反馈。通过匿名访问号幂等写入，保存当时的显示名称。 */
import { enqueueB2Draft } from "@/server/b2/queue";
import type { A1Progress } from "@/domain/a1/task";
import { initializeA1Funnel, recordA1Progress } from "./a1-funnel";
import type { DatabaseSync } from "node:sqlite";
import { feedbackKind, type FeedbackKind } from "@/domain/a1/feedback-kind";
import { countGraphemes, DRAFT_MAX_LENGTH, NOTE_MAX_LENGTH } from "@/domain/a1/draft-text";
import { isShopAppOpen, reviewSelectionKey, shopTagOptions, type ShopConfig } from "@/domain/shops";
import { ShopError } from "./http";
import { findShopByCard, withShopDb } from "./store";

export interface FeedbackInput {
  contentKind?: FeedbackKind;
  score: number;
  text: string;
  itemId: string | null;
  tagIds: string[];
}
export type StoreVisitSource = "point" | "store_link";
export interface StoreVisit { shopId: string; cardId: string; pointLabel: string; count: number; source?: StoreVisitSource }
export interface StoreFeedback extends FeedbackInput {
  /** 与底层访问记录一致的稳定反馈标识，供商家回复任务关联。 */
  feedbackId: string;
  shopId: string; shopName: string; pointLabel: string; itemName: string | null;
  facts: { id: string; dimension: string; label: string }[];
  submitted: string;
}

/** 在现有门店数据库内初始化访问、反馈和平台入口点击汇总。 */
function activityDb<T>(operation: (db: DatabaseSync) => T): T {
  return withShopDb(db => {
    db.exec(`CREATE TABLE IF NOT EXISTS store_visits (
      id TEXT PRIMARY KEY, shop TEXT NOT NULL, card TEXT NOT NULL, point TEXT NOT NULL,
      opened TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      source TEXT NOT NULL DEFAULT 'point' CHECK(source IN ('point','store_link')));
      CREATE INDEX IF NOT EXISTS visits_shop_card ON store_visits(shop,card);
      CREATE TABLE IF NOT EXISTS store_feedback (
        visit TEXT PRIMARY KEY REFERENCES store_visits(id), shop TEXT NOT NULL, payload TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS feedback_shop ON store_feedback(shop);
      CREATE TABLE IF NOT EXISTS review_platform_clicks (
        shop TEXT NOT NULL, platform TEXT NOT NULL, name TEXT NOT NULL, clicks INTEGER NOT NULL,
        PRIMARY KEY(shop,platform));
      CREATE INDEX IF NOT EXISTS visits_shop_opened_iso ON store_visits(shop, strftime('%Y-%m-%dT%H:%M:%fZ',opened));
      CREATE INDEX IF NOT EXISTS feedback_shop_submitted ON store_feedback(shop, json_extract(payload,'$.submitted'));`);
    return operation(db);
  });
}

/** 来访和确认共用一次事务，重复提交只承认相同内容。 */
export function recordVisit(cardId: string, visitId: string, input?: FeedbackInput, selectionKey?: string,
  progress?: A1Progress, platform?: string): void {
  activityDb(db => {
    db.exec("BEGIN IMMEDIATE");
    try {
      const shop = findShopByCard(db, cardId);
      const card = shop?.cards.find(entry => entry.cardId === cardId);
      if (!shop || !card) throw new ShopError(404, "找不到该门店入口。");
      const reviewAction = input || progress || platform;
      if (reviewAction ? !isShopAppOpen(shop, "a1") : shop.status !== "active") {
        throw new ShopError(409, reviewAction ? "门店暂未开放评价。" : "门店暂未开放顾客页面。");
      }
      const source: StoreVisitSource = card.pointType === "online" ? "store_link" : "point";
      db.prepare("INSERT OR IGNORE INTO store_visits(id,shop,card,point,opened,source) VALUES(?,?,?,?,?,?)")
        .run(visitId,shop.merchant.id,cardId,card.pointLabel,new Date().toISOString(),source);
      const visit = db.prepare("SELECT card FROM store_visits WHERE id=?").get(visitId);
      if (visit?.card !== cardId) throw new ShopError(409,"入口已发生变化，请重新打开。");
      if (platform) {
        const target = shop.merchant.reviewTargets.find(entry => entry.platform === platform);
        if (!target) throw new ShopError(409, "评价平台已更新，请刷新后重试。");
        db.prepare(`INSERT INTO review_platform_clicks(shop,platform,name,clicks) VALUES(?,?,?,1)
          ON CONFLICT(shop,platform) DO UPDATE SET clicks=clicks+1,name=excluded.name`)
          .run(shop.merchant.id, platform, target.displayName);
      }
      if (progress) {
        initializeA1Funnel(db);
        recordA1Progress(db, visitId, shop.merchant.id, cardId, { ...progress,
          source: source === "store_link" ? "store_link" : progress.source === "directory" ? "directory" : "point" });
      }
      if (input) {
        const prior = db.prepare("SELECT payload FROM store_feedback WHERE visit=?").get(visitId);
        if (prior) {
          const old = JSON.parse(String(prior.payload)) as StoreFeedback;
          if (feedbackKind(old) !== feedbackKind(input) || old.score !== input.score || old.text !== input.text.trim() || old.itemId !== input.itemId ||
            JSON.stringify(old.tagIds) !== JSON.stringify(input.tagIds))
            throw new ShopError(409,"这次反馈已经提交。");
        } else {
          if (selectionKey !== undefined && selectionKey !== reviewSelectionKey(shop, input.itemId, input.tagIds)) throw new ShopError(409, "门店配置已更新，请刷新后重新选择。");
          const item = shop.items.find(i => i.id === input.itemId);
          const options = shopTagOptions(shop,input.itemId);
          if ((input.itemId && !item) || input.tagIds.some(id => !options.some(o=>o.tagId===id)))
            throw new ShopError(409,"门店选项已更新，请重新选择。");
          const contentKind = feedbackKind(input);
          const limit = contentKind === "original" ? NOTE_MAX_LENGTH : DRAFT_MAX_LENGTH;
          if (!input.text.trim() || countGraphemes(input.text.trim()) > limit)
            throw new ShopError(422,"评分或反馈内容无效。");
          const facts = input.tagIds.map(id => {
            const fact = shop.facts.find(f => f.id===id && f.itemId===input.itemId) ?? shop.facts.find(f => f.id===id && f.itemId===null);
            return {id,dimension:fact?.dimension ?? "",label:options.find(o=>o.tagId===id)!.label};
          });
          const payload: StoreFeedback = {...input,contentKind,feedbackId:visitId,text:input.text.trim(),shopId:shop.merchant.id,shopName:shop.merchant.name,
            pointLabel:card.pointLabel,itemName:item?.name ?? null,facts,submitted:new Date().toISOString()};
          db.prepare("INSERT INTO store_feedback(visit,shop,payload) VALUES(?,?,?)").run(visitId,shop.merchant.id,JSON.stringify(payload));
          enqueueB2Draft(db, payload.shopId, payload.feedbackId);
        }
      }
      db.exec("COMMIT");
    } catch (error) { db.exec("ROLLBACK"); throw error; }
  });
}

/** 汇总所选门店的入口点击。数据不关联顾客或反馈，也不推断平台发布结果。 */
export function readReviewClicks(shops: ShopConfig[]) {
  return activityDb(db => {
    const query = db.prepare("SELECT platform,name,clicks FROM review_platform_clicks WHERE shop=?");
    const totals = new Map<string, { platform: string; name: string; clicks: number }>();
    for (const shop of shops) {
      for (const row of query.all(shop.merchant.id)) {
        const platform = String(row.platform);
        const clicks = (totals.get(platform)?.clicks ?? 0) + Number(row.clicks);
        totals.set(platform, { platform, name: String(row.name), clicks });
      }
    }
    return [...totals.values()].sort((a, b) => b.clicks - a.clicks);
  });
}

/** 只查询调用者已获授权的门店。 */
export function readActivity(shops: ShopConfig[]) {
  return activityDb(db => {
    const visits: StoreVisit[] = [];
    const feedbacks: StoreFeedback[] = [];
    for (const shop of shops) {
      const rows = db.prepare(`
        SELECT visit.card, visit.point, visit.source, totals.n
        FROM (
          SELECT MAX(rowid) AS latest, COUNT(*) AS n
          FROM store_visits WHERE shop = ? GROUP BY card
        ) totals JOIN store_visits visit ON visit.rowid = totals.latest
      `).all(shop.merchant.id);
      visits.push(...rows.map(row => ({
        shopId: shop.merchant.id, cardId: String(row.card), pointLabel: String(row.point), count: Number(row.n),
        source: row.source as StoreVisitSource,
      })));
      const reviews = db.prepare("SELECT visit, payload FROM store_feedback WHERE shop=?").all(shop.merchant.id);
      feedbacks.push(...reviews.map(r=>({ ...JSON.parse(String(r.payload)) as StoreFeedback, feedbackId: String(r.visit) })));
    }
    return {visits,feedbacks:feedbacks.sort((a,b)=>b.submitted.localeCompare(a.submitted))};
  });
}


/** 与旧 SQLite 时间和新 ISO 时间兼容；点位以永久卡号关联，记录保留提交时名称。 */
export function readPeriodActivity(shop: ShopConfig, window: { start: string; end: string }) {
  return activityDb(db => {
    const args = [shop.merchant.id, window.start, window.end];
    const visits = db.prepare(`
      SELECT card, point, source, CAST(strftime('%H',opened,'+8 hours') AS INTEGER) AS hour, COUNT(*) AS n
      FROM store_visits WHERE shop=?
      AND strftime('%Y-%m-%dT%H:%M:%fZ',opened)>=? AND strftime('%Y-%m-%dT%H:%M:%fZ',opened)<?
      GROUP BY card,point,source,hour ORDER BY hour,card,point
    `).all(...args).map(row => ({
      cardId: String(row.card), pointLabel: String(row.point), source: row.source as StoreVisitSource,
      hour: Number(row.hour), count: Number(row.n),
    }));
    const feedbacks = db.prepare(`
      SELECT v.card, f.visit, f.payload FROM store_feedback f JOIN store_visits v ON v.id=f.visit AND v.shop=f.shop
      WHERE f.shop=? AND json_extract(f.payload,'$.submitted')>=? AND json_extract(f.payload,'$.submitted')<?
      ORDER BY json_extract(f.payload,'$.submitted') DESC,f.visit
    `).all(...args).map(row => ({
      ...(JSON.parse(String(row.payload)) as StoreFeedback), feedbackId: String(row.visit), cardId: String(row.card),
    }));
    return { visits, feedbacks };
  });
}
