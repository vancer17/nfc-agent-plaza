/** 数据源选择完全由服务端配置决定。调用方另行校验归属和授权范围。 */
import "server-only";
import { readFileSync, statSync } from "node:fs";
import { createConnection } from "node:net";
import { join, isAbsolute, resolve } from "node:path";
import { z } from "zod";
import type { ShopConfig } from "@/domain/shops";
import { getServerRuntimeConfig } from "@/config/runtime";
import { shopDataRoot } from "@/server/shops/store";
import { ShopError } from "@/server/shops/http";
import { refreshShopSnapshot } from "./host-snapshot";
import { refreshGroupSnapshot } from "./group-snapshot";

const absolutePath = z.string().refine(isAbsolute);
const binding = z.strictObject({
  datasourceId: z.string().trim().min(1),
  dataFile: absolutePath,
  socket: absolutePath.optional(),
});
type Binding = z.infer<typeof binding>;
const bindings = z.strictObject({
  shops: z.record(z.string().min(1), binding).optional(),
  groups: z.record(z.string().min(1), binding).optional(),
});

function lookup(kind: "shops" | "groups", key: string): Binding | undefined {
  const config = getServerRuntimeConfig().b1;
  const legacy = config.hostShopId && binding.safeParse({
    datasourceId: config.hostDatasourceId,
    dataFile: config.hostDataFile,
    socket: config.hostSnapshotSocket || undefined,
  }).data;
  if (config.hostBindings.trim()) {
    try {
      const parsed = bindings.parse(JSON.parse(config.hostBindings));
      const entries = parsed[kind];
      if (entries && Object.hasOwn(entries, key)) {
        const selected = entries[key];
        // 每个范围独占一个文件和数据源，禁止跨范围共用后覆盖彼此的内容。
        const all = [...Object.values(parsed.shops ?? {}), ...Object.values(parsed.groups ?? {})];
        if (legacy && !Object.hasOwn(parsed.shops ?? {}, config.hostShopId!)) all.push(legacy);
        if (all.some(other => other !== selected && (other.datasourceId === selected.datasourceId ||
          resolve(other.dataFile) === resolve(selected.dataFile)))) return;
        return selected;
      }
    } catch {
      // 配置未完成时不为新增门店启用会话，仍保留原有的单店绑定。
    }
  }
  if (kind === "shops" && key === config.hostShopId && legacy) return legacy;
}

export function shopBinding(shopId: string) {
  return lookup("shops", shopId);
}

export function groupBinding(scopeKey: string) {
  return lookup("groups", scopeKey);
}

/** 历史会话和报表仅需已有数据源标识，即使导出文件暂时不可用也能读取。 */
export function shopDatasourceId(shopId: string): string | undefined {
  const config = getServerRuntimeConfig().b1;
  return shopBinding(shopId)?.datasourceId ??
    (shopId === config.hostShopId ? config.hostDatasourceId || undefined : undefined);
}

function requireShopBinding(shopId: string) {
  const selected = shopBinding(shopId);
  if (!selected) throw new ShopError(503, "本店尚未接入经营诊断数据源。");
  return selected;
}

export function hostDatasource(shop: ShopConfig): string {
  return requireShopBinding(shop.merchant.id).datasourceId;
}

// 异机部署可配置私有 Unix 套接字。只传刚刚刷新的分析库，接收端独立校验归属并提交事务。
async function publishSnapshot(path:string, file:string, scope:{shopId:string}|{scopeKey:string}, datasourceId:string, signal?:AbortSignal) {
  try {
    if (!isAbsolute(path) || statSync(file).size > 64 * 1024 * 1024) throw new Error();
    const data=readFileSync(file);
    const header=JSON.stringify({...scope,datasourceId,bytes:data.length})+"\n";
    await new Promise<void>((resolve,reject)=>{
      const socket=createConnection({path,signal:signal?AbortSignal.any([signal,AbortSignal.timeout(30_000)]):AbortSignal.timeout(30_000)});
      let result="";
      socket.once("error",reject);
      socket.once("connect",()=>{socket.write(header);socket.end(data);});
      socket.on("data",chunk=>{
        result+=chunk;
        if (result.length>3) socket.destroy(new Error());
      });
      socket.once("close",()=>{if(result==="OK\n")resolve();else reject(new Error());});
    });
  } catch {
    signal?.throwIfAborted();
    throw new ShopError(503,"暂时无法同步门店经营数据，请稍后重试。");
  }
}

export async function prepareHostShop(shop:ShopConfig,signal?:AbortSignal):Promise<string> {
  const shopId = shop.merchant.id;
  const { datasourceId, dataFile, socket } = requireShopBinding(shopId);
  signal?.throwIfAborted();
  refreshShopSnapshot(join(shopDataRoot(), "shops.sqlite"), dataFile, shopId);
  if (socket) await publishSnapshot(socket, dataFile, { shopId }, datasourceId, signal);
  return datasourceId;
}

export async function prepareGroupHost(shopIds: string[], scopeKey: string, signal?: AbortSignal, bindingKey = scopeKey): Promise<string> {
  const selected = groupBinding(bindingKey);
  if (!selected) throw new ShopError(503, "当前门店范围尚未接入经营诊断数据源。");
  const { datasourceId, dataFile, socket } = selected;
  signal?.throwIfAborted();
  refreshGroupSnapshot(join(shopDataRoot(), "shops.sqlite"), dataFile, shopIds, scopeKey, bindingKey);
  if (socket) await publishSnapshot(socket, dataFile, { scopeKey: bindingKey }, datasourceId, signal);
  return datasourceId;
}
