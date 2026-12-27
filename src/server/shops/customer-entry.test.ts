/** 独立门店地址的持久入口、配置隔离与真实来源口径。 */
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { memberAtPoint, readMemberRecords } from "@/server/a3/members";
import { getShopStorefrontEntry, getStorefrontShop } from "./customer-entry";
import { createShop, getShop, getShopByCard, saveShop, withShopDb } from "./store";
import { readActivity, recordVisit } from "./activity";
import { reviewReady } from "../../../test/fixtures/review";

let directory: string;
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "storefront-entry-"));
  vi.stubEnv("SHOP_DATA_DIR", directory);
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(directory, { recursive: true, force: true });
});

it("每店的线上入口独立且持久，解析不会改变管理配置或实体卡排序", () => {
  const draft = createShop("owner", { name: "南风店", category: "restaurant" });
  const first = getShopStorefrontEntry(draft.merchant.id)!;
  const again = getShopStorefrontEntry(draft.merchant.id)!;
  expect(again.card).toEqual(first.card);
  expect(first.card).toMatchObject({ merchantId: draft.merchant.id, pointType: "online", pointLabel: "线上门店" });
  expect(first.card.cardId).not.toBe(draft.cards[0].cardId);
  expect(first.card.pointId).not.toBe(draft.cards[0].pointId);
  expect(first.shop.cards).toEqual([...draft.cards, first.card]);
  expect(getShop(draft.merchant.id)).toEqual(draft);
  expect(getShopByCard(first.card.cardId.toLowerCase())).toEqual(first.shop);
  expect(getShopByCard(draft.cards[0].cardId)).toEqual(draft);
  expect(withShopDb(db => db.prepare("SELECT count(*) AS n FROM shop_storefront_entries").get()?.n)).toBe(1);
});

it("更名和更换实体点位不会更换线上入口，管理保存不能接管或伪造线上卡", () => {
  const draft = createShop("owner", { name: "原门店", category: "restaurant" });
  const { card } = getShopStorefrontEntry(draft.merchant.id)!;
  const active = saveShop("owner", draft.merchant.id, reviewReady({ ...draft, status: "active", enabledApps: ["a1"],
    merchant: { ...draft.merchant, name: "更名门店" },
    cards: [{ ...draft.cards[0], pointId: randomUUID(), cardId: "", pointLabel: "新前台" }] }));
  expect(getShopStorefrontEntry(draft.merchant.id)?.card).toEqual(card);
  expect(getShopStorefrontEntry(draft.merchant.id)?.shop.merchant.name).toBe("更名门店");
  expect(getShopByCard(draft.cards[0].cardId)).toBeNull();
  expect(getShop(draft.merchant.id)?.cards).toEqual(active.cards);
  for (const forged of [card, { ...card, pointType: "entrance", cardId: "" },
    { ...card, pointType: "entrance", pointId: randomUUID() },
    { ...card, pointId: randomUUID(), cardId: "" }]) {
    expect(() => saveShop("owner", active.merchant.id, { ...active, cards: [...active.cards, forged] })).toThrow(/系统维护/);
  }
  expect(getShopStorefrontEntry(draft.merchant.id)?.card).toEqual(card);
  expect(getShop(draft.merchant.id)?.version).toBe(active.version);
});

it("未知和无主门店不签发入口，两个门店不能复用卡号或资料归属", () => {
  expect(getShopStorefrontEntry("unknown")).toBeNull();
  const first = createShop("one", { name: "甲店", category: "restaurant" });
  const second = createShop("two", { name: "乙店", category: "hotel" });
  const a = getShopStorefrontEntry(first.merchant.id)!;
  const b = getShopStorefrontEntry(second.merchant.id)!;
  expect(a.card.cardId).not.toBe(b.card.cardId);
  expect(getShopByCard(a.card.cardId)?.merchant.id).toBe(first.merchant.id);
  expect(getShopByCard(b.card.cardId)?.merchant.id).toBe(second.merchant.id);
  expect(() => saveShop("two", second.merchant.id, { ...second, cards: [{ ...second.cards[0], cardId: a.card.cardId }] })).toThrow(/不匹配/);
  const orphan = createShop("orphan", { name: "未归属", category: "restaurant" });
  withShopDb(db => db.prepare("UPDATE shops SET owner=NULL WHERE id=?").run(orphan.merchant.id));
  expect(getShopStorefrontEntry(orphan.merchant.id)).toBeNull();
  expect(withShopDb(db => db.prepare("SELECT count(*) AS n FROM shop_storefront_entries").get()?.n)).toBe(2);
});

