/** 经营数据始终可读。只向工作台传递当前店铺可用的操作，不传递模型和数据源配置。 */
import "server-only";
import { groupBinding, shopBinding } from "./host-datasource";
import {getA1ServerConfig} from "@/config/server-env";
import { getServerRuntimeConfig } from "@/config/runtime";

export function diagnosisCapabilities(shopId:string) {
  const chatEnabled = Boolean(shopBinding(shopId) && getServerRuntimeConfig().b1.token);
  let workbookEnabled=false;
  try {
    workbookEnabled=Boolean(getA1ServerConfig().apiKey);
  } catch {
    // 报表模型配置无效时，仍然允许读取本店经营数据、对话和历史报表。
  }
  return {chatEnabled,workbookEnabled};
}

export function groupDiagnosisCapabilities(scopeKey: string) {
  const chatEnabled = Boolean(groupBinding(scopeKey) && getServerRuntimeConfig().b1.token);
  return { chatEnabled, workbookEnabled: false };
}
