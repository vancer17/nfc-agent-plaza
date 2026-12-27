/** 评价与出片共用的故障提示权限。顾客请求即使带过期经营凭据也不改变原业务归属。 */
import "server-only";
import { resolveMerchantContext } from "@/server/merchant-context";
import { RequestError } from "@/server/request";
import { requireOwnedShop } from "./store";

/** 仅核验当前登录账号能否管理本店。未登录或其他门店的调用者只获取顾客提示。 */
export function canDiagnoseGeneration(request: Request, shopId: string): boolean {
  try {
    requireOwnedShop(resolveMerchantContext(request).owner, shopId);
    return true;
  } catch (error) {
    if (error instanceof RequestError && (error.status === 401 || error.status === 404)) return false;
    throw error;
  }
}
