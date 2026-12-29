/** 首次开户的局域网边界。仅信任回环 HTTPS 代理明确传递的单个客户端，历史站点仍需本机认领。 */
import "server-only";
import { readFileSync, statSync } from "node:fs";
import { BlockList, isIPv4 } from "node:net";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { getServerRuntimeConfig } from "@/config/runtime";
import { configSchema } from "../monitor/config";

/** 要求整个网段落在 RFC 1918 私网内，避免过宽的掩码包含公网客户端。 */
function privateSubnet(cidr: string): BlockList | null {
  const [network, bits] = cidr.split("/");
  const prefix = Number(bits);
  const [first, second] = network.split(".").map(Number);
  const minimum = first === 10 ? 8 : first === 172 && second >= 16 && second <= 31 ? 12
    : first === 192 && second === 168 ? 16 : null;
  if (!minimum || prefix < minimum) return null;
  const subnet = new BlockList();
  subnet.addSubnet(network, prefix);
  return subnet;
}

/** 直连来源由 peer.ts 在接收请求时覆盖。代理须同时覆盖 Host、协议及两个客户端地址头。 */
function trustedRequest(headers: Headers, origin: string, cidr: string, writing: boolean): boolean {
  if (headers.get("x-plaza-local-peer") !== "1" || headers.has("forwarded")) return false;
  const client = headers.get("x-real-ip") ?? "";
  if (!isIPv4(client) || client !== headers.get("x-forwarded-for")) return false;
  const subnet = privateSubnet(cidr);
  if (!subnet?.check(client)) return false;
  const site = new URL(origin);
  return site.protocol === "https:" && site.origin === origin && isIPv4(site.hostname) && subnet.check(site.hostname)
    && headers.get("host") === site.host && headers.get("x-forwarded-host") === site.host
    && headers.get("x-forwarded-proto") === "https"
    && (!headers.has("x-forwarded-port") || headers.get("x-forwarded-port") === (site.port || "443"))
    && ((!writing && !headers.has("origin")) || headers.get("origin") === origin);
}

/** 排除 SQLite 内部表、开户限流、匿名会话和启动时写入的统计起点，其他表只探测首行。 */
function hasRecords(db: DatabaseSync): boolean {
  const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT GLOB 'sqlite_*'").all();
  for (const { name } of tables) {
    if (name === "auth_attempts" || name === "anonymous_sessions" || name === "a1_task_coverage") continue;
    if (typeof name !== "string" || !/^[a-zA-Z0-9_]+$/.test(name)) return true;
    if (db.prepare('SELECT 1 FROM "' + name + '" LIMIT 1').get()) return true;
  }
  return false;
}

/** 只读检查独立业务库，未安装对应服务时不创建空文件。 */
function hasHistory(path: string): boolean {
  if (!statSync(path, { throwIfNoEntry: false })) return false;
  const db = new DatabaseSync(path, { readOnly: true });
  try { return hasRecords(db); } finally { db.close(); }
}

/** 页面与注册事务使用同一判断。文件、地址或数据库异常均保留本机恢复入口。 */
export function allowLanSetup(db: DatabaseSync, headers: Headers, writing: boolean): boolean {
  const { identity, storage, monitor } = getServerRuntimeConfig();
  if (!identity.lanSetupCidr) return false;
  try {
    if (!trustedRequest(headers, identity.customerPublicOrigin, identity.lanSetupCidr, writing)) return false;
    if (hasRecords(db) || hasHistory(join(storage.a2DataDir, "library.sqlite"))
        || hasHistory(join(storage.shopDataDir, "monitor", "traffic.sqlite"))) return false;
    const file = statSync(monitor.privateConfigPath, { throwIfNoEntry: false });
    if (!file) return true;
    if (!file.isFile() || file.size > 1024 * 1024) return false;
    return configSchema.parse(JSON.parse(readFileSync(monitor.privateConfigPath, "utf8"))).sources.length === 0;
  } catch {
    return false;
  }
}
