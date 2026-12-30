/** 经营者归属、配置升级、发布边界与自定义事实的回归验证。 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { shopTagOptions, type ShopConfig } from "@/domain/shops";
import { reviewPlatformLinks, reviewPlatformWebUrl } from "@/lib/review-platforms";
import { GET as list, POST as register } from "@/app/api/merchant/shops/route";
import { GET as detail, PUT as update } from "@/app/api/merchant/shops/[id]/route";
import { createShop, getShop, getShopByCard, listOwnedShops, listPublicShops, saveShop, withShopDb } from "./store";
import { reviewReady } from "../../../test/fixtures/review";

vi.mock("@/server/merchant-context", () => import("@/test/merchant-context"));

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

const siteId = "00000000-1483-4790-9d7b-017e50fce555";

/** 用独立站点配置验证首店预分配，测试不读取部署机上的文件。 */
function configureSite(enabled: string, shopId = siteId) {
  const config = join(dir, "site.yaml");
  writeFileSync(config, JSON.stringify({ monitor: { site: { shopId } } }));
  vi.stubEnv("PLAZA_CONFIG_FILE", config);
  vi.stubEnv("PLAZA_BIND_FIRST_SHOP", enabled);
}

it("开启自动绑定后只有空库首店使用站点标识，删店后也不能再次认领", () => {
  configureSite("1");
  const input = { name: "首店", category: "other" };
  const shop = createShop("owner", input);
  expect(shop.merchant.id).toBe(siteId);
  expect(shop.cards[0].merchantId).toBe(siteId);
  expect(createShop("another", input).merchant.id).not.toBe(siteId);
  withShopDb(db => db.exec("DELETE FROM b2_reply_preferences; DELETE FROM shop_points; DELETE FROM shops"));
  expect(createShop("another", input).merchant.id).not.toBe(siteId);
});

it("默认不分配站点标识，已有其他经营者门店时启用也不会认领", () => {
  configureSite("0");
  const input = { name: "新店", category: "other" };
  expect(createShop("first", input).merchant.id).not.toBe(siteId);
  vi.stubEnv("PLAZA_BIND_FIRST_SHOP", "1");
  expect(createShop("second", input).merchant.id).not.toBe(siteId);
});

it("站点标识无效时继续签发随机门店编号", () => {
  configureSite("1", "invalid");
  expect(createShop("owner", { name: "新店", category: "other" }).merchant.id).toMatch(/^[0-9a-f-]{36}$/);
});

it("建店事务失败不会提前占用首店绑定", () => {
  configureSite("1");
  const input = { name: "首店", category: "other" };
  withShopDb(db => db.exec("CREATE TRIGGER reject_shop BEFORE INSERT ON shops BEGIN SELECT RAISE(ABORT,'reject'); END"));
  expect(() => createShop("owner", input)).toThrow("reject");
  withShopDb(db => db.exec("DROP TRIGGER reject_shop"));
  expect(createShop("owner", input).merchant.id).toBe(siteId);
});

/** 以真实门店版本验证公开报价在旧草稿及显式移除两种整店保存中的语义。 */
it("门店项目按稳定编号保留省略的介绍和报价，允许商户主动清空", (): void => {
  const shop = createShop("owner", { name: "自习空间", category: "other" });
  const { id } = shop.merchant;
  const seat = { id: "seat", merchantId: id, name: "窗边座位", type: "seat", description: "座位体验" };
  const room = { ...seat, id: "room", name: "会议室" };
  const offer = { publicDescription: "配有台灯", price: { kind: "fixed", fen: 1999, unit: "小时" } };
  const saved = saveShop("owner", id, { ...shop, items: [{ ...seat, ...offer }, room] });
  expect(getShop(id)?.items[0]).toMatchObject({ ...seat, ...offer });
  const legacy = saveShop("owner", id, { ...saved, items: [room, seat] });
  expect(legacy.items[0].price).toBeUndefined();
  expect(legacy.items[1]).toMatchObject({ ...seat, ...offer });
  const empty = { ...seat, publicDescription: "", price: { kind: "none" } };
  saveShop("owner", id, { ...legacy, items: [room, empty] });
  expect(getShop(id)?.items[1]).toMatchObject(empty);
});

