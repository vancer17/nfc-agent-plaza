/** 在隔离 SQLite 中联通公开 HTTP 契约和经营端统计读取。 */
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { GET, PATCH, POST } from "@/app/api/a3/cards/[cardId]/route";
import { memberRules, type MemberResponse } from "@/domain/a3/member";
import type { MerchantCategory } from "@/domain/a1/schema";
import { createShop, saveShop } from "@/server/shops/store";
import { readMemberRecords } from "./members";

let directory: string;
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "agent-plaza-member-"));
  vi.stubEnv("SHOP_DATA_DIR", directory);
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(directory, { recursive: true, force: true });
});

function openShop(category: MerchantCategory = "restaurant") {
  const draft = createShop("operator", { name: "测试门店", category });
  const point = { ...draft.cards[0], pointLabel: "临窗桌台" };
  return saveShop("operator", draft.merchant.id, { ...draft, status: "active", enabledApps: ["a3"],
    cards: [point, { ...point, pointId: randomUUID(), cardId: "", pointLabel: "收银台" }] });
}

function call(cardId: string, method: "GET" | "POST" | "PATCH", cookie = "", data?: unknown, origin = "https://shop.test") {
  const request = new Request("https://shop.test/api/a3/cards/" + cardId, {
    method, headers: { cookie, origin, "content-type": "application/json" }, body: data === undefined ? undefined : JSON.stringify(data),
  });
  return { GET, POST, PATCH }[method](request, { params: Promise.resolve({ cardId }) });
}

async function bootstrap(card: string) {
  const response = await call(card, "GET");
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toContain("no-store");
  const cookie = response.headers.get("set-cookie")!;
  expect(cookie).toContain("HttpOnly");
  expect(cookie).toContain("Secure");
  expect(cookie).toContain("Path=/api/a3/cards");
  const body: MemberResponse = await response.json();
  expect(body.member).toBeNull();
  return { cookie: cookie.split(";")[0], rules: body.rules };
}

it("未配置时使用通用偏好题，自定义问题和选项后生成新的规则版本", () => {
  const rules = memberRules();
  expect(rules.version).toMatch(/^preference-/);
  expect(rules.frequency.options.map(option => option.id)).toEqual(["first", "rare", "monthly", "weekly"]);
  expect(rules.preference.options.map(option => option.label)).toEqual(["品质", "服务", "环境", "价格"]);
  const custom = memberRules({ question: "你最喜欢本店哪一点？", options: [
    { id: "one", label: "产品" }, { id: "two", label: "人员" },
  ] });
  expect(custom.preference).toMatchObject({ question: "你最喜欢本店哪一点？" });
  expect(custom.preference.options.map(option => option.id)).toEqual(["one", "two"]);
  expect(custom.version).not.toBe(rules.version);
});

it("同浏览器跨点位只开一张卡；首次归因与当前偏好可分别复核，重试不会覆盖后续编辑", async () => {
  const shop = openShop();
  const [first, second] = shop.cards.map(point => point.cardId);
  const { cookie, rules } = await bootstrap(first);
  expect(readMemberRecords([shop])).toEqual([]);
  const chosen = { ruleVersion: rules.version, frequencyId: "weekly", preferenceId: "quality" };
  const joins = await Promise.all([call(first, "POST", cookie, chosen), call(first, "POST", cookie, chosen)]);
  for (const response of joins) expect(response.status).toBe(200);
  const original = (await joins[0].json() as MemberResponse).member!;
  expect((await joins[1].json()).member.id).toBe(original.id);
  expect((await (await call(second.toLowerCase(), "GET", cookie)).json()).member.id).toBe(original.id);
  const edit = { ...chosen, preferenceId: "service", revision: original.revision };
  const changed = await call(second, "PATCH", cookie, edit);
  expect(changed.status).toBe(200);
  const updated = (await changed.json() as MemberResponse).member!;
  expect(updated).toMatchObject({ id: original.id, revision: 2, joinedAt: original.joinedAt, firstPointLabel: "临窗桌台" });
  expect((await (await call(second, "PATCH", cookie, edit)).json()).member).toEqual(updated);
  expect((await call(second, "PATCH", cookie, { ...edit, preferenceId: "value" })).status).toBe(409);
  expect((await (await call(first, "POST", cookie, chosen)).json()).member).toEqual(updated);
  expect((await call(second, "POST", cookie, { ...chosen, frequencyId: "first" })).status).toBe(409);
  const records = readMemberRecords([shop]);
  expect(records).toHaveLength(1);
  expect(records[0]).toMatchObject({ shopId: shop.merchant.id, cardId: first, pointLabel: "临窗桌台",
    first: { frequency: { id: "weekly" }, preference: { id: "quality", label: "品质" } },
    current: { preference: { id: "service", label: "服务" } } });
  const otherGuest = await bootstrap(second);
  expect((await call(second, "POST", otherGuest.cookie, chosen)).status).toBe(200);
  expect(readMemberRecords([shop])).toHaveLength(2);
});

