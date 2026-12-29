/** 单轮快照导出入口。仅接收受理时固定的经营范围，不加载工作台其他配置。 */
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

/**
 * 以工作台传入的经营者复核范围，并在导出读事务内再次校验归属。
 * @returns {Promise<{ scope: string }>} 已核实的范围。
 */
async function run() {
  const { values: { scope, out } } = parseArgs({ options: { scope: { type: "string" }, out: { type: "string" } } });
  const { SHOP_DATA_DIR: root, B1_SNAPSHOT_OWNER: owner } = process.env;
  if (!owner || !root || !isAbsolute(root) || !scope || !out || !isAbsolute(out)) throw new Error("缺少快照导出参数。");
  const source = resolve(root, "shops.sqlite");
  if (scope.startsWith("all-")) {
    const { groupScopeKey, refreshGroupSnapshot } = await import("../../src/server/b1/group-snapshot.ts");
    using db = new DatabaseSync(source, { readOnly: true });
    const ids = [];
    for (const row of db.prepare("SELECT id FROM shops WHERE owner=? ORDER BY id").iterate(owner)) ids.push(String(row.id));
    if (!ids.length || groupScopeKey(owner, ids) !== scope) throw new Error("经营范围已变化。");
    refreshGroupSnapshot(source, out, ids, scope);
  } else {
    const { refreshShopSnapshot } = await import("../../src/server/b1/shop-snapshot.ts");
    refreshShopSnapshot(source, out, scope, owner);
  }
  return { scope };
}

console.log(JSON.stringify(await run()));
