/** 门店页面与共享预检共用的正式账号通道校验。绑定库仍可由 Node 原生安装命令独立加载。 */
import { cameraAccess, type AccountIdentity } from "@/domain/account";
import { boundChannels } from "./access";

/** 调用方先核实经营归属。监控入口和门店共享预检共用本机绑定与账号通道范围的交集。 */
export function hasMonitorChannels(account: AccountIdentity, shop: string): boolean {
  const allowed = cameraAccess(account, shop);
  return boundChannels(shop).some(
    /** 未分配通道的门店不能通过快捷入口打开。 */ (id): boolean => allowed === null || allowed.includes(id),
  );
}
