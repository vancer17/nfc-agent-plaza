/** 地址优先。上次选择只是偏好，必须再次与当前经营者的门店清单核对。 */
export type ShopScope = { type: "single"; shopId: string } | { type: "all" } | { type: "none" } | { type: "invalid" };
export const scopeCookie = "workspace_scope";
export function resolveShopScope(
  query: { shop?: string | string[]; scope?: string | string[] },
  shops: readonly { id: string }[],
  requestHeaders?: Pick<Headers, "get">,
): ShopScope {
  if (query.scope !== undefined) {
    if (query.scope !== "all" || query.shop !== undefined) return { type: "invalid" };
    return shops.length ? { type: "all" } : { type: "none" };
  }
  if (query.shop !== undefined) {
    return typeof query.shop === "string" && shops.some(s => s.id === query.shop)
      ? { type: "single", shopId: query.shop } : { type: "invalid" };
  }
  if (!shops.length) return { type: "none" };
  const prefix = scopeCookie + "=";
  const saved = requestHeaders?.get("cookie")?.split(/;\s*/).find(pair => pair.startsWith(prefix))?.slice(prefix.length);
  if (saved === "all") return { type: "all" };
  const match = shops.find(s => "shop-" + encodeURIComponent(s.id) === saved);
  if (match) return { type: "single", shopId: match.id };
  return shops.length === 1 ? { type: "single", shopId: shops[0].id } : { type: "all" };
}
