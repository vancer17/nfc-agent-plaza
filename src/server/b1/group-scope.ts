/** 跨店上下文仅由服务端枚举。会话与任务复用现有表，单店的 owner / shop / datasource 三元组保持不变。 */
import "server-only";
import { listOwnedShops, requireOwnedShop } from "@/server/shops/store";
import { ShopError, shopIdentity } from "@/server/shops/http";
import { groupDiagnosisCapabilities } from "./capabilities";
import type { DatabaseSync } from "node:sqlite";
import { groupScopeKey, ownerGroupKey } from "./group-snapshot";
import { groupBinding, shopDatasourceId } from "./host-datasource";

const prefix = "b1:all:";
/** 固定清单优先。允许动态开店的绑定只在当前经营者下查找。 */
function bindingKey(merchant: string, key: string) {
  return groupBinding(key) ? key : ownerGroupKey(merchant);
}
function parseNamespace(owner: string) {
  const [key, encoded] = owner.slice(prefix.length).split(":");
  return { key, merchant: Buffer.from(encoded || "", "base64url").toString() };
}

export function groupPageScope(owner: string, shops: readonly { id: string }[]) {
  const clientKey = groupScopeKey(owner, shops.map(s => s.id));
  return { clientKey, chatEnabled: shops.length > 0 && groupDiagnosisCapabilities(bindingKey(owner, clientKey)).chatEnabled };
}

function groupContext(merchant: string, key: string) {
  const shops = listOwnedShops(merchant);
  const ids = shops.map(s => s.merchant.id).sort();
  if (!ids.length || groupScopeKey(merchant, ids) !== key) {
    throw new ShopError(409, "可查看的门店已变更，请刷新后再试。");
  }
  // 既有会话表要求真实门店外键。仅用排序首项维持外键，绝不用它选择经营数据。
  // 以独立的会话命名空间隔开单店接口、资料空间与任务幂等键。
  const owner = prefix + key + ":" + Buffer.from(merchant).toString("base64url");
  const shop = shops.find(s => s.merchant.id === ids[0])!;
  return { owner, shop, group: { ids, key, bindingKey: bindingKey(merchant, key) } };
}

export function chatContext(request: Request, shopId?: string) {
  const { owner } = shopIdentity(request);
  if (shopId !== undefined) return { owner, shop: requireOwnedShop(owner, shopId) };
  const q = new URL(request.url).searchParams;
  const keys = q.getAll("scopeKey");
  if (keys.length !== 1 || q.has("shop") || q.has("shopId") || q.has("datasource")) {
    throw new ShopError(400, "请从所有门店重新进入经营诊断。");
  }
  return groupContext(owner, keys[0]);
}

/** 后台恢复不能依赖请求上下文，也不能沿用授权已经变化的任务。 */
export function runContext(owner: string, shopId: string) {
  if (!owner.startsWith(prefix)) return { shop: requireOwnedShop(owner, shopId), group: undefined };
  const { merchant, key } = parseNamespace(owner);
  const context = groupContext(merchant, key);
  if (owner !== context.owner || shopId !== context.shop.merchant.id) throw new ShopError(403, "门店范围无效。");
  return context;
}

/** 权限中途改变时同时终止旧 SSE 的读取，不能仅检查发起请求时的权限。 */
export function currentRunScope(db: DatabaseSync, owner: string) {
  if (!owner.startsWith(prefix)) return true;
  const { merchant, key } = parseNamespace(owner);
  const ids = db.prepare("SELECT id FROM shops WHERE owner=?").all(merchant).map(row => String(row.id));
  return ids.length > 0 && groupScopeKey(merchant, ids) === key;
}

export function groupBindingKey(owner: string) {
  if (!owner.startsWith(prefix)) return;
  const { merchant, key } = parseNamespace(owner);
  return bindingKey(merchant, key);
}

export function historyDatasource(owner: string, shopId: string) {
  const key = groupBindingKey(owner);
  return (key ? groupBinding(key)?.datasourceId : shopDatasourceId(shopId)) || "";
}

export function groupDatasource(key: string) {
  const source = groupBinding(key);
  if (!source) throw new ShopError(503, "当前门店范围尚未接入经营诊断数据源。");
  return source.datasourceId;
}
