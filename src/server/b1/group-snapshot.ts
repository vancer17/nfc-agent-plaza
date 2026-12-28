/** 同一经营者的跨店分析库。在一次业务库快照中逐店聚合，保持单店口径。 */
import { createHash } from "node:crypto";
import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import { dirname } from "node:path";
import { fillShopSnapshot, tables, upgradeTaskActivity, writeSnapshot } from "./host-snapshot";

const APPLICATION_ID = 0x42314752;
/** 跨店分析只开放经营维度，单店的位置资料和相册不进入共享分析文件。 */
const explanation = "跨店概况只提供名称、业态、营业时间和快照生成时间。跨店分析时以 shop_id 关联 store_profile 并按门店区分所有指标，不能按同名点位、机位或区域合并。先核对各店 coverage 和有效时段，缺测不得补零，跨店均值须按有效分母加权。";

export function groupScopeKey(owner: string, shopIds: readonly string[]): string {
  const signature = JSON.stringify([owner, [...shopIds].sort()]);
  return "all-" + createHash("sha256").update(signature).digest("hex").slice(0, 32);
}

/** 数据源可明确绑定经营者。会话仍使用随门店集合变化的 groupScopeKey。 */
export function ownerGroupKey(owner: string): string {
  return "owner-" + createHash("sha256").update(JSON.stringify(["owner", owner])).digest("hex").slice(0, 32);
}

/** 在单次读事务内复核经营者与完整门店集合，按各店归属导出匿名经营汇总。 */
export function refreshGroupSnapshot(
  sourceFile: string, targetFile: string, shopIds: string[], scopeKey: string, bindingKey: string = scopeKey,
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
      if (groupScopeKey(owner, shopIds) !== scopeKey || (bindingKey !== scopeKey && bindingKey !== ownerGroupKey(owner))) {
        throw new Error("分析门店范围与数据源不匹配。");
      }

      // 临时表在本连接中优先于 main 同名表。单店导出器只写临时表，主库提交前统一补齐维度。
      for (const [table, fields] of Object.entries(tables)) {
        const prefix = table === "store_profile" ? "scope_key TEXT NOT NULL, "
          : table === "metric_definitions" ? "" : "shop_id TEXT NOT NULL, ";
        target.exec(`CREATE TABLE IF NOT EXISTS main.${table} (${prefix}${fields});
          CREATE TEMP TABLE ${table} (${fields})`);
      }
      if (target.prepare("SELECT 1 FROM main.store_profile WHERE scope_key<>? LIMIT 1").get(bindingKey)) {
        throw new Error("分析数据文件已绑定其他门店范围。");
      }
      upgradeTaskActivity(target);
      for (const table of Object.keys(tables)) target.exec(`DELETE FROM main.${table}`);
      for (const shopId of shopIds) {
        for (const table of Object.keys(tables)) target.exec(`DELETE FROM temp.${table}`);
        fillShopSnapshot(source, target, dirname(sourceFile), shopId, now);
        target.prepare(`INSERT INTO main.store_profile(scope_key,shop_id,shop_name,category,business_hours,refreshed_at_utc)
          SELECT ?,shop_id,shop_name,category,business_hours,refreshed_at_utc FROM temp.store_profile`).run(bindingKey);
        for (const table of Object.keys(tables)) {
          if (table === "store_profile" || table === "metric_definitions" || table === "photo_inventory") continue;
          target.prepare(`INSERT INTO main.${table} SELECT ?, * FROM temp.${table}`).run(shopId);
        }
      }
      target.exec(`INSERT INTO main.metric_definitions SELECT * FROM temp.metric_definitions
        WHERE table_name NOT IN ('store_profile','photo_inventory')`);
      target.prepare("INSERT INTO main.metric_definitions VALUES ('store_profile',?)").run(explanation);
    },
  );
}
