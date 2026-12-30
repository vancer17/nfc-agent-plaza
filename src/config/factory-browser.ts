/** 应用工厂的离线浏览器地址。网络不可用时照常受理开发，无浏览器时禁止假通过。 */
import { isAbsolute } from "node:path";

/** 只能使用部署环境提供的独立浏览器套接字，禁止降级到 Web 宿主。 */
export function factoryBrowserSocket(): string | null {
  const path = process.env.FACTORY_BROWSER_SOCKET;
  return path && isAbsolute(path) && !path.includes("\0") ? path : null;
}
