// @vitest-environment node
/**
 * 真实 Baserow 的绑定保护、并发唯一性和增量修复验证。只允许显式指定一次性测试实例时运行。
 * 一次调用创建一个隔离草稿，不需要生产中禁止的删表、改列权限。
 */
import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { examples, templates } from "@/domain/app-factory/model";
import { factoryStorage } from "./baserow";

it.runIf(process.env.FACTORY_INTEGRATION === "1")("重试复用原表，拒绝错绑，唯一约束只允许同单号的一次新增",
  /** 两次独立写入争用同一单号，追加多行备注后回查原字段并比较实际结果。 */
  async (): Promise<void> => {
    const signal = AbortSignal.timeout(75_000);
    const storage = factoryStorage(signal);
    const name = "af_" + randomUUID().replaceAll("-", "") + "_draft";
    const draft = await storage.ensure(name, templates.pet);
    const retried = await factoryStorage(signal).ensure(name, templates.pet);
    expect(retried).toEqual(draft);
    const record = examples.pet[0];
    const writes = await Promise.allSettled([
      storage.save(draft, record), factoryStorage(signal).save(draft, record),
    ]);
    expect(writes).toContainEqual({ status: "rejected", reason: expect.objectContaining({ status: 409 }) });
    expect((await storage.list(draft, 1)).total).toBe(1);

    const shifted = { ...draft, columns: { ...draft.columns, item: draft.columns.customer } };
    await expect(storage.ensure(name, templates.pet, shifted)).rejects.toMatchObject({ status: 502 });
    await expect(storage.list({ ...draft, name: name.replace("_draft", "_live") }, 1)).rejects.toMatchObject({ status: 502 });
    await expect(storage.ensure(name.replace("_draft", "_live"), templates.pet, draft)).rejects.toMatchObject({ status: 502 });

    const extended = await storage.ensure(name, {
      ...templates.pet,
      fields: [...templates.pet.fields, { key: "care", type: "multiline", label: "每日照护记录", required: false, internal: true }],
    }, draft);
    const first = (await storage.list(extended, 1)).rows[0];
    expect(first.values).toEqual({ ...record, care: "" });
    const care = "早上已喂食\n下午补水";
    await storage.save(extended, { care }, first.id);
    expect((await storage.get(extended, first.id)).values).toEqual({ ...record, care });
    expect((await storage.get(draft, first.id)).values).toEqual(record);
  }, 90_000);