/** 绕过前端的无效价格、越界介绍应在写库前被拒绝。 */
it("整店保存拒绝非整数分、越界金额、额外价格字段与过长的对外介绍", (): void => {
  const shop = createShop("owner", { name: "创意工坊", category: "other" });
  const { id } = shop.merchant;
  const item = { id: "lesson", merchantId: id, name: "体验课", type: "service", description: "" };
  for (const invalid of [
    { price: { kind: "fixed", fen: 1.2, unit: "次" } },
    { price: { kind: "from", fen: 100_000_001, unit: "次" } },
    { price: { kind: "range", fen: 200, maxFen: 199, unit: "次" } },
    { price: { kind: "free", fen: 100 } },
    { publicDescription: "长".repeat(501) },
  ]) {
    expect(/** 以同一有效版本重试，保证任意非法字段均未写入门店。 */ (): ShopConfig =>
      saveShop("owner", id, { ...shop, items: [{ ...item, ...invalid }] })).toThrow();
  }
  expect(getShop(id)?.version).toBe(shop.version);
});

it("旧版整店保存不丢失已核对的分店，修改链接不再唤起旧分店", () => {
  const shop = createShop("owner", { name: "小馆", category: "restaurant" });
  const { id } = shop.merchant;
  const link = { id: "binding", platform: "dianping", displayName: "大众点评", poiId: "oldPOI",
    ...reviewPlatformLinks("dianping", "oldPOI"), webUrl: reviewPlatformWebUrl("dianping", "oldPOI") };
  shop.merchant.reviewTargets = [link];
  expect(() => saveShop("owner", id, shop)).toThrow("核对评价平台分店");
  const confirmed = { ...link, verifiedAt: new Date().toISOString(), storeName: "小馆" };
  shop.merchant.reviewTargets = [confirmed];
  const saved = saveShop("owner", id, shop);
  const legacy = { id: link.id, platform: link.platform, displayName: link.displayName, appUrl: link.appUrl, webUrl: link.webUrl };
  saved.merchant.reviewTargets = [legacy];
  const restored = saveShop("owner", id, saved);
  expect(restored.merchant.reviewTargets).toEqual([confirmed]);
  restored.merchant.reviewTargets = [{ ...legacy, webUrl: "https://m.dianping.com/shopinfo/other" }];
  const updated = saveShop("owner", id, restored);
  expect(updated.merchant.reviewTargets[0].appUrl).toBeUndefined();
  expect(updated.merchant.reviewTargets[0].poiId).toBeUndefined();
});

it("空库只建立业务表，顾客目录和经营者目录都为空，重开不会恢复样例", () => {
  expect(listPublicShops("a1")).toEqual([]);
  expect(listPublicShops("a2")).toEqual([]);
  expect(listOwnedShops("visitor")).toEqual([]);
  expect(getShopByCard("n8d2a1")).toBeNull();
  expect(withShopDb(db => db.prepare("SELECT count(*) AS n FROM shops").get()?.n)).toBe(0);
});

