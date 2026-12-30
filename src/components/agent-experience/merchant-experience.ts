import type { ShopApp } from "@/domain/shops";

// 商家体验使用独立的站内路径，刷新或新标签页不会丢失入口，公开链接仍由分享接口生成。
const services = { a1: "review", a2: "video", a3: "member", a5: "manager" } as const satisfies Record<ShopApp, string>;

export function merchantExperienceHref(shopId: string, cardId?: string, app?: ShopApp) {
  const home = "/merchant/stores/" + encodeURIComponent(shopId) + "/experience";
  const point = cardId ? "/point/" + encodeURIComponent(cardId) : "";
  return home + point + (app ? "/" + services[app] : "");
}

type Destination = { cardId?: string } & (
  | { view: "home"; app?: undefined }
  | { view: "service"; app: ShopApp }
  | { view: "library" | "new"; app: "a2" }
  | { view: "project"; app: "a2"; workId: string }
);

/** 只解析本门店体验支持的页面。卡号与作品归属仍须由服务端分别校验。 */
export function merchantDestination(path: string[] = []): Destination | null {
  const point = path[0] === "point";
  const cardId = point ? path[1]?.toUpperCase() : undefined;
  if (point && !cardId) return null;
  const parts = point ? path.slice(2) : path;
  if (!parts.length) return { view: "home", cardId };
  if (parts.length === 1) {
    const app = (Object.keys(services) as ShopApp[]).find(id => services[id] === parts[0]);
    if (app) return { view: "service", app, cardId };
  }
  if (parts[0] !== "studio") return null;
  if (parts.length === 1) return { view: "library", app: "a2", cardId };
  if (parts.length === 2 && parts[1] === "new") return { view: "new", app: "a2", cardId };
  if (parts.length === 3 && parts[1] === "projects" && parts[2]) {
    return { view: "project", app: "a2", cardId, workId: parts[2] };
  }
  return null;
}
