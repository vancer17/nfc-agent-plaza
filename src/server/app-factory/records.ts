/**
 * 工厂登记表数据契约。预览、核验和正式写入使用同一校验，行只投影当前版本的字段。
 * 物理表允许存在旧版本暂不使用的列，更新时不得将这些列置空。
 */
import { randomUUID } from "node:crypto";
import { examples, type FactoryField, type FactoryRow, type FactorySpec } from "@/domain/app-factory/model";
import { RequestError } from "@/server/request";

/** 拒绝无效日期、非有限金额和非法状态，内部标记不改变经营者写权限。 */
function validValue(f: FactoryField, value: string, spec: FactorySpec): boolean {
  if (!value) return !f.required;
  if (value.includes("\0")) return false;
  if (f.type === "status") return spec.statuses.includes(value);
  if (f.type === "date") {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
    const parsed = new Date(value);
    return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
  }
  if (f.type === "number") {
    if (!/^\d{1,8}(\.\d{1,2})?$/.test(value)) return false;
    if (f.key === "quantity") return Number.isInteger(Number(value)) && Number(value) > 0;
    return true;
  }
  return value.length <= (f.key === "code" ? 48 : f.type === "multiline" ? 2000 : 120);
}

/** 保存时合并编辑增量，拒绝越过版本白名单的字段，防止覆盖旧单或改掉单号。 */
export function validateRow(spec: FactorySpec, input: Record<string, string>, old?: FactoryRow): Record<string, string> {
  const result: Record<string, string> = {};
  for (const f of spec.fields) {
    const value = (input[f.key] ?? old?.values[f.key] ?? "").trim();
    if (!validValue(f, value, spec)) throw new RequestError(400, "请检查「" + f.label + "」的值和格式。");
    if (f.key === "code" && old && old.values.code !== value) throw new RequestError(409, "已登记的单号不能修改。");
    result[f.key] = value;
  }
  for (const key of Object.keys(input)) {
    if (!Object.hasOwn(result, key)) throw new RequestError(400, "表单包含不在当前版本中的字段，请刷新后重试。");
  }
  return result;
}

/** 回退时只读出旧版可见字段，兼容未填写的新增列。 */
export function visibleRow(spec: FactorySpec, row: FactoryRow): FactoryRow {
  const values: Record<string, string> = {};
  for (const f of spec.fields) values[f.key] = row.values[f.key] ?? "";
  return { id: row.id, values };
}

/** 以回读值校验提交效果，不能把上游成功提示视作业务成功。 */
export function confirmRow(values: Record<string, string>, actual: FactoryRow): void {
  for (const [key, value] of Object.entries(values)) {
    if ((actual.values[key] ?? "") !== value) throw new RequestError(502, "重新读取记录时发现内容不一致，请先刷新列表核对。");
  }
}

/** 缺少同名示例或商户调整了字段类型时，按字段类型生成可验证的虚构值。 */
function testValue(f: FactoryField, spec: FactorySpec): string {
  if (f.type === "date") return "2027-01-04";
  if (f.type === "number") return "2";
  if (f.type === "status") return spec.statuses[0];
  return f.type === "multiline" ? "样例照护\n仅用于核验" : "示例";
}

/** 内置样例与检查单均不使用真实客资。检查单使用独立单号覆盖所有新增字段。 */
export function exampleValues(spec: FactorySpec, index?: number): Record<string, string> {
  const sample = index === undefined ? undefined : examples[spec.kind][index];
  const values: Record<string, string> = {};
  for (const f of spec.fields) {
    const candidate = sample?.[f.key] ?? "";
    values[f.key] = sample && validValue(f, candidate, spec) ? candidate : testValue(f, spec);
  }
  if (!sample) values.code = "CHECK-" + randomUUID();
  return validateRow(spec, values);
}