it("旧结构升级补齐应用配置，保留门店归属、实体卡号和访问记录", () => {
  const template = createShop("one", { name: "实有门店", category: "restaurant" });
  const fixtures: [string, string, string | null, ShopConfig["status"], ShopConfig["enabledApps"]][] = [
    ["owned_active", "ACTIVE", "one", "active", ["a1"]],
    ["owned_paused", "PAUSED", "two", "paused", ["a1"]],
    ["unowned_active", "PUBLIC", null, "active", []],
    ["owned_draft", "DRAFT1", "one", "draft", []],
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
      INSERT INTO store_visits VALUES('prior','owned_active','ACTIVE','前台','2026-01-01');
      PRAGMA user_version=0;`);
  });
  expect(listPublicShops("a1").map(shop => shop.merchant.id)).toEqual(["owned_active"]);
  expect(listPublicShops("a2")).toEqual([]);
  for (const [id, , , , enabledApps] of fixtures) {
    expect(getShop(id)).toMatchObject({ enabledApps, a2SamplePack: null });
  }
  expect(getShopByCard("ACTIVE")?.merchant.id).toBe("owned_active");
  expect(getShopByCard("PUBLIC")).toBeNull();
  expect(getShop(template.merchant.id)).toMatchObject({ status: "draft", enabledApps: [] });
  withShopDb(db => {
    expect(db.prepare("SELECT shop_id FROM shop_points WHERE card='ACTIVE'").get()?.shop_id).toBe("owned_active");
    expect(db.prepare("SELECT card FROM store_visits WHERE id='prior'").get()?.card).toBe("ACTIVE");
  });
});

it("A2 可独立开放且不依赖评价事实，两个应用可分别关闭，暂停后均不公开", () => {
  const draft = createShop("owner", { name: "影像工作室", category: "restaurant" });
  const id = draft.merchant.id;
  expect(draft).toMatchObject({ enabledApps: [], a2SamplePack: null });
  const video = saveShop("owner", id, { ...draft, status: "active", enabledApps: ["a2"], facts: [] });
  expect(listPublicShops()).toEqual([]);
  expect(listPublicShops("a2").map(shop => shop.merchant.id)).toEqual([id]);
  expect(() => saveShop("owner", id, { ...video, cards: [] })).toThrow(/入口/);
  const both = saveShop("owner", id, { ...video, enabledApps: ["a1", "a2"], facts: [] });
  expect(listPublicShops("a1")).toHaveLength(1);
  const review = saveShop("owner", id, { ...both, enabledApps: ["a1"] });
  expect(listPublicShops("a2")).toEqual([]);
  expect(listPublicShops("a1")).toHaveLength(1);
  saveShop("owner", id, { ...review, status: "paused" });
  expect(listPublicShops("a1")).toEqual([]);
});

it("新店不自动注入行业评价项，顾客只见经营者的显式配置；点位变更不会把旧码分配给其他新入口", () => {
  const shop = createShop("owner", { name: "蓝鲸网咖", category: "internet_cafe" });
  const { id } = shop.merchant;
  expect(shop.facts).toEqual([]);
  expect(shop.items).toEqual([]);
  expect(shop.cards[0].cardId).toMatch(/^[A-Z0-9]{6}$/u);
  expect(listPublicShops().some((other) => other.merchant.id === id)).toBe(false);
  const active = saveShop("owner", id, reviewReady({ ...shop, status: "active", enabledApps: ["a1"] }));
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
  const active = saveShop("owner", id, reviewReady({ ...created, status: "active", enabledApps: ["a1"] }));
  expect(() => saveShop("owner", id, { ...created, status: "paused" })).toThrow(/重新载入/);
  expect(() => saveShop("owner", id, { ...active, cards: [{ ...active.cards[0], cardId: "N8D2A1" }] })).toThrow(/不匹配/);
  expect(() => saveShop("wrong", id, active)).toThrow(/找不到/);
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

it("管理 API 的同一账号跨浏览器共享门店数据，范围外门店与跨站写入仍拒绝", async () => {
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
    method: "PUT", headers: { cookie, origin }, body: JSON.stringify(reviewReady({ ...shop, status: "active", enabledApps: ["a1"] })),
  }), context);
  expect((await updateWith("https://elsewhere.test")).status).toBe(403);
  expect((await updateWith("http://site.test")).status).toBe(200);
});

it("通用门店保存不能绕过小禾资料发布或覆盖并发修改", () => {
  const shop = createShop("owner", { name: "独立工作室", category: "other" });
  shop.enabledApps.push("a5");
  expect(() => saveShop("owner", shop.merchant.id, shop)).toThrow("请在碰卡 AI 店长中");
  shop.version++;
  expect(() => saveShop("owner", shop.merchant.id, shop)).toThrow("资料已更新");
});
