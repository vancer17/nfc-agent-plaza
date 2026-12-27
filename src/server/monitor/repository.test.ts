/** 门店监控仓储回归。使用临时门店库验证自动机位、历史布局兼容、并发控制和门店隔离。 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { MonitorLayoutInput } from "@/domain/monitor";
import { createShop, getShop, withShopDb } from "@/server/shops/store";
import { configSchema, type PrivateMonitorConfig } from "./config";
import { readMonitorConfig, saveMonitorLayout } from "./repository";

const owner = "monitor-owner";
const layout: MonitorLayoutInput = { version: 0, layout: 2, order: ["cam2", "cam1"] };
let directory: string;

/** 模拟真实边缘清单，来源 ID 和迁移前机位编号有意不同。 */
function inventory(shopId: string, count = 2): PrivateMonitorConfig {
  return configSchema.parse({
    accessKey: "b".repeat(48),
    sources: Array.from({ length: count }, /** 按清单先后顺序添加源。 */ (_, i) => ({
      shopId, id: "src" + (i + 1), cameraId: "cam" + (i + 1), label: "画面 " + (i + 1),
      main: "rtsp://camera.test/" + i,
    })),
  });
}

beforeEach(/** 使用独立门店库。 */ () => {
  directory = mkdtempSync(join(tmpdir(), "shop-monitor-"));
  vi.stubEnv("SHOP_DATA_DIR", directory);
});
afterEach(/** 清理测试门店库。 */ () => {
  vi.unstubAllEnvs();
  rmSync(directory, { recursive: true, force: true });
});

it("首次读取自动生成双屏，保存分屏不改变门店资料或其他门店的布局", () => {
  const shop = createShop(owner, { name: "临街店", category: "restaurant" });
  const other = createShop(owner, { name: "二店", category: "restaurant" });
  const id = shop.merchant.id;
  const auth = inventory(id);
  expect(readMonitorConfig(owner, id, auth)).toMatchObject({ version: 0, order: ["cam1", "cam2"], layout: 2 });
  const saved = saveMonitorLayout(owner, id, auth, layout);
  expect(saved).toMatchObject({ ...layout, version: 1 });
  expect(readMonitorConfig(owner, id, auth)).toEqual(saved);
  expect(readMonitorConfig(owner, other.merchant.id, auth)).toMatchObject({ version: 0, cameras: [], order: [] });
  expect(getShop(id)).toEqual(shop);
  expect(() => readMonitorConfig("other-owner", id, auth)).toThrow(expect.objectContaining({ status: 404 }));
  expect(() => saveMonitorLayout("other-owner", id, auth, layout)).toThrow(expect.objectContaining({ status: 404 }));
  expect(readMonitorConfig(owner, id, auth)).toEqual(saved);
});

it("历史记录仅恢复顺序与布局，重新保存后不含机位字段，新增画面自动扩屏", () => {
  const id = createShop(owner, { name: "临街店", category: "restaurant" }).merchant.id;
  const auth = inventory(id);
  const original = readMonitorConfig(owner, id, auth);
  const legacy = { ...original, ...layout, version: 5, cameras: original.cameras.map(
    /** 已废弃的记录包含过期名字和停用状态。 */ c => ({ ...c, name: "旧名字", enabled: false }),
  ) };
  withShopDb(/** 注入旧版数据库中的完整机位和布局快照。 */ db =>
    db.prepare("INSERT INTO monitor_configs(shop,owner,payload) VALUES(?,?,?)").run(id, owner, JSON.stringify(legacy)));
  expect(readMonitorConfig(owner, id, auth)).toEqual({ ...original, ...layout, version: 5 });
  saveMonitorLayout(owner, id, auth, { ...layout, version: 5, layout: 1 });
  const row = withShopDb(/** 验证数据库中仅落盘布局。 */ db =>
    db.prepare("SELECT payload FROM monitor_configs WHERE shop=? AND owner=?").get(id, owner));
  expect(JSON.parse(String(row?.payload))).toEqual({ ...layout, version: 6, layout: 1 });
  expect(readMonitorConfig(owner, id, auth).layout).toBe(1);
  expect(readMonitorConfig(owner, id, inventory(id, 3))).toMatchObject({ layout: 4, order: ["cam2", "cam1", "cam3"] });
  expect(readMonitorConfig(owner, id, inventory(id, 5)).layout).toBe(6);
  expect(readMonitorConfig(owner, id, inventory(id, 11)).layout).toBe(9);
});

it("两个窗口先后保存，陈旧版本不能重排画面或恢复已撤下的来源", () => {
  const id = createShop(owner, { name: "临街店", category: "restaurant" }).merchant.id;
  const auth = inventory(id);
  const first = saveMonitorLayout(owner, id, auth, layout);
  const one = inventory(id, 1);
  const second = saveMonitorLayout(owner, id, one, { version: first.version, layout: 1, order: ["cam1"] });
  expect(second.version).toBe(2);
  expect(() => saveMonitorLayout(owner, id, one, { ...layout, version: first.version }))
    .toThrow(expect.objectContaining({ status: 409 }));
  expect(readMonitorConfig(owner, id, one)).toEqual(second);
});
