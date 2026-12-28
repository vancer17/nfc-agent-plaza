/** 经营诊断的门店授权。业务会话保存真实经营者与范围键，写入和订阅期间按当前归属重算。 */
import "server-only";
import type { DatabaseSync } from "node:sqlite";
import type { ShopConfig } from "@/domain/shops";
import { requireOwnedShop, withShopDb } from "@/server/shops/store";
import { ShopError, shopIdentity } from "@/server/shops/http";
import { diagnosisCapabilities } from "./capabilities";
import { groupScopeKey, ownerGroupKey } from "./group-snapshot";
import { groupBinding } from "./host-datasource";

/** 根据已授权的页面门店生成集合标识。空集合不能发起经营问答。 */
export function groupPageScope(
  owner: string, shops: readonly { id: string }[],
): { clientKey: string; chatEnabled: boolean } {
  const ids = shops.map(
    /** 只取门店标识参与范围计算，名称和门店顺序不影响归属。 */
    (shop: { id: string }): string => shop.id,
  );
  return { clientKey: groupScopeKey(owner, ids), chatEnabled: ids.length > 0 && diagnosisCapabilities().chatEnabled };
}

/** 区分所有门店的集合键与单店编号，只有单店会话能访问工作簿和文件空间。 */
export function isGroupScope(scope: string): boolean {
  return scope.startsWith("all-");
}

/** 在当前业务库连接内重新枚举经营者的全部门店，返回与请求范围完全匹配的有序清单。 */
function groupIds(db: DatabaseSync, owner: string, scope: string): string[] | null {
  const ids: string[] = [];
  for (const row of db.prepare("SELECT id FROM shops WHERE owner=? ORDER BY id").iterate(owner)) ids.push(String(row.id));
  return ids.length && groupScopeKey(owner, ids) === scope ? ids : null;
}

/** 复核会话和任务保存的授权范围；单店转手或跨店集合变化时立即失效。 */
export function currentScope(db: DatabaseSync, owner: string, scope: string): boolean {
  if (isGroupScope(scope)) return groupIds(db, owner, scope) !== null;
  return Boolean(db.prepare("SELECT 1 FROM shops WHERE owner=? AND id=?").get(owner, scope));
}

/** 从登录身份和单店路径或跨店集合键解析业务范围，门店清单只来自服务端。 */
export function chatContext(
  request: Request, shopId?: string,
): { owner: string; scope: string; shopIds: string[] } {
  const { owner } = shopIdentity(request);
  if (shopId !== undefined) {
    requireOwnedShop(owner, shopId);
    return { owner, scope: shopId, shopIds: [shopId] };
  }
  const query = new URL(request.url).searchParams;
  const keys = query.getAll("scopeKey");
  if (keys.length !== 1 || query.has("shop") || query.has("shopId") || query.has("datasource")) {
    throw new ShopError(400, "请从所有门店重新进入经营诊断。");
  }
  const scope = keys[0];
  const shopIds = withShopDb(
    /** 对浏览器提交的集合标识验证归属，拒绝过期或伪造的门店集合。 */
    (db: DatabaseSync): string[] | null => groupIds(db, owner, scope),
  );
  if (!shopIds) throw new ShopError(409, "可查看的门店已变更，请刷新后再试。");
  return { owner, scope, shopIds };
}

// 旧工具凭证仍通过合成经营者解析绑定。等原生工具入口退出后一并移除该分支。
const prefix = "b1:all:";
/** 固定清单优先。允许动态开店的绑定只在当前经营者下查找。 */
function bindingKey(merchant: string, key: string): string {
  return groupBinding(key) ? key : ownerGroupKey(merchant);
}

/** 读取旧凭证所绑定的真实经营者和原始集合键，用于验证旧原生工具请求。 */
function parseNamespace(owner: string): { key: string; merchant: string } {
  const [key, encoded] = owner.slice(prefix.length).split(":");
  return { key, merchant: Buffer.from(encoded || "", "base64url").toString() };
}

/** 旧经营工具仅接受原映射中绑定的单店或完整门店集合。业务会话使用真实经营者和范围键。 */
export function runContext(
  owner: string, shopId: string,
): { shop: ShopConfig; group?: { ids: string[]; key: string; bindingKey: string } } {
  if (!owner.startsWith(prefix)) return { shop: requireOwnedShop(owner, shopId) };
  const { merchant, key } = parseNamespace(owner);
  const ids = withShopDb(
    /** 重新计算旧凭证的集合，失效后不能回退到占位门店。 */
    (db: DatabaseSync): string[] | null => groupIds(db, merchant, key),
  );
  if (!ids) throw new ShopError(409, "可查看的门店已变更，请刷新后再试。");
  if (owner !== prefix + key + ":" + Buffer.from(merchant).toString("base64url") || shopId !== ids[0])
    throw new ShopError(403, "门店范围无效。");
  return { shop: requireOwnedShop(merchant, shopId), group: { ids, key, bindingKey: bindingKey(merchant, key) } };
}

/** 在原生工具签发事务内复核旧跨店命名空间，避免沿用已失效的门店清单。 */
export function currentRunScope(db: DatabaseSync, owner: string): boolean {
  if (!owner.startsWith(prefix)) return true;
  const { merchant, key } = parseNamespace(owner);
  return groupIds(db, merchant, key) !== null;
}

/** 为旧原生工具解析跨店绑定键，单店凭证不返回集合绑定。 */
export function groupBindingKey(owner: string): string | undefined {
  if (!owner.startsWith(prefix)) return;
  const { merchant, key } = parseNamespace(owner);
  return bindingKey(merchant, key);
}
