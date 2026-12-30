// @vitest-environment node
/** 真实门店库和独立凭据验证店长接待范围、发布版本、取消与并发。 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { POST as connect } from "@/app/api/a5/call/route";
import { POST as auth } from "@/app/api/auth/[action]/route";
import { PUT } from "@/app/api/a5/stores/[shopId]/route";
import type { A5Entry, A5Profile } from "@/domain/a5/types";
import { resolveMerchantContext } from "@/server/merchant-context";
import { createShop, getShop, getShopStorefrontEntry, saveShop, withShopDb } from "@/server/shops/store";
import { readSettings, updateSettings } from "./profile";
import { authorizeAudio, beginTurn, closeCall, confirmTurn, openCall, readState, type Turn } from "./session";

const owner = "operator";
let directory: string;
beforeEach(/** 隔离临时门店与配置。 */ () => {
  directory = mkdtempSync(join(tmpdir(), "plaza-manager-"));
  vi.stubEnv("SHOP_DATA_DIR", directory);
  vi.stubEnv("A2_DATA_DIR", directory);
});
afterEach(/** 清理单个测试的状态。 */ () => {
  vi.unstubAllEnvs();
  rmSync(directory, { recursive: true, force: true });
});

/** 构造带凭据的真实同源请求。 */
function request(cookie = "", data?: unknown): Request {
  return new Request("https://shop.test", {
    method: "POST", headers: { cookie, origin: "https://shop.test", "content-type": "application/json" }, body: data === undefined ? undefined : JSON.stringify(data),
  });
}

/** 商家启用一个只有介绍和点位资料的门店。 */
function publish() {
  const draft = createShop(owner, { name: "工坊", category: "other" });
  const id = draft.merchant.id;
  const shop = saveShop(owner, id, { ...draft, status: "active", enabledApps: ["a1"],
    merchant: { ...draft.merchant, address: "春风路 1 号", businessHours: "09:00–18:00", description: "门店简介" } });
  const settings = readSettings(owner, id);
  const profile: A5Profile = {
    ...settings.profile, introduction: "预约请向前台咨询。", points: [{ pointId: shop.cards[0].pointId, detail: "这里是入口" }],
  };
  const current = updateSettings(owner, id, { ...settings, profile, publish: true });
  return { id, profile, current, entry: { cardId: shop.cards[0].cardId } };
}

/** 把服务器刚签发的匿名凭据带回后续操作。 */
function establish(entry: A5Entry) {
  const { cookie, body } = openCall(request(), entry);
  expect(cookie).toContain("HttpOnly; Path=/api/a5");
  return { ...body, guest: request(cookie!.split(";")[0]) };
}

/** 用于测试已接通的不同轮次。 */
function ask(callId: string, turn: number): Turn {
  return { callId, turn, action: { kind: "ask", text: "怎么预约" } };
}

it("无项目也可接待，地址和营业时间默认沿用，线上与实体点位独立", () => {
  const { entry, id, current } = publish();
  const { store } = establish(entry);
  expect(store).toMatchObject({ name: "工坊", pointDetail: "这里是入口", address: "春风路 1 号", hours: "09:00–18:00",
    introduction: "预约请向前台咨询。", items: [], allowSelection: false });
  expect(establish({ cardId: getShopStorefrontEntry(id)!.card.cardId }).store.pointDetail).toBe("");
  expect(current).toMatchObject({ published: true, hasChanges: false });
  expect(getShop(id)?.enabledApps).toEqual(["a1", "a5"]);
});

it("草稿与公开资料独立，旧表单、跨店点位和重复点位不能发布，更新资料或停用后立即撤销会话", () => {
  const { entry, id, profile, current } = publish();
  const { callId, guest } = establish(entry);
  expect(() => readSettings("other", id)).toThrow();
  expect(() => updateSettings(owner, id, { ...current, publish: true, profile: {
    ...profile, points: [{ pointId: "other", detail: "不属于本店" }],
  } })).toThrow(/点位/);
  expect(() => updateSettings(owner, id, { ...current, publish: true, profile: {
    ...profile, points: [...profile.points, ...profile.points],
  } })).toThrow(/重复/);
  const draft = updateSettings(owner, id, { ...current, profile: { ...profile, introduction: "未公开" }, publish: false });
  expect(draft).toMatchObject({ published: true, hasChanges: true });
  expect(establish(entry).store.introduction).toBe(profile.introduction);
  expect(authorizeAudio(guest, callId, "asr").publicReplies).not.toContain("未公开");
  expect(() => updateSettings(owner, id, { ...current, publish: true })).toThrow(/更新/);
  const next = updateSettings(owner, id, { ...draft, publish: true });
  expect(() => readState(guest, callId)).toThrow(/更新/);
  expect(establish(entry).store.introduction).toBe("未公开");
  updateSettings(owner, id, { shopVersion: next.shopVersion, revision: next.revision });
  expect(getShop(id)?.enabledApps).toEqual(["a1"]);
  expect(() => establish(entry)).toThrow();
});