it("同一浏览器跨店独立，拒绝越店选项、第三方请求和来自旧表单的提交", async () => {
  const a = openShop();
  const b = openShop("internet_cafe");
  const { cookie, rules } = await bootstrap(a.cards[0].cardId);
  const card = b.cards[0].cardId;
  const opened = await call(card, "GET", cookie);
  expect((await opened.json()).member).toBeNull();
  const guest = opened.headers.get("set-cookie")!.split(";")[0];
  const input = { ruleVersion: "old-version", frequencyId: "first", preferenceId: "quality" };
  expect((await call(card, "POST", cookie, input)).status).toBe(401);
  expect((await call(card, "POST", guest, input)).status).toBe(409);
  expect((await call(card, "POST", guest, { ...input, ruleVersion: rules.version, preferenceId: "missing" })).status).toBe(422);
  expect((await call(card, "POST", guest, { ...input, tag: "外部标签" })).status).toBe(422);
  expect((await call(card, "POST", guest, input, "https://elsewhere.test")).status).toBe(403);
  expect((await call(card, "POST", guest, { ...input, ruleVersion: rules.version })).status).toBe(200);
  expect(readMemberRecords([a])).toEqual([]);
  expect(readMemberRecords([b])).toHaveLength(1);
});

it("关闭 A3、暂停门店或移除点位后拒绝直达和写入，经营者仍可追查开卡快照", async () => {
  const shop = openShop();
  const [first, second] = shop.cards;
  const { cookie, rules } = await bootstrap(first.cardId);
  const chosen = { ruleVersion: rules.version, frequencyId: "weekly", preferenceId: "quality" };
  expect((await call(first.cardId, "POST", cookie, chosen)).status).toBe(200);
  const changed = saveShop("operator", shop.merchant.id, { ...shop, cards: [second] });
  expect((await call(first.cardId, "PATCH", cookie, { ...chosen, revision: 1 })).status).toBe(404);
  const closed = saveShop("operator", shop.merchant.id, { ...changed, enabledApps: [] });
  expect((await call(second.cardId, "GET", cookie)).status).toBe(404);
  expect((await call(second.cardId, "POST", cookie, chosen)).status).toBe(409);
  const paused = saveShop("operator", shop.merchant.id, { ...closed, status: "paused", enabledApps: ["a3"] });
  expect((await call(second.cardId, "PATCH", cookie, { ...chosen, revision: 1 })).status).toBe(409);
  expect(readMemberRecords([paused])[0]).toMatchObject({ cardId: first.cardId, pointLabel: "临窗桌台" });
});


it("临时凭证到期后不能修改旧记录，重新进入创建新会话，门店已提交记录保留", async () => {
  vi.stubEnv("ANONYMOUS_SESSION_TTL_HOURS", "1");
  const now = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  const shop = openShop();
  const card = shop.cards[0].cardId;
  const { cookie, rules } = await bootstrap(card);
  const chosen = { ruleVersion: rules.version, frequencyId: "weekly", preferenceId: "quality" };
  const joined = await call(card, "POST", cookie, chosen);
  const original = (await joined.json() as MemberResponse).member!;
  clock.mockReturnValue(now + 3600 * 1000 + 1);
  expect((await call(card, "PATCH", cookie, { ...chosen, revision: original.revision })).status).toBe(401);
  const reopened = await call(card, "GET", cookie);
  expect((await reopened.json()).member).toBeNull();
  expect(reopened.headers.get("set-cookie")!.split(";")[0]).not.toBe(cookie);
  expect(readMemberRecords([shop])).toHaveLength(1);
  expect(readMemberRecords([shop])[0].id).toBe(original.id);
  clock.mockRestore();
});
