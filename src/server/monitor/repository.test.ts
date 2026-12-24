/** 门店监控仓储回归。使用临时门店库验证版本冲突、经营范围与门店资料隔离。 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { MonitorConfig } from "@/domain/monitor";
import { createShop, getShop } from "@/server/shops/store";
import { readMonitorConfig, saveMonitorConfig } from "./repository";

const owner = "monitor-owner";
const config: MonitorConfig = {
  version: 0, layout: 2,
  cameras: [
    { id: "cam1", name: "入口", sourceId: "door", group: "门厅", enabled: true },
    { id: "cam2", name: "店内", sourceId: "area", group: "前场", enabled: true },
  ],
  order: ["cam2", "cam1"],
};
let directory: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "shop-monitor-"));
  vi.stubEnv("SHOP_DATA_DIR", directory);
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(directory, { recursive: true, force: true });
});

it("保存分屏后可重新读取，不改变门店资料，也不影响同经营范围内的其他店", () => {
  const shop = createShop(owner, { name: "临街店", category: "restaurant" });
  const other = createShop(owner, { name: "二店", category: "restaurant" });
  const id = shop.merchant.id;
  const empty = readMonitorConfig(owner, id);
  expect(empty).toMatchObject({ version: 0, cameras: [], order: [] });
  const saved = saveMonitorConfig(owner, id, config);
  expect(saved).toEqual({ ...config, version: 1 });
  expect(readMonitorConfig(owner, id)).toEqual(saved);
  expect(readMonitorConfig(owner, other.merchant.id)).toEqual(empty);
  expect(getShop(id)).toEqual(shop);
  expect(() => readMonitorConfig("other-owner", id)).toThrow(expect.objectContaining({ status: 404 }));
  expect(() => saveMonitorConfig("other-owner", id, config)).toThrow(expect.objectContaining({ status: 404 }));
  expect(readMonitorConfig(owner, id)).toEqual(saved);
});

it("两个窗口先后保存，陈旧版本不能重排画面或恢复已删除的机位", () => {
  const id = createShop(owner, { name: "临街店", category: "restaurant" }).merchant.id;
  const first = saveMonitorConfig(owner, id, config);
  const second = saveMonitorConfig(owner, id, { ...first, layout: 1, cameras: [first.cameras[0]], order: ["cam1"] });
  expect(second.version).toBe(2);
  expect(() => saveMonitorConfig(owner, id, { ...first, layout: 9 })).toThrow(expect.objectContaining({ status: 409 }));
  expect(readMonitorConfig(owner, id)).toEqual(second);
  expect(saveMonitorConfig(owner, id, { ...second, layout: 6 }).version).toBe(3);
});