it("继承门店资料和项目时不复制内容，覆盖只影响经营介绍，清空后重新跟随门店", () => {
  const { entry, id, profile, current } = publish();
  const old = establish(entry);
  const shop = getShop(id)!;
  const changed = saveShop(owner, id, {
    ...shop, merchant: { ...shop.merchant, description: "新简介", address: "春风路 2 号" },
    items: [{ id: "class", merchantId: id, name: "装帧课", type: "service", description: "评价专用",
      price: { kind: "fixed", fen: 16000, unit: "节" }, publicDescription: "提供工具" }],
  });
  expect(() => readState(old.guest, old.callId)).toThrow(/更新/);
  expect(() => updateSettings(owner, id, { ...current, publish: true })).toThrow(/更新/);
  const { store } = establish(entry);
  expect(store).toMatchObject({ introduction: profile.introduction, address: "春风路 2 号", allowSelection: true,
    items: [{ id: "class", detail: "提供工具", price: { kind: "fixed", fen: 16000, unit: "节" } }] });
  expect(JSON.stringify(store)).not.toContain("评价专用");
  const saved = updateSettings(owner, id, {
    ...readSettings(owner, id), profile: { ...profile, introduction: "" }, publish: true,
  });
  expect(saved.profile.introduction).toBe("");
  expect(saved.profile).not.toHaveProperty("items");
  expect(establish(entry).store.introduction).toBe("新简介");
  const next = saveShop(owner, id, { ...changed, merchant: { ...changed.merchant, description: "再次修改" },
    items: [{ ...changed.items[0], price: { kind: "free" }, publicDescription: "" }] });
  expect(establish(entry).store).toMatchObject({
    introduction: "再次修改", items: [{ detail: "", price: { kind: "free" } }],
  });
  saveShop(owner, id, { ...next, items: [] });
  expect(establish(entry).store).toMatchObject({ items: [], allowSelection: false });
});

it("点位指引不能单独开通接待，有门店简介时无需再次填写", () => {
  const draft = createShop(owner, { name: "新工坊", category: "other" });
  const id = draft.merchant.id;
  const shop = saveShop(owner, id, { ...draft, status: "active" });
  const initial = readSettings(owner, id);
  const profile = { ...initial.profile, points: [{ pointId: shop.cards[0].pointId, detail: "二楼" }] };
  expect(() => updateSettings(owner, id, { ...initial, publish: true, profile })).toThrow(/先提供/);
  saveShop(owner, id, { ...shop, merchant: { ...shop.merchant, description: "手工作坊" } });
  updateSettings(owner, id, { ...readSettings(owner, id), publish: true });
  expect(establish({ cardId: shop.cards[0].cardId }).store.introduction).toBe("手工作坊");
});

it("升级仅沿用旧版已发布报价，保留私有底稿，新的公开范围需要重新确认", () => {
  const { id, entry, profile } = publish();
  const shop = getShop(id)!;
  saveShop(owner, id, { ...shop, items: [
    { id: "course", merchantId: id, name: "工艺课", type: "service", description: "" },
    { id: "kit", merchantId: id, name: "材料", type: "product", description: "" },
  ] });
  const previous = { ...profile, showAddress: false, showHours: true, allowSelection: true };
  const live = { ...previous, items: [{ id: "course", detail: "含材料", price: { kind: "free" } }] };
  const draft = { ...previous, items: [{ id: "kit", detail: "未公开", price: { kind: "negotiable" } }] };
  withShopDb(/** 还原旧版真实发布记录。 */ db => {
    db.prepare("UPDATE a5_profiles SET draft=?,published=? WHERE shop_id=?").run(JSON.stringify(draft), JSON.stringify(live), id);
    db.exec("PRAGMA user_version=3");
  });
  const next = readSettings(owner, id);
  expect(next).toMatchObject({ profile, published: false });
  expect(getShop(id)?.enabledApps).toEqual(["a1"]);
  expect(() => establish(entry)).toThrow();
  updateSettings(owner, id, { ...next, publish: true });
  expect(establish(entry).store.items).toMatchObject([
    { id: "course", detail: "含材料", price: { kind: "free" } },
    { id: "kit", detail: "", price: { kind: "none" } },
  ]);
  expect(withShopDb(/** 原始草稿仅留在升级备份。 */ db =>
    db.prepare("SELECT draft FROM a5_profiles_v3 WHERE shop_id=?").get(id)?.draft)).toBe(JSON.stringify(draft));
});

