/** 门店标定的几何、权限和发布生命周期测试。会话和 SQLite 均使用临时目录，不连接摄像头。 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST as unlock } from "@/app/api/merchant/monitor-session/route";
import * as routes from "@/app/api/merchant/shops/[id]/monitor/cameras/[cameraId]/rules/route";
import { isValidPolygon, monitorRuleSchema, type MonitorRule, type RuleSnapshot } from "@/domain/monitor-rules";
import { createShop } from "@/server/shops/store";
import { saveMonitorConfig } from "./repository";
import { acknowledgeRules, readRules } from "./rules";

const a = { x: 0, y: 0 };
const b = { x: 1, y: 0 };
const c = { x: 1, y: 1 };
const d = { x: 0, y: 1 };
const center = { x: 0.5, y: 0.5 };
const zone = { id: "front", name: "门厅", points: [a, b, c, d] };
const rule: MonitorRule = {
  width: 1920, height: 1080,
  line: { a, b, reverse: false },
  zones: [zone],
};

it("画面边界可绘制，区域可凹、可反向、可共线加点，门线和区域可独立存在或组合", () => {
  expect(isValidPolygon([a, b, c, center, d])).toBe(true);
  expect(isValidPolygon([d, c, b, { x: 0.5, y: 0 }, a])).toBe(true);
  for (const input of [rule, { ...rule, line: null }, { ...rule, zones: [] }]) {
    expect(monitorRuleSchema.parse(input)).toEqual(input);
  }
});

it("拒绝零长边、重复点、非相邻边接触、自交、共线回折、退化和画面外的多边形", () => {
  for (const points of [
    [], [a, b], [a, a, b, c], [a, b, c, d, a], [a, center, c],
    [a, b, { x: 0.5, y: 0 }, d], [a, b, c, { x: 0.5, y: 0 }, d],
    [a, c, b, { x: 0.4, y: 1 }], [a, b, { x: -0.1, y: 1 }], [a, b, { x: 0.2, y: NaN }],
  ]) {
    expect(isValidPolygon(points)).toBe(false);
  }
});

describe("单机位规则接口", () => {
  const owner = "rules-owner";
  const site = "http://site.test";
  const accessKey = "b".repeat(48);
  const camera = { id: "one", sourceId: "door", group: "前场", name: "正门", enabled: true };
  let directory: string;
  let shopId: string;
  let otherShopId: string;
  let cookie: string;

  /** 以相同的源标识模拟两家门店，撤销时只撤回本店入口。 */
  function setSources(includeDoor: boolean): void {
    const sources = [
      { shopId, id: "area", label: "店内", main: "rtsp://camera.test/area" },
      { shopId: otherShopId, id: "door", label: "另一家店", main: "rtsp://camera.test/other" },
    ];
    if (includeDoor) sources.push({ shopId, id: "door", label: "入口", main: "rtsp://camera.test/door" });
    writeFileSync(join(directory, "monitor", "config.json"), JSON.stringify({ accessKey, sources }), { mode: 0o600 });
  }

  /** 用实际配置仓储模拟商家停用或换绑机位。 */
  function setCamera(id: string, version: number, values: Partial<typeof camera> = {}): void {
    saveMonitorConfig(owner, id, { version, layout: 1, order: ["one"], cameras: [{ ...camera, ...values }] });
  }

  /** 以真实门店会话和路由参数调用规则接口，按需覆盖头部验证权限边界。 */
  function call(
    method: "GET" | "PUT" | "POST", body?: unknown, headers: Record<string, string> = {}, id = shopId, cameraId = "one",
  ): Promise<Response> {
    const request = new Request(`${site}/api/merchant/shops/${id}/monitor/cameras/${cameraId}/rules`, {
      method, body: JSON.stringify(body), headers: { "content-type": "application/json", origin: site, cookie, ...headers },
    });
    return routes[method](request, { params: Promise.resolve({ id, cameraId }) });
  }

  /** 读取成功响应并校验禁止缓存、私有源和访问码不外泄。 */
  async function snapshot(method: "GET" | "PUT" | "POST", body?: unknown): Promise<RuleSnapshot> {
    const response = await call(method, body);
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    const data = await response.text();
    expect(data).not.toContain(accessKey);
    expect(data).not.toContain("rtsp://");
    return JSON.parse(data);
  }

  beforeEach(async () => {
    directory = mkdtempSync(join(tmpdir(), "monitor-rules-"));
    vi.stubEnv("SHOP_DATA_DIR", directory);
    vi.stubEnv("DEMO_MERCHANT_OWNER", owner);
    shopId = createShop(owner, { name: "一店", category: "restaurant" }).merchant.id;
    otherShopId = createShop(owner, { name: "二店", category: "restaurant" }).merchant.id;
    mkdirSync(join(directory, "monitor"), { mode: 0o700 });
    setSources(true);
    setCamera(shopId, 0);
    setCamera(otherShopId, 0);
    const session = await unlock(new Request(site + "/api/merchant/monitor-session", {
      method: "POST", headers: { origin: site, "content-type": "application/json" }, body: JSON.stringify({ accessKey }),
    }));
    expect(session.status).toBe(200);
    cookie = session.headers.get("set-cookie")?.split(";")[0] ?? "";
    expect(cookie).toBeTruthy();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(directory, { recursive: true, force: true });
  });

  it("读写和发布均要求监控会话、同源、门店归属、启用机位与本店有效私有源", async () => {
    /** 即使不附加合法规则，越权请求也应先被鉴权拦截。 */
    async function denied(status: number, headers: Record<string, string> = {}, id = "one"): Promise<void> {
      for (const method of ["GET", "PUT", "POST"] as const) {
        const response = await call(method, undefined, headers, shopId, id);
        expect(response.status).toBe(status);
        expect(response.headers.get("Cache-Control")).toBe("private, no-store");
      }
    }
    await denied(401, { cookie: "" });
    await denied(403, { origin: "http://outside.test" });
    await denied(404, {}, "unknown");
    vi.stubEnv("DEMO_MERCHANT_OWNER", "another-owner");
    await denied(404);
    vi.stubEnv("DEMO_MERCHANT_OWNER", owner);
    setCamera(shopId, 1, { enabled: false });
    await denied(404);
    setCamera(shopId, 2);
    setSources(false);
    await denied(404);
  });

  it("相同机位名和源标识不跨店复用，机位换绑后只读取该源规则，旧源的确认失效", async () => {
    await snapshot("PUT", { version: 0, rule });
    const published = await snapshot("POST", { version: 1 });
    const other = await call("GET", undefined, {}, otherShopId);
    expect(await other.json()).toMatchObject({ version: 0, draft: null });
    setCamera(shopId, 1, { sourceId: "area" });
    expect(await snapshot("GET")).toEqual({ version: 0, draft: null, published: null, active: null, history: [] });
    expect(() => readRules(owner, shopId, "one", "door")).toThrow(/机位/);
    expect(() => acknowledgeRules(owner, shopId, "one", "door", 2, Date.now())).toThrow(/机位/);
    await snapshot("PUT", { version: 0, rule: { ...rule, line: null } });
    setCamera(shopId, 2);
    expect(await snapshot("GET")).toEqual(published);
  });

  it("画幅、几何和标识由服务端复核，禁止指定源、直接发布未保存内容或写入生效状态", async () => {
    for (const invalid of [
      { ...rule, width: 0 }, { ...rule, height: 1.2 }, { ...rule, line: { a, b: a, reverse: false } },
      { ...rule, line: { a, b: { x: 1.1, y: 0 }, reverse: false } },
      { ...rule, zones: [{ ...zone, points: [a, c, b, d] }] },
      { ...rule, zones: [zone, { ...zone, id: "two", name: " 门厅 " }] },
      { ...rule, zones: [zone, { ...zone, name: "重复标识" }] },
      { ...rule, zones: [{ ...zone, name: "rtsp://camera.test" }] }, { ...rule, sourceId: "area" },
    ]) {
      expect((await call("PUT", { version: 0, rule: invalid })).status).toBe(422);
    }
    expect((await call("PUT", { version: 0, rule, active: true })).status).toBe(422);
    expect((await call("POST", { version: 0, rule })).status).toBe(422);
    expect((await call("POST", { version: 0 })).status).toBe(422);
    const empty = await snapshot("PUT", { version: 0, rule: { ...rule, line: null, zones: [] } });
    expect(empty.published).toBeNull();
    expect((await call("POST", { version: empty.version })).status).toBe(422);
  });

  it("保存、发布按版本串行，重试不重复发布，只有当前发布版本能确认生效且不覆盖后续草稿", async () => {
    const saves = await Promise.all([call("PUT", { version: 0, rule }), call("PUT", { version: 0, rule })]);
    expect(saves.map(response => response.status).sort()).toEqual([200, 409]);
    expect((await call("POST", { version: 0 })).status).toBe(409);
    const published = await snapshot("POST", { version: 1 });
    const release = { version: 2, rule };
    expect(published).toEqual({ version: 2, draft: rule, published: release, history: [release], active: null });
    expect(await snapshot("POST", { version: 1 })).toEqual(published);
    expect(await snapshot("POST", { version: 2 })).toEqual(published);
    const draft = { ...rule, zones: [] };
    await snapshot("PUT", { version: 2, rule: draft });
    const at = Date.now();
    acknowledgeRules(owner, shopId, "one", "door", 2, at);
    acknowledgeRules(owner, shopId, "one", "door", 2, at + 500);
    const active = { ...release, at };
    expect(await snapshot("GET")).toEqual({ ...published, version: 3, draft, active });
    const second = await snapshot("POST", { version: 3 });
    expect(second).toMatchObject({ active, published: { version: 4, rule: draft } });
    expect(() => acknowledgeRules(owner, shopId, "one", "door", 2, at + 1000)).toThrow(/发布版本/);
    expect(() => acknowledgeRules(owner, shopId, "one", "door", 5, at + 1000)).toThrow(/发布版本/);
    expect(await snapshot("GET")).toEqual(second);
  });

  it("仅回滚最近十个发布版本，回滚作为新版幂等发布，保留超出历史窗口的生效记录", async () => {
    const at = Date.now();
    for (let i = 0; i < 11; i++) {
      await snapshot("PUT", { version: i * 2, rule: { ...rule, width: rule.width + i } });
      await snapshot("POST", { version: i * 2 + 1 });
      if (i === 0) acknowledgeRules(owner, shopId, "one", "door", 2, at);
    }
    const current = await snapshot("GET");
    expect(current.history.map(item => item.version)).toEqual([22, 20, 18, 16, 14, 12, 10, 8, 6, 4]);
    expect(current.active).toEqual({ version: 2, rule, at });
    expect((await call("POST", { version: 22, rollbackVersion: 2 })).status).toBe(422);
    const input = { version: 22, rollbackVersion: 4 };
    const rollback = await snapshot("POST", input);
    const restored = { ...rule, width: rule.width + 1 };
    expect(rollback).toMatchObject({ version: 23, draft: restored, published: { version: 23, rule: restored }, active: current.active });
    expect(rollback.history).toEqual([rollback.published, ...current.history.slice(0, 9)]);
    expect(await snapshot("POST", input)).toEqual(rollback);
    expect((await call("POST", { version: 22 })).status).toBe(409);
    expect((await call("POST", { version: 22, rollbackVersion: 8 })).status).toBe(409);
    acknowledgeRules(owner, shopId, "one", "door", 23, at + 1);
    expect((await snapshot("GET")).active).toEqual({ version: 23, rule: restored, at: at + 1 });
  });
});
