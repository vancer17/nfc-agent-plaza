/** 经营诊断只读工具授权。工作台按本轮凭证和实时门店归属核准快照，既有原生工具单独验证旧凭证。 */
import "server-only";
import { createHash, randomBytes } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { B1Period } from "@/domain/b1/evidence";
import { ShopError } from "@/server/shops/http";
import { withShopDb } from "@/server/shops/store";
import { currentRunScope, groupBindingKey, runContext } from "./group-scope";
import { holdsWorkerLease, type HostThread } from "./host-chat-store";
import { authorizedRun, storeContext } from "./run-snapshot";
import { groupBinding, shopBinding } from "./host-datasource";

/** 工作台在 Host 中注册的只读经营工具服务名。 */
export const storeToolServer = "b1_store";
export { storeToolHeader } from "@/domain/b1/execution";

/** 已通过当前轮授权的快照读取范围。跨店绑定键可以对应固定集合或当前经营者。 */
export interface StoreContext {
  period: B1Period;
  asOf: string;
  shopIds: string[];
  groupKey?: string;
  dataFile: string;
}

/** 在派发事务中签发经营凭证并返回跨店标志。续答只重绑原生任务持有的凭证，不返回明文或放宽限制。 */
export function openStoreAccess(
  db: DatabaseSync, thread: HostThread, resume: boolean, restricted: boolean,
): { token?: string; group: boolean } {
  const { id, lease, workerTicket, active, pending } = thread;
  const scope = db.prepare("SELECT owner FROM b1_host_sessions WHERE id=? AND lease=? AND until_ms>?")
    .get(id, lease, Date.now());
  if (!scope || !currentRunScope(db, String(scope.owner)) || !holdsWorkerLease(db, id, lease, workerTicket))
    throw new ShopError(403, "本轮工具授权已结束。");
  const group = groupBindingKey(String(scope.owner)) !== undefined;
  if (resume) {
    if (pending && active) {
      db.prepare(`UPDATE b1_store_access SET lease=?,worker_ticket=?,restricted=max(restricted,?),
        waiting_native=NULL,waiting_id=NULL WHERE session=? AND waiting_native=? AND waiting_id=?`)
        .run(lease, workerTicket ?? null, Number(restricted), id, active, pending.id);
    }
    return { group };
  }
  const token = randomBytes(32).toString("hex");
  db.prepare(`INSERT OR REPLACE INTO b1_store_access(session,token_hash,lease,worker_ticket,restricted) VALUES(?,?,?,?,?)`)
    .run(id, createHash("sha256").update(token).digest("hex"), lease, workerTicket ?? null, Number(restricted));
  return { token, group };
}

/** 每次经营工具读取前，用独立摘要核对活跃租约，再从当前门店归属和绑定解析可读范围。 */
export function nativeStoreContext(token: string | null): StoreContext {
  if (token?.startsWith("run_")) return withShopDb(
    /** 业务轮次使用只属于本次尝试的授权快照。 */
    (db: DatabaseSync): StoreContext => storeContext(authorizedRun(db, token)),
  );
  if (!token || !/^[a-f0-9]{64}$/.test(token)) throw new ShopError(403, "此工具需要当前经营会话授权。");
  const digest = createHash("sha256").update(token).digest("hex");
  return withShopDb(
    /** 从业务库校验本轮的经营权限，返回快照查询所需的范围和统计截止时间。 */
    (db: DatabaseSync): StoreContext => {
      if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='b1_store_access'").get())
        throw new ShopError(403, "本轮工具授权已结束。");
      const row = db.prepare(`SELECT a.session,a.lease,a.worker_ticket,a.restricted,s.owner,s.shop,s.datasource,s.period,s.as_of
        FROM b1_store_access a JOIN b1_host_sessions s ON s.id=a.session AND s.lease=a.lease
        WHERE a.token_hash=? AND s.until_ms>?`).get(digest, Date.now());
      if (!row || !holdsWorkerLease(db, String(row.session), String(row.lease), row.worker_ticket === null ? undefined : String(row.worker_ticket)))
        throw new ShopError(403, "本轮工具授权已结束。");
      if (row.restricted) throw new ShopError(403, "经营者限定本轮只使用所选资料，暂不查询门店经营数据。");
      const { shop, group } = runContext(String(row.owner), String(row.shop));
      const binding = group ? groupBinding(group.bindingKey) : shopBinding(shop.merchant.id);
      if (!binding || binding.datasourceId !== row.datasource) throw new ShopError(403, "本轮经营数据源授权已失效。");
      return {
        period: row.period === "lastWeek" ? "lastWeek" : "week", asOf: String(row.as_of),
        shopIds: group?.ids ?? [shop.merchant.id], groupKey: group?.bindingKey, dataFile: binding.dataFile,
      };
    },
  );
}
