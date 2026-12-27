/** 在工作台所在机器用 Node 24 运行。只读取当前经营者的门店，输出供 DataBridge 注册的分析库。 */
import { statSync } from "node:fs";
import { registerHooks } from "node:module";
import { extname, isAbsolute, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

const sourceRoot = fileURLToPath(new URL("../../src/", import.meta.url));

/**
 * 将 Next.js 的 `@/` 源码别名和省略扩展名的相对导入转换为 Node 可直接加载的模块地址。
 * @param {string} specifier 当前导入说明符。
 * @param {{ parentURL?: string }} context Node 模块解析上下文。
 * @param {(specifier: string, context: { parentURL?: string }) => unknown} nextResolve 下一个模块解析器。
 * @returns {unknown} Node 模块解析结果。
 */
function resolveProjectModule(specifier, context, nextResolve) {
  if (specifier === "server-only") return nextResolve("next/dist/compiled/server-only/empty.js", context);
  if (specifier.startsWith("@/")) {
    const target = resolve(sourceRoot, specifier.slice(2));
    return nextResolve(pathToFileURL(extname(target) ? target : target + ".ts").href, context);
  }
  if (context.parentURL?.endsWith(".ts") && specifier.startsWith(".") && !extname(specifier)) {
    return nextResolve(specifier + ".ts", context);
  }
  return nextResolve(specifier, context);
}

// 此脚本在 Node 服务端执行，沿用 Next.js 的路径别名、扩展名补全和服务端标记。
registerHooks({
  resolve: resolveProjectModule,
});

async function run() {
  const { values: { list, group, "owner-group":ownerGroup, shop, out, username } } = parseArgs({ options: {
    list: { type:"boolean" }, group: { type:"boolean" }, "owner-group": { type:"boolean" },
    shop: { type:"string" }, out: { type:"string" }, username: { type:"string" },
  } });
  if ([list, group, ownerGroup, shop].filter(Boolean).length !== 1 || (list ? out !== undefined : !out || !isAbsolute(out))) {
    throw new Error("请使用 --list、--owner-group --out <绝对路径>、--group --out <绝对路径> 或 --shop <门店ID> --out <绝对路径>。");
  }
  const { getServerRuntimeConfig } = await import("../../src/config/runtime.ts");
  const { refreshShopSnapshot } = await import("../../src/server/b1/host-snapshot.ts");
  const { groupScopeKey, ownerGroupKey, refreshGroupSnapshot } = await import("../../src/server/b1/group-snapshot.ts");
  const config = getServerRuntimeConfig();
  const source = resolve(config.storage.shopDataDir, "shops.sqlite");
  const db = new DatabaseSync(source, { readOnly:true });
  // 运维脚本没有浏览器会话。未指定账号时兼容原导出任务，显式指定时严禁回退到旧归属。
  let owner = config.identity.demoMerchantOwner || "demo-merchant";
  let shopIds;
  try {
    if (username !== undefined) {
      const registered = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='users'").get()
        && db.prepare("SELECT owner_key FROM users WHERE username=?").get(username.trim());
      if (!registered) throw new Error("未找到指定的正式账号。");
      owner = registered.owner_key;
    }
    shopIds = db.prepare("SELECT id FROM shops WHERE owner=? ORDER BY id").all(owner).map(row => row.id);
  } finally { db.close(); }
  if (!shopIds.length) throw new Error("当前经营者没有门店，请核对工作台的服务环境。");
  const scopeKey = groupScopeKey(owner, shopIds);
  const bindingKey = group ? scopeKey : ownerGroupKey(owner);
  if (list) return { scopeKey, bindingKey, shopIds };
  if (group || ownerGroup) {
    refreshGroupSnapshot(source, out, shopIds, scopeKey, bindingKey);
  } else {
    if (!shopIds.includes(shop)) throw new Error("门店不在当前经营范围内。");
    refreshShopSnapshot(source, out, shop);
  }
  const scope = group || ownerGroup ? { scopeKey, bindingKey, shopIds } : { shopId:shop };
  return { ...scope, dataFile:out, bytes:statSync(out).size };
}

try {
  console.log(JSON.stringify(await run()));
} catch (error) {
  console.error("导出失败，" + error.message);
  process.exitCode = 1;
}
