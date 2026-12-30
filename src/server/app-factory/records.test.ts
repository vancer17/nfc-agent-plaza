/** 登记字段、历史单据、回退和单选进度的契约测试。 */
import { expect, it } from "vitest";
import { assertCompatible, factorySpecSchema, templates } from "@/domain/app-factory/model";
import { confirmRow, exampleValues, validateRow, visibleRow } from "./records";

const initial = templates.laundry;
const next = factorySpecSchema.parse({ ...initial, fields: [...initial.fields,
  { key: "locker", label: "柜号", type: "text", required: false, internal: true }] });

it("兼容更新保留旧列，单字段修改不清空柜号，旧版不展示新增列", /** 核对更新与降级。 */ (): void => {
  assertCompatible(initial, next);
  const record = { id: 1, values: { ...exampleValues(initial, 0), locker: "C7" } };
  const after = validateRow(next, { status: "可取件" }, record);
  expect(after).toMatchObject({ locker: "C7", status: "可取件", amount: "58" });
  expect(visibleRow(initial, record).values).not.toHaveProperty("locker");
  expect(() => confirmRow(after, record)).toThrow(/不一致/);
  expect(() => assertCompatible(next, initial)).toThrow(/不能/);
});

it("拒绝不存在的日期、陌生列、非法状态、负数与改写单号", /** 防止绕过客户端校验。 */ (): void => {
  const row = { id: 2, values: exampleValues(initial, 1) };
  for (const [key, value] of Object.entries({ date: "2026-02-29", unknown: "x", status: "隐藏", code: "新号", amount: "-1", quantity: "1.8" })) {
    expect(() => validateRow(initial, { [key]: value }, row)).toThrow();
  }
});

it("模板必须保留核心键、明确列名与互斥状态", /** 识别与模型变更共用规则。 */ (): void => {
  for (const spec of Object.values(templates)) {
    expect(factorySpecSchema.parse(spec)).toEqual(spec);
    expect(exampleValues(spec).code).toMatch(/^CHECK-/);
    expect(factorySpecSchema.safeParse({ ...spec, fields: spec.fields.slice(1) }).success).toBe(false);
    expect(factorySpecSchema.safeParse({ ...spec, statuses: ["重复", "重复"] }).success).toBe(false);
  }
});
