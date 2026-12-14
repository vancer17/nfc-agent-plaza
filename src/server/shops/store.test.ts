/** 经营者归属、历史卡号、配置版本、发布边界与自定义事实的回归验证。 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { shopTagOptions, type ShopConfig } from "@/domain/shops";
import { GET as list, POST as register } from "@/app/api/merchant/shops/route";
import { GET as detail, PUT as update } from "@/app/api/merchant/shops/[id]/route";
import { createShop, getShop, getShopByCard, listOwnedShops, listPublicShops, saveShop, withShopDb } from "./store";

let dir: string;
beforeEach(() => {
  vi.stubEnv("DEMO_MERCHANT_OWNER", "demo-test-owner");
  dir = mkdtempSync(join(tmpdir(), "shop-config-"));
  vi.stubEnv("SHOP_DATA_DIR", dir);
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

it("空库只建立业务表，顾客目录和经营者目录都为空，重开不会恢复样例", () => {
  expect(listPublicShops("a1")).toEqual([]);
  expect(listPublicShops("a2")).toEqual([]);
  expect(listOwnedShops("visitor")).toEqual([]);
  expect(getShopByCard("n8d2a1")).toBeNull();
  expect(withShopDb(db => db.prepare("SELECT count(*) AS n FROM shops").get()?.n)).toBe(0);
});

it("旧库按门店、卡号与归属定向下线样例，保留卡号、历史和真实门店的开通状态", () => {
  const template = createShop("one", { name: "实有门店", category: "restaurant" });
  const fixtures: [string, string, string | null, ShopConfig["status"]][] = [
    ["merchant_noodle", "N8D2A1", null, "active"],
    ["merchant_ktv", "K5V7B2", "one", "active"],    // 相同标识但已归属，不是无主样例。
    ["merchant_hotel", "OTHER1", null, "active"],     // 只有门店标识匹配。
    ["other_hotel", "H9T3L4", null, "active"],       // 只有旧卡号匹配。
    ["actual_paused", "PAUSED", "two", "paused"],
  ];
  withShopDb(db => {
    for (const [id, code, owner, status] of fixtures) {
      const card = { ...template.cards[0], cardId: code, merchantId: id };
      const config = { ...template, merchant: { ...template.merchant, id }, cards: [card], status };
      db.prepare("INSERT INTO shops(id,owner,config) VALUES(?,?,?)").run(id, owner, JSON.stringify(config));
      db.prepare("INSERT INTO shop_points(card,shop_id,point) VALUES(?,?,?)").run(code, id, card.pointId);
    }
    db.exec(`UPDATE shops SET config=json_remove(config,'$.enabledApps','$.a2SamplePack');
      CREATE TABLE store_visits (id TEXT PRIMARY KEY, shop TEXT, card TEXT, point TEXT, opened TEXT);
      INSERT INTO store_visits VALUES('prior','merchant_noodle','N8D2A1','前台','2026-01-01');
      PRAGMA user_version=0;`);
  });
  expect(listPublicShops("a1").map(shop => shop.merchant.id)).toEqual(["merchant_ktv"]);
  expect(listPublicShops("a2")).toEqual([]);
  const old = getShop("merchant_noodle");
  expect(old).toMatchObject({ status: "paused", enabledApps: [], a2SamplePack: null });
  expect(getShopByCard("N8D2A1")).toBeNull();
  expect(getShop("merchant_ktv")).toMatchObject({ status: "active", enabledApps: ["a1"] });
  expect(getShop("actual_paused")).toMatchObject({ status: "paused", enabledApps: ["a1"] });
  expect(getShop(template.merchant.id)).toMatchObject({ status: "draft", enabledApps: [] });
  for (const id of ["merchant_hotel", "other_hotel"]) expect(getShop(id)?.status).toBe("active");
  withShopDb(db => {
    expect(db.prepare("SELECT shop_id FROM shop_points WHERE card='N8D2A1'").get()?.shop_id).toBe("merchant_noodle");
    expect(db.prepare("SELECT card FROM store_visits WHERE id='prior'").get()?.card).toBe("N8D2A1");
  });
  expect(getShop("merchant_noodle")).toEqual(old);
});

it("A2 可独立开放且不依赖评价事实，两个应用可分别关闭，暂停后均不公开", () => {
  const draft = createShop("owner", { name: "影像工作室", category: "restaurant" });
  const id = draft.merchant.id;
  expect(draft).toMatchObject({ enabledApps: [], a2SamplePack: null });
  const video = saveShop("owner", id, { ...draft, status: "active", enabledApps: ["a2"], facts: [] });
  expect(listPublicShops()).toEqual([]);
  expect(listPublicShops("a2").map(shop => shop.merchant.id)).toEqual([id]);
  expect(() => saveShop("owner", id, { ...video, enabledApps: ["a1", "a2"] })).toThrow(/通用事实/);
  expect(() => saveShop("owner", id, { ...video, cards: [] })).toThrow(/入口/);
  const both = saveShop("owner", id, { ...video, enabledApps: ["a1", "a2"], facts: draft.facts });
  expect(listPublicShops("a1")).toHaveLength(1);
  const review = saveShop("owner", id, { ...both, enabledApps: ["a1"] });
  expect(listPublicShops("a2")).toEqual([]);
  expect(listPublicShops("a1")).toHaveLength(1);
  saveShop("owner", id, { ...review, status: "paused" });
  expect(listPublicShops("a1")).toEqual([]);
});

it("新店按行业登记，顾客只见已启用配置；点位变更不会把旧码分配给其他新入口", () => {
  const shop = createShop("owner", { name: "蓝鲸网咖", category: "internet_cafe" });
  const { id } = shop.merchant;
  expect(shop.cards[0].cardId).toMatch(/^[A-Z0-9]{6}$/u);
  expect(listPublicShops().some((other) => other.merchant.id === id)).toBe(false);
  const active = saveShop("owner", id, { ...shop, status: "active", enabledApps: ["a1"] });
  expect(listPublicShops().find((other) => other.merchant.id === id)?.facts.every((fact) => fact.enabled)).toBe(true);
  expect(getShopByCard(shop.cards[0].cardId)?.merchant.reviewTargets).toEqual([]);
  const before = shop.cards[0];
  const updated = saveShop("owner", id, { ...active, cards: [{ ...before, cardId: "", pointId: "front", pointLabel: "前台" }] });
  expect(updated.cards[0].cardId).not.toBe(before.cardId);
  expect(getShopByCard(before.cardId)).toBeNull();
  saveShop("owner", id, { ...updated, status: "paused" });
  expect(getShopByCard(updated.cards[0].cardId)?.status).toBe("paused");
  expect(listPublicShops().some((other) => other.merchant.id === id)).toBe(false);
});

it("配置保存失败或版本冲突不会影响已发布版本", () => {
  const created = createShop("owner", { name: "青禾面馆", category: "restaurant" });
  const id = created.merchant.id;
  const active = saveShop("owner", id, { ...created, status: "active", enabledApps: ["a1"] });
  expect(() => saveShop("owner", id, { ...created, status: "paused" })).toThrow(/重新载入/);
  expect(() => saveShop("owner", id, { ...active, cards: [{ ...active.cards[0], cardId: "N8D2A1" }] })).toThrow(/不匹配/);
  expect(() => saveShop("wrong", id, active)).toThrow(/找不到/);
  expect(() => saveShop("owner", id, { ...active, facts: [] })).toThrow(/通用事实/);
  expect(() => saveShop("owner", id, { ...active, facts: [{ ...active.facts[0], itemId: "other" }] })).toThrow(/不存在/);
  expect(getShopByCard(active.cards[0].cardId)).toEqual(active);
});

it("自定义维度的正负选项各有稳定标识，对象中覆盖的选项只出现一次", () => {
  const shop = createShop("owner", { name: "网咖", category: "internet_cafe" });
  const itemId = "window";
  const items = [{ id: itemId, merchantId: shop.merchant.id, type: "seat", name: "临窗机位", description: "" }];
  const facts = [
    ...shop.facts,
    { id: "seat_space", dimension: "座位", label: "座位空间宽敞", itemId, enabled: true },
    { id: "depth_good", dimension: "桌面深度", label: "键盘前放得下手臂", itemId, enabled: true },
    { id: "depth_small", dimension: "桌面深度", label: "放下键盘后有些挤", itemId, enabled: true },
  ];
  const saved = saveShop("owner", shop.merchant.id, { ...shop, items, facts, status: "active", enabledApps: ["a1"] });
  const options = shopTagOptions(saved, itemId);
  expect(options.filter((opt) => opt.label === "座位空间宽敞")).toHaveLength(1);
  expect(options.some((opt) => opt.tagId === "depth_small")).toBe(true);
  expect(shopTagOptions(saved, null).some((opt) => opt.tagId === "depth_small")).toBe(false);
});

it("管理 API 跨浏览器共享 Demo 数据，范围外门店与跨站写入仍拒绝", async () => {
  const url = "http://site.test/api/merchant/shops";
  const created = await register(new Request(url, {
    method: "POST", body: JSON.stringify({ name: "云岭", category: "hotel" }),
  }));
  expect(created.status).toBe(201);
  expect(created.headers.get("set-cookie")).toBeNull();
  const cookie = "shop_manager=" + "a".repeat(64);
  const shop: ShopConfig = (await created.json()).shop;
  const context = { params: Promise.resolve({ id: shop.merchant.id }) };
  const otherCookie = "shop_manager=" + "b".repeat(64);
  expect((await (await list(new Request(url))).json()).shops).toHaveLength(1);
  expect((await detail(new Request(url, { headers: { cookie: otherCookie } }), context)).status).toBe(200);
  const publicCookie = new Request(url);
  expect((await detail(publicCookie, context)).status).toBe(200);
  const outside = createShop("outside-demo", { name: "范围外门店", category: "hotel" });
  expect((await detail(publicCookie, { params: Promise.resolve({ id: outside.merchant.id }) })).status).toBe(404);
  const updateWith = (origin: string) => update(new Request(url, {
    method: "PUT", headers: { cookie, origin }, body: JSON.stringify({ ...shop, status: "active", enabledApps: ["a1"] }),
  }), context);
  expect((await updateWith("https://elsewhere.test")).status).toBe(403);
  expect((await updateWith("http://site.test")).status).toBe(200);
});
