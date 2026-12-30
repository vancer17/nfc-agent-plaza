// @vitest-environment node
/**
 * 显式指定独立 Baserow 测试库后执行真实发布验收。不可在营业数据库运行。
 * 每次使用不同应用标识，测试不调用删除整表的特权操作。
 */
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { suggestions, templates, type FactoryApp } from "@/domain/app-factory/model";
import { createShop } from "@/server/shops/store";
import { factoryStorage } from "./baserow";
import { checkDraft, publish, syncDraft } from "./build";
import { pageRows, saveRow } from "./data";
import { revise, runAction } from "./lifecycle";
import { claim, createApp, expose, finish, getApp, renew } from "./repository";

it.runIf(process.env.FACTORY_INTEGRATION === "1")("独立实例发布空表、追加列、保留旧单、回退并停用",
  /** 只使用虚构数据。租约续期与正式服务共用同一状态机。 */
  async (): Promise<void> => {
    const dir = mkdtempSync(join(tmpdir(), "factory-integration-"));
    vi.stubEnv("SHOP_DATA_DIR", dir);
    try {
      const owner = randomUUID();
      const shop = createShop(owner, { name: "洗护集成测试", category: "other" });
      const scope = { owner, shopId: shop.merchant.id };
      const first = createApp(scope, templates.laundry, "收衣", randomUUID());
      const signal = AbortSignal.timeout(160_000);
      const id = first.id;
      /** 每次领取均使用独立的连接，以免依赖进程内临时身份或缓存。 */
      async function step(action: "create" | "check" | "publish" | "modify", app: FactoryApp): Promise<FactoryApp> {
        if (action !== "create") runAction(scope, id, app.revision, action, suggestions.laundry);
        const job = claim();
        if (!job || job.task.action !== action) throw new Error("未按顺序领取");
        const storage = factoryStorage(signal);
        /** 报告阶段必须仍持有租约。 */
        function stage(text: string): void {
          if (!job || !renew(job, text)) throw new Error("租约丢失");
        }
        const before = job.app.data.spec;
        if (action === "modify" || action === "create") {
          if (action === "modify") revise(job.app, { ...before, fields: [...before.fields,
            { key: "pickup_date", type: "date", label: "预计取件日期", required: false, internal: false },
            { key: "locker", type: "text", label: "取件柜号", required: false, internal: true },
          ] }, suggestions.laundry);
          await syncDraft(storage, job.app, before, stage);
        } else if (action === "check") {
          await checkDraft(storage, job.app, false, stage);
          expect(job.app.data.check?.passed).toBe(true);
        } else await publish(storage, job.app, stage);
        expect(finish(job)).toBe(true);
        return expose(getApp(scope, id));
      }

      const draft = await step("create", first);
      expect((await pageRows(scope, id, false, 1, signal)).total).toBe(2);
      expect(() => runAction(scope, id, draft.revision, "publish")).toThrow(/检查/);
      const v1 = await step("publish", await step("check", draft));
      expect(v1.version).toBe(1);
      expect((await pageRows(scope, id, true, 1, signal)).total).toBe(0);
      const values = { code: "TEST013", customer: "试用", date: "2026-12-30", item: "风衣", status: "已收衣" };
      const row = await saveRow(scope, id, v1.revision, true, values);
      await expect(saveRow(scope, id, v1.revision, true, values)).rejects.toMatchObject({ status: 409 });
      const modified = await step("modify", v1);
      expect(modified.check).toBeNull();
      // 另一个标签页仅修改草稿时，正式工单仍允许按原正式版本保存。
      await saveRow(scope, id, v1.revision, true, { amount: "48" }, row.id);
      expect((await pageRows(scope, id, true, 1, signal)).rows[0].values).not.toHaveProperty("locker");
      const v2 = await step("publish", await step("check", modified));
      expect(v2.version).toBe(2);
      await expect(saveRow(scope, id, v1.revision, true, { amount: "1" }, row.id)).rejects.toMatchObject({ status: 409 });
      const updated = await saveRow(scope, id, v2.revision, true, { locker: "D3" }, row.id);
      expect(updated.values).toMatchObject({ ...values, locker: "D3", pickup_date: "" });
      const rollback = runAction(scope, id, v2.revision, "rollback");
      const earlier = await saveRow(scope, id, rollback.revision, true, { status: "可取件" }, row.id);
      expect(earlier.values).not.toHaveProperty("locker");
      const reactivated = await step("publish", await step("check", rollback));
      expect((await pageRows(scope, id, true, 1, signal)).rows[0].values).toMatchObject({ status: "可取件", locker: "D3" });
      runAction(scope, id, reactivated.revision, "pause");
      await expect(pageRows(scope, id, true, 1, signal)).rejects.toMatchObject({ status: 403 });
      expect((await pageRows(scope, id, false, 1, signal)).total).toBe(2);
    } finally {
      vi.unstubAllEnvs();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 180_000);
