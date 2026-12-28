/** 经营诊断的门店授权。业务会话保存真实经营者与范围键，写入和订阅期间按当前归属重算。 */
import "server-only";
import type { B1Processor } from "@/domain/b1/chat";
import type { DatabaseSync } from "node:sqlite";
import { requireOwnedShop, withShopDb } from "@/server/shops/store";
import { ShopError, shopIdentity } from "@/server/shops/http";
import { diagnosisCapabilities } from "./capabilities";
import { groupScopeKey } from "./group-snapshot";

/** 根据已授权的页面门店生成集合标识。空集合不能发起经营问答。 */
export function groupPageScope(
  owner: string, shops: readonly { id: string }[],
): { clientKey: string; chatEnabled: boolean; processor?: B1Processor } {
  const ids = shops.map(
    /** 只取门店标识参与范围计算，名称和门店顺序不影响归属。 */
    (shop: { id: string }): string => shop.id,
  );
  const { chatEnabled, processor } = diagnosisCapabilities();
  return { clientKey: groupScopeKey(owner, ids), chatEnabled: ids.length > 0 && chatEnabled, processor };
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