it("不同设备不能读取同一张卡下的对话，已挂断或暂停门店不得继续", () => {
  const { entry, id } = publish();
  const a = establish(entry);
  const b = establish(entry);
  expect(() => readState(b.guest, a.callId)).toThrow(/设备/);
  closeCall(a.guest, a.callId);
  expect(() => readState(a.guest, a.callId)).toThrow(/结束/);
  saveShop(owner, id, { ...getShop(id), status: "paused" });
  expect(() => authorizeAudio(b.guest, b.callId, "asr")).toThrow();
});

it("先打断再到达、被新轮次抢占的旧操作不能写入。已提交的结果只停止播放", () => {
  const { guest, callId } = establish(publish().entry);
  readState(guest, callId, 1);
  expect(() => beginTurn(guest, ask(callId, 1))).toThrow();
  beginTurn(guest, ask(callId, 2));
  const { conversation } = beginTurn(guest, ask(callId, 3));
  readState(guest, callId, 2);
  expect(() => confirmTurn(guest, ask(callId, 2), conversation)).toThrow();
  Object.assign(conversation.result, { reply: "请咨询前台。", turn: 3 });
  confirmTurn(guest, ask(callId, 3), conversation);
  expect(authorizeAudio(guest, callId, "tts", 3).reply).toBe("请咨询前台。");
  expect(readState(guest, callId, 3).reply).toBe("请咨询前台。");
  expect(() => authorizeAudio(guest, callId, "tts", 3)).toThrow();
});

it("并发限额按门店隔离，旧请求退出后释放并发，日用量和通话上限不能透支", () => {
  const path = join(directory, "test.yaml");
  writeFileSync(path, "ai:\n  a5:\n    maxTurns: 1\n    dailyTurns: 2\n    maxConcurrent: 1\n");
  vi.stubEnv("PLAZA_CONFIG_FILE", path);
  const { entry } = publish();
  const a = establish(entry);
  const b = establish(entry);
  beginTurn(a.guest, ask(a.callId, 1));
  expect(() => beginTurn(b.guest, ask(b.callId, 1))).toThrow(/其他顾客/);
  const c = establish(publish().entry);
  beginTurn(c.guest, ask(c.callId, 1));
  readState(a.guest, a.callId, 1);
  expect(() => beginTurn(a.guest, ask(a.callId, 2))).toThrow(/本次通话/);
  beginTurn(b.guest, ask(b.callId, 2));
  closeCall(b.guest, b.callId);
  const d = establish(entry);
  expect(() => beginTurn(d.guest, ask(d.callId, 1))).toThrow(/本店今日/);
});

it("草稿预览需有效经营者身份，退出登录后立即失效。未登录者不能通过发布接口开店", async () => {
  const register = await auth(new Request("http://127.0.0.1:3189/api/auth/register", {
    method: "POST", headers: { "content-type": "application/json", "x-plaza-local-peer": "1", host: "127.0.0.1:3189" },
    body: JSON.stringify({ username: "example", password: "sample-user-12345", displayName: "测试经营者", setup: true }),
  }), { params: Promise.resolve({ action: "register" }) });
  const cookie = register.headers.get("set-cookie")!.split(";")[0];
  const operator = resolveMerchantContext(request(cookie)).owner;
  const shopId = createShop(operator, { name: "新业态", category: "other" }).merchant.id;
  const profile = { ...readSettings(operator, shopId).profile, introduction: "尚在筹备" };
  const entry = { preview: { shopId, pointId: "", profile } };
  expect((await connect(request("", entry))).status).toBe(401);
  expect((await PUT(request(), { params: Promise.resolve({ shopId }) })).status).toBe(401);
  const { revision, shopVersion } = readSettings(operator, shopId);
  const invalid = { revision, shopVersion, publish: false, profile: { ...profile, items: [] } };
  expect((await PUT(request(cookie, invalid), { params: Promise.resolve({ shopId }) })).status).toBe(422);
  expect((await connect(request(cookie, { preview: { ...entry.preview, profile: invalid.profile } }))).status).toBe(422);
  const preview = await connect(request(cookie, entry));
  expect(preview.status).toBe(200);
  const { callId } = await preview.json();
  expect(authorizeAudio(request(cookie), callId, "asr").publicReplies).toEqual([]);
  await auth(request(cookie, {}), { params: Promise.resolve({ action: "logout" }) });
  expect(() => readState(request(cookie), callId)).toThrow();
});
