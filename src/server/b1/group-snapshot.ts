/** 同一经营者的跨店分析库。在一次业务库快照中逐店聚合，保持单店口径。 */
import { createHash } from "node:crypto";
import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import { dirname } from "node:path";
import { createSnapshotTables, fillShopSnapshot, tables, writeSnapshot } from "./shop-snapshot";

const APPLICATION_ID = 0x42314752;
/** 按经营者与完整门店集合固定跨店范围，授权变化时旧范围失效。 */
export function groupScopeKey(owner: string, shopIds: readonly string[]): string {
  const signature = JSON.stringify([owner, [...shopIds].sort()]);
  return "all-" + createHash("sha256").update(signature).digest("hex").slice(0, 32);
}

/** 在单次读事务内复核经营者与完整门店集合，按各店归属导出匿名经营汇总。 */
export function refreshGroupSnapshot(
  sourceFile: string, targetFile: string, shopIds: string[], scopeKey: string,
): void {
  if (!scopeKey.trim() || !shopIds.length || new Set(shopIds).size !== shopIds.length || shopIds.some(
    /** 拒绝缺失的门店标识，避免导出不完整集合。 */
    (id: string): boolean => !id.trim(),
  )) {
    throw new Error("分析门店范围无效。");
  }
  writeSnapshot(sourceFile, targetFile, APPLICATION_ID,
    /** 按本次读取的同一时刻汇总各店，并仅向跨店主表写入获准的数据。 */
    (source: DatabaseSync, target: DatabaseSync, now: Date): void => {
      // 在实际导出的读事务内再次核对完整集合，阻止旧会话在门店增减后继续向共享源写入。
      const owner = source.prepare("SELECT owner FROM shops WHERE id=?").get(shopIds[0])?.owner;
      if (typeof owner !== "string" || !owner.trim()) throw new Error("分析门店不存在或没有经营者。");
      const owned = source.prepare("SELECT id FROM shops WHERE owner=?").all(owner);
      const requested = new Set(shopIds);
      if (owned.length !== shopIds.length || owned.some(
        /** 核对实际归属，拒绝混入其他经营者的门店或遗漏本店。 */
        (row: Record<string, SQLOutputValue>): boolean => !requested.has(String(row.id)),
      )) {
        throw new Error("经营者的门店范围已变更，请刷新后重试。");
      }
      if (groupScopeKey(owner, shopIds) !== scopeKey) {
        throw new Error("分析门店范围与数据源不匹配。");
      }

      // 临时表在本连接中优先于 main 同名表。单店导出器只写临时表，主库提交前统一补齐维度。
      createSnapshotTables(target, true);
      for (const [table, fields] of Object.entries(tables)) target.exec(`CREATE TEMP TABLE ${table} (${fields})`);
      if (target.prepare("SELECT 1 FROM main.store_profile WHERE scope_key<>? LIMIT 1").get(scopeKey)) {
        throw new Error("分析数据文件已绑定其他门店范围。");
      }
      for (const table of Object.keys(tables)) target.exec(`DELETE FROM main.${table}`);
      for (const shopId of shopIds) {
        for (const table of Object.keys(tables)) target.exec(`DELETE FROM temp.${table}`);
        fillShopSnapshot(source, target, dirname(sourceFile), shopId, now);
        target.prepare(`INSERT INTO main.store_profile(scope_key,shop_id,shop_name,category,business_hours,refreshed_at_utc)
          SELECT ?,shop_id,shop_name,category,business_hours,refreshed_at_utc FROM temp.store_profile`).run(scopeKey);
        for (const table of Object.keys(tables)) {
          if (table === "store_profile") continue;
          target.prepare(`INSERT INTO main.${table} SELECT ?, * FROM temp.${table}`).run(shopId);
        }
      }
    },
  );
}
