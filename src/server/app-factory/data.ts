/**
 * 应用工厂的业务数据入口。根据门店和当前版本定位表，在服务端过滤列并重新读取实际保存结果。
 * 无外部可调用的表 ID、任意查询、删除或顾客端入口。
 */
import type { FactoryRow, FactorySpec } from "@/domain/app-factory/model";
import { RequestError } from "@/server/request";
import { factoryStorage, type FactoryTable } from "./baserow";
import { getApp, writeRow, type AppRecord, type Scope } from "./repository";
import { confirmRow, validateRow, visibleRow } from "./records";

/** 真实营业和草稿各自读取对应的快照，正式入口停用后拒绝读写。 */
function binding(app: AppRecord, live: boolean): { table: FactoryTable; spec: FactorySpec } {
  const { data } = app;
  if (live) {
    if (!data.active || !data.live || !data.production) throw new RequestError(403, "应用尚未启用或已经停用。");
    return { table: data.production, spec: data.live };
  }
  if (!data.draft) throw new RequestError(409, "草稿尚未搭建完成。");
  return { table: data.draft, spec: data.spec };
}

/** 只返回目标应用的一页数据，网络返回后再次确认应用版本没有切换。 */
export async function pageRows(scope: Scope, id: string, live: boolean, page: number, signal: AbortSignal):
  Promise<{ rows: FactoryRow[]; total: number }> {
  const app = getApp(scope, id);
  const { table, spec } = binding(app, live);
  const storage = factoryStorage(AbortSignal.any([signal, AbortSignal.timeout(30_000)]));
  const { rows, total } = await storage.list(table, page);
  const latest = getApp(scope, id);
  binding(latest, live);
  if (live ? latest.data.liveSince !== app.data.liveSince : latest.revision !== app.revision) throw new RequestError(409, "版本已更新，请重新打开列表。");
  return { rows: rows.map(/** 屏蔽回退遗留列。 */ (row): FactoryRow => visibleRow(spec, row)), total };
}

/** 试用、检查、正式写入的公共保存逻辑。增量只提交当前修改的键，其余字段仅用来对比。 */
export async function saveAndRead(storage: ReturnType<typeof factoryStorage>, table: FactoryTable, spec: FactorySpec,
  values: Record<string, string>, rowId?: number): Promise<FactoryRow> {
  const old = rowId ? await storage.get(table, rowId) : undefined;
  const expected = validateRow(spec, values, old);
  const changes: Record<string, string> = {};
  for (const key of Object.keys(values)) changes[key] = expected[key];
  const saved = await storage.save(table, old ? changes : expected, rowId);
  if (rowId && saved.id !== rowId) throw new RequestError(502, "记录标识不匹配，请刷新列表核对。");
  const actual = await storage.get(table, saved.id);
  confirmRow(expected, actual);
  return visibleRow(spec, actual);
}

/** 先占用写租约，核验通过后才允许向对应表提交。 */
export function saveRow(scope: Scope, id: string, revision: number, live: boolean, values: Record<string, string>,
  rowId?: number): Promise<FactoryRow> {
  return writeRow(scope, id, revision, live, /** 基于租约中的最新版本执行。 */ async (app): Promise<FactoryRow> => {
    const { table, spec } = binding(app, live);
    return saveAndRead(factoryStorage(AbortSignal.timeout(35_000)), table, spec, values, rowId);
  });
}
