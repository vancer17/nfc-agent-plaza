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
import { createShop, getShop, getShopStorefrontEntry, saveShop } from "@/server/shops/store";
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
    merchant: { ...draft.merchant, address: "未授权的地址", description: "未授权的描述" } });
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

it("无项目也可接待，线上与实体点位不会共享指引或泄露内部描述", () => {
  const { entry, id, current } = publish();
  const { store } = establish(entry);
  expect(store).toMatchObject({ name: "工坊", pointDetail: "这里是入口", address: "", items: [], allowSelection: false });
  expect(JSON.stringify(store)).not.toContain("未授权");
  expect(establish({ cardId: getShopStorefrontEntry(id)!.card.cardId }).store.pointDetail).toBe("");
  expect(current).toMatchObject({ published: true, hasChanges: false });
  expect(getShop(id)?.enabledApps).toEqual(["a1", "a5"]);
});

it("草稿与公开资料独立，旧表单、跨店项目、空资料不能发布，更新资料或停用后立即撤销会话", () => {
  const { entry, id, profile, current } = publish();
  const { callId, guest } = establish(entry);
  expect(() => readSettings("other", id)).toThrow();
  expect(() => updateSettings(owner, id, { ...current, publish: true, profile: {
    ...profile, items: [{ id: "unknown", detail: "", price: { kind: "none" } }],
  } })).toThrow(/项目/);
  expect(() => updateSettings(owner, id, { ...current, publish: true, profile: { ...profile, introduction: "" } })).toThrow(/先提供/);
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
  const preview = await connect(request(cookie, entry));
  expect(preview.status).toBe(200);
  const { callId } = await preview.json();
  expect(authorizeAudio(request(cookie), callId, "asr").publicReplies).toEqual([]);
  await auth(request(cookie, {}), { params: Promise.resolve({ action: "logout" }) });
  expect(() => readState(request(cookie), callId)).toThrow();
});