it("无应用的已发布首页可计访问，线上和实体来源分开且未开放服务不能提交", () => {
  const draft = createShop("owner", { name: "仅展示门店", category: "restaurant" });
  const published = saveShop("owner", draft.merchant.id, { ...draft, status: "active" });
  const entry = getShopStorefrontEntry(draft.merchant.id)!;
  const onlineVisit = randomUUID();
  recordVisit(entry.card.cardId, onlineVisit);
  recordVisit(entry.card.cardId, onlineVisit);
  recordVisit(published.cards[0].cardId, randomUUID());
  const visits = readActivity([published]).visits;
  expect(visits).toHaveLength(2);
  expect(visits.find(visit => visit.cardId === entry.card.cardId)).toMatchObject({ count: 1, pointLabel: "线上门店", source: "store_link" });
  expect(visits.find(visit => visit.cardId === published.cards[0].cardId)?.source).toBe("point");
  expect(() => recordVisit(published.cards[0].cardId, onlineVisit)).toThrow(/入口已发生变化/);
  expect(() => recordVisit(entry.card.cardId, randomUUID(), { score: 2, text: "服务等待较久", itemId: null, tagIds: [] })).toThrow(/暂未开放评价/);
  expect(() => recordVisit(entry.card.cardId, randomUUID(), undefined, undefined,
    { sequence: 1, step: "details", source: "store_link" })).toThrow(/暂未开放评价/);
  saveShop("owner", published.merchant.id, { ...published, status: "paused" });
  expect(() => recordVisit(entry.card.cardId, randomUUID())).toThrow(/暂未开放/);
});

it("A1 来源以服务端入口为准，不能把实体入口伪报成线上", () => {
  const draft = createShop("owner", { name: "来源门店", category: "restaurant" });
  const shop = saveShop("owner", draft.merchant.id, reviewReady({ ...draft, status: "active", enabledApps: ["a1"] }));
  const entry = getShopStorefrontEntry(shop.merchant.id)!;
  recordVisit(entry.card.cardId, randomUUID(), undefined, undefined, { sequence: 1, step: "details", source: "point" });
  recordVisit(shop.cards[0].cardId, randomUUID(), undefined, undefined, { sequence: 1, step: "details", source: "store_link" });
  const rows = withShopDb(db => db.prepare("SELECT card,origin FROM a1_task_starts ORDER BY card").all());
  expect(rows.find(row => row.card === entry.card.cardId)?.origin).toBe("store_link");
  expect(rows.find(row => row.card === shop.cards[0].cardId)?.origin).toBe("point");
});

it("升级旧访问表保留记录并标记实体来源，不需要重建历史业务数据", () => {
  const shop = createShop("owner", { name: "旧版本门店", category: "restaurant" });
  withShopDb(db => {
    db.exec("CREATE TABLE store_visits(id TEXT PRIMARY KEY,shop TEXT,card TEXT,point TEXT,opened TEXT)");
    db.prepare("INSERT INTO store_visits VALUES(?,?,?,?,?)").run("old-visit", shop.merchant.id, shop.cards[0].cardId, "旧前台", "2026-12-01");
    db.exec("PRAGMA user_version=1");
  });
  getShopStorefrontEntry(shop.merchant.id);
  const old = withShopDb(db => db.prepare("SELECT id,card,point,source FROM store_visits WHERE id='old-visit'").get());
  expect(old).toEqual({ id: "old-visit", card: shop.cards[0].cardId, point: "旧前台", source: "point" });
});

it("线上会员即使没有访问记录也有稳定来源，关闭入会后不能继续办理", () => {
  const draft = createShop("owner", { name: "会员门店", category: "restaurant" });
  const shop = saveShop("owner", draft.merchant.id, { ...draft, status: "active", enabledApps: ["a3"] });
  const entry = getShopStorefrontEntry(shop.merchant.id)!;
  const url = "http://site.test/api/a3/cards/" + entry.card.cardId;
  const initial = memberAtPoint(entry.card.cardId, new Request(url));
  const cookie = initial.cookie!.split(";")[0];
  const rules = initial.body.rules;
  const change = { kind: "join" as const, answers: { ruleVersion: rules.version,
    frequencyId: rules.frequency.options[0].id, preferenceId: rules.preference.options[0].id } };
  memberAtPoint(entry.card.cardId, new Request(url, { headers: { cookie } }), change);
  expect(readMemberRecords([shop])).toEqual([expect.objectContaining({ shopId: shop.merchant.id,
    cardId: entry.card.cardId, pointLabel: "线上门店", source: "store_link" })]);
  expect(readActivity([shop]).visits).toEqual([]);
  saveShop("owner", shop.merchant.id, { ...shop, enabledApps: [] });
  expect(() => memberAtPoint(entry.card.cardId, new Request(url, { headers: { cookie } }), change)).toThrow(/暂未开放/);
});


it("分享读取排除无主 active 门店，有归属草稿可读且两者均不签发线上入口", () => {
  const draft = createShop("owner", { name: "只读草稿", category: "restaurant" });
  const orphan = createShop("legacy", { name: "无主公开旧店", category: "hotel" });
  const active = saveShop("legacy", orphan.merchant.id, { ...orphan, status: "active" });
  withShopDb(db => db.prepare("UPDATE shops SET owner=NULL WHERE id=?").run(orphan.merchant.id));
  expect(getShop(orphan.merchant.id)).toEqual(active);
  expect(getStorefrontShop(orphan.merchant.id)).toBeNull();
  expect(getStorefrontShop(draft.merchant.id)).toEqual(draft);
  expect(getStorefrontShop("unknown")).toBeNull();
  expect(withShopDb(db => db.prepare("SELECT count(*) AS n FROM shop_storefront_entries").get()?.n)).toBe(0);
  expect(withShopDb(db => db.prepare("SELECT count(*) AS n FROM shop_points").get()?.n)).toBe(2);
});
