/** 应用工厂运行服务及分店授权。关停模型或新建功能不撤回已发布的营业入口。 */
import { isAbsolute } from "node:path";
import { factoryAgentConfig } from "./factory-agent";
import { factoryBrowserSocket } from "./factory-browser";
import { factoryConfigured } from "./factory-baserow";

/** 只允许连接部署者配置的私有运行管理套接字。 */
export function sqlSocket(): string | null {
  const path = process.env.FACTORY_SQL_SOCKET;
  return path && isAbsolute(path) && !path.includes("\0") ? path : null;
}

/** 生成可按试点门店编号开放。空白或未配置时仅保留已有项目。 */
export function canGenerate(shopId: string | null): boolean {
  const shops = process.env.FACTORY_SQL_SHOPS?.split(",").map(/** 去除配置分隔空格。 */ s => s.trim()).filter(Boolean);
  return !!shopId && !!sqlSocket() && !!factoryBrowserSocket() && !!factoryAgentConfig() && !!shops && (shops.includes("*") || shops.includes(shopId));
}

/** 独立判断工作台入口，不因旧表服务缺失而关闭本地应用。 */
export function factoryVisible(): boolean {
  return !!sqlSocket() || factoryConfigured();
}
