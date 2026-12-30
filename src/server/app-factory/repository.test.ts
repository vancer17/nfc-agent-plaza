// @vitest-environment node
/** 使用独立门店库验证目录权限、任务领取、过期回执与请求去重。无模拟数据库。 */
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { templates } from "@/domain/app-factory/model";
import { createShop, withShopDb } from "@/server/shops/store";
import { claim, createApp, finish, getApp, listApps, renew, type Scope } from "./repository";
import { runAction } from "./lifecycle";

let dir: string, scope: Scope;

beforeEach(/** 每个用例建立新的登记门店。 */ (): void => {
  dir = mkdtempSync(join(tmpdir(), "factory-store-"));
  vi.stubEnv("SHOP_DATA_DIR", dir);
  const shop = createShop("merchant", { name: "测试洗衣店", category: "other" });
  scope = { owner: "merchant", shopId: shop.merchant.id };
});
afterEach(/** 只回收当前用例的临时文件。 */ (): void => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

it("跨账号与跨门店均不能读取，重放创建请求只得到同一草稿", /** 门店授权也包括目录。 */ (): void => {
  const request = randomUUID();
  const first = createApp(scope, templates.laundry, "洗衣单", request);
  expect(createApp(scope, templates.laundry, "洗衣单", request).id).toBe(first.id);
  expect(listApps(scope.owner, null)).toHaveLength(1);
  expect(listApps("other", null)).toHaveLength(0);
  const other = createShop("merchant", { name: "分店", category: "other" });
  expect(() => getApp({ ...scope, shopId: other.merchant.id }, first.id)).toThrow(/找不到/);
  expect(() => getApp({ ...scope, owner: "other" }, first.id)).toThrow(/找不到/);
  expect(first.shopName).toBe("测试洗衣店");
  expect(first).not.toHaveProperty("data");
  expect(first.task).not.toHaveProperty("prompt");
});

it("同一任务只领取一次，停止后不能被旧回执覆盖，重试不重建应用", /** 原子领取和版本控制。 */ (): void => {
  const first = createApp(scope, templates.laundry, "", randomUUID());
  const job = claim();
  if (!job) throw new Error("未领取");
  expect(claim()).toBeNull();
  expect(renew(job, "核对字段")).toBe(true);
  const stopped = runAction(scope, first.id, first.revision, "stop");
  expect(renew(job)).toBe(false);
  expect(finish(job)).toBe(false);
  expect(() => runAction(scope, first.id, first.revision, "retry")).toThrow(/已经更新/);
  const restarted = runAction(scope, first.id, stopped.revision, "retry");
  expect(restarted.task?.id).not.toBe(job.task.id);
  expect(restarted.id).toBe(first.id);
  expect(claim()?.task.id).toBe(restarted.task?.id);
});

it("被回收的租约不能提交发布，未成功的草稿也不能跳过核验", /** 进程退出后保留显式重试选择。 */ (): void => {
  const app = createApp(scope, templates.laundry, "", randomUUID());
  const job = claim();
  if (!job) throw new Error("未领取");
  withShopDb(/** 模拟进程失去租约。 */ db => db.prepare("UPDATE factory_apps SET lease_until=0 WHERE id=?").run(app.id));
  expect(finish(job)).toBe(false);
  expect(claim()).toBeNull();
  const current = getApp(scope, app.id);
  expect(current.data.task?.error).toContain("中断");
  expect(() => runAction(scope, app.id, current.revision, "publish")).toThrow(/重试/);
});

it("门店转属停止旧任务，同一经营者的其他门店仍能领取", /** 收回过期访问权和占用的执行槽。 */ (): void => {
  const first = createApp(scope, templates.laundry, "", randomUUID());
  const running = claim();
  if (!running) throw new Error("未领取");
  const second = createShop(scope.owner, { name: "第二家店", category: "other" });
  const next = createApp({ ...scope, shopId: second.merchant.id }, templates.book, "", randomUUID());
  withShopDb(/** 只修改独立测试库内的门店归属。 */ db =>
    db.prepare("UPDATE shops SET owner=? WHERE id=?").run("new-owner", scope.shopId));
  expect(renew(running)).toBe(false);
  expect(claim()?.app.id).toBe(next.id);
  expect(finish(running)).toBe(false);
  expect(() => getApp(scope, first.id)).toThrow(/找不到/);
});
