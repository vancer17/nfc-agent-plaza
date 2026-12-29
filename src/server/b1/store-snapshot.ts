/**
 * B1 经营工具的只读快照访问。单次调用在同一读事务中核对授权范围和统计数据，
 * 单店表不带门店列，跨店表必须逐店过滤。工具参数不参与表名和字段选择。
 */
import { DatabaseSync, type SQLInputValue, type SQLOutputValue } from "node:sqlite";
import { ShopError } from "@/server/shops/http";
import type { tables } from "./shop-snapshot";
import { withShopDb } from "@/server/shops/store";
import { authorizedRun, storeContext, type StoreContext } from "./run-snapshot";

/** 依据快照主表的绑定键区分单店和跨店，即使当前经营者只有一家店也按真实结构查询。 */
function groupedSnapshot(db: DatabaseSync): boolean {
  return Boolean(db.prepare("SELECT 1 FROM pragma_table_info('store_profile') WHERE name='scope_key'").get());
}

/** 为已经按内部标识区分的门店或观测分配本次回执内唯一的展示名，不用于统计关联。 */
export function displayLabel(name: string, used: Set<string>): string {
  let label = name;
  for (let i = 2; used.has(label); i++) label = name + "（同名 " + i + "）";
  used.add(label);
  return label;
}

/** 从当前租约解析门店，验证快照的归属和完整集合后，将只读连接、名称与会话范围交给本次查询。 */
export function withStoreSnapshot(
  token: string,
  read: (db: DatabaseSync, shops: ReadonlyMap<string, string>, context: StoreContext) => string,
): string {
  const context = withShopDb(
    /** 读取前再次核对租约、数据范围与实时归属。 */
    (db: DatabaseSync): StoreContext => storeContext(authorizedRun(db, token)),
  );
  const db = new DatabaseSync(context.dataFile, { readOnly: true });
  try {
    db.exec("PRAGMA query_only=ON; BEGIN");
    const grouped = groupedSnapshot(db);
    const changed = "门店范围与本轮数据不符，请刷新后重试。";
    if (grouped !== (context.groupKey !== undefined)) throw new ShopError(409, changed);
    const columns = grouped ? "scope_key,shop_id,shop_name" : "shop_id,shop_name";
    const remaining = new Set(context.shopIds);
    const shops = new Map<string, string>();
    const labels = new Set<string>();
    for (const row of db.prepare("SELECT " + columns + " FROM store_profile ORDER BY shop_id").iterate()) {
      const id = String(row.shop_id);
      if (row.scope_key !== context.groupKey || !remaining.delete(id)) throw new ShopError(409, changed);
      shops.set(id, displayLabel(String(row.shop_name), labels));
    }
    if (remaining.size || !shops.size) throw new ShopError(409, changed);
    return read(db, shops, context);
  } finally {
    db.close();
  }
}

/** 按快照类型限定行的门店归属，逐行产出已选字段，避免把整个监控明细表装入内存。 */
export function shopQuery(
  db: DatabaseSync,
  table: Exclude<keyof typeof tables, "store_profile">,
  shopId: string,
  select: string,
  tail: string,
  params: SQLInputValue[] = [],
): Iterable<Record<string, SQLOutputValue>> {
  const grouped = groupedSnapshot(db);
  // 门店使用独立的具名绑定，避免和 SELECT 中的统计截止、WHERE 中的起止端点错位。
  const sql = "SELECT " + select + " FROM " + table + " WHERE " + (grouped ? "shop_id=$shop AND " : "") + tail;
  const statement = db.prepare(sql);
  return grouped ? statement.iterate({ $shop: shopId }, ...params) : statement.iterate(...params);
}

/** 将经营工具的可用性、结论、数据和覆盖缺口编码为单条 MCP 文本回执。 */
export function result(
  status: "ready" | "partial" | "unavailable",
  summary: string,
  data: unknown,
  limitations: string[],
  coverage?: object,
  truncated?: boolean,
): string {
  return JSON.stringify({ status, summary, data, limitations, coverage, truncated });
}
