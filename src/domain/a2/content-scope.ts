/** 共用剪辑能力的访问范围。参数选择入口，实际经营身份仍由服务端解析。 */
export type ContentScope = "customer" | "merchant";

/** 保留原有查询与片段，同时让媒体、导出及 API 使用相同内容范围。 */
export function contentUrl(value: string, scope: ContentScope): string {
  if (!value.startsWith("/api/a2/")) return value;
  const url = new URL(value, "http://content.internal");
  if (scope === "merchant") url.searchParams.set("contentScope", "merchant");
  else url.searchParams.delete("contentScope");
  return url.pathname + url.search + url.hash;
}

/** 只调整本应用的私有素材 URL；公开门店素材及外部地址保持原样。 */
export function contentAssetUrls(value: unknown, scope: ContentScope): unknown {
  if (Array.isArray(value)) return value.map(item => contentAssetUrls(item, scope));
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).map(([key, child]) => [
    key,
    key === "url" && typeof child === "string" && child.startsWith("/api/a2/assets/")
      ? contentUrl(child, scope) : contentAssetUrls(child, scope),
  ]));
}
