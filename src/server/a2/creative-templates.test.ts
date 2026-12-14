/** 验证匿名会话母版的范围、幂等导入和写入边界。 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { GET, POST } from "@/app/api/a2/creative-templates/route";
import { identity } from "./http";
import { createShop, saveShop } from "@/server/shops/store";
import type { CreativeTemplate } from "@/domain/a2/creative-templates";

let directory: string;
let shopId: string;
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "a2-creative-templates-"));
  vi.stubEnv("SHOP_DATA_DIR", join(directory, "shops"));
  vi.stubEnv("A2_DATA_DIR", join(directory, "content"));
  const draft = createShop("manager", { name: "创作测试店", category: "restaurant" });
  shopId = saveShop("manager", draft.merchant.id, { ...draft, status: "active", enabledApps: ["a2"] }).merchant.id;
});
afterEach(() => { vi.unstubAllEnvs(); rmSync(directory, { recursive: true, force: true }); });

const original: CreativeTemplate = { id: "local-one", name: "午饭", style: "生活随拍", brief: "先看窗边，再拍桌面", shopName: true };
function call(cookie = "", change?: object, origin = "https://shop.test") {
  const request = new Request("https://shop.test/api/a2/creative-templates?shopId=" + shopId, {
    ...(change ? { method: "POST", body: JSON.stringify(change) } : {}),
    headers: { cookie, origin, "Content-Type": "application/json" },
  });
  return change ? POST(request) : GET(request);
}

it("旧母版按原ID幂等导入，重试不覆盖之后保存的版本，另一会话没有这些设置", async () => {
  const cookie = identity(new Request("https://shop.test/api/a2/library"), true).cookie!.split(";")[0];
  const opened = await call(cookie);
  expect((await opened.json()).templates).toEqual([]);
  const imported = await call(cookie, { action: "import", templates: [original] });
  expect(imported.status).toBe(200);
  expect((await imported.json()).templates).toEqual([original]);
  const revised = { ...original, brief: "已经改为夜景" };
  expect((await call(cookie, { action: "save", template: revised })).status).toBe(200);
  const retried = await call(cookie, { action: "import", templates: [original, original] });
  expect((await retried.json()).templates).toEqual([revised]);
  const otherCookie = identity(new Request("https://shop.test/api/a2/library"), true).cookie!.split(";")[0];
  const other = await call(otherCookie);
  expect((await other.json()).templates).toEqual([]);
  expect((await (await call(otherCookie, { action: "delete", id: original.id })).json()).templates).toEqual([]);
  expect((await (await call(cookie)).json()).templates).toEqual([revised]);
  expect((await (await call(cookie, { action: "delete", id: original.id })).json()).templates).toEqual([]);
});

it("未建立会话、跨站保存和非法模板不能写入", async () => {
  expect((await call("", { action: "save", template: original })).status).toBe(401);
  const cookie = identity(new Request("https://shop.test/api/a2/library"), true).cookie!.split(";")[0];
  expect((await call(cookie, { action: "save", template: original }, "https://elsewhere.test")).status).toBe(403);
  expect((await call(cookie, { action: "save", template: { ...original, style: "不存在的风格" } })).status).toBe(422);
  expect((await (await call(cookie)).json()).templates).toEqual([]);
});
