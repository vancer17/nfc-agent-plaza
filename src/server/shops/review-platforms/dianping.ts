/** 点评的门店路径、分享摘要及未登录重定向。仅比对登录目标，不请求登录页。 */
import { REVIEW_PLATFORM } from "@/domain/a1/schema";
import { ShopError } from "../http";
import { REVIEW_HOST } from "../review-link";
import { requiredParam, type SharedStore } from "./shared";

/** 保留原分享入口，部分分店在 shopshare 与 shopinfo 上的可访问性不同。 */
export function parseDianping(url: URL, text: string): SharedStore {
  const match = /^\/(shopshare|shopinfo|shop)\/([^/]+)\/?$/u.exec(url.pathname);
  if (!match || match[2] === "login-redirect" || match[2] === "error") {
    throw new ShopError(422, "请从大众点评的门店详情页分享链接。");
  }
  const path = match[1];
  return {
    platform: REVIEW_PLATFORM.DIANPING, poiId: match[2],
    variant: path === "shopshare" || path === "shop" ? path : undefined,
    storeName: /^【([^】]+)】/u.exec(text)?.[1],
    storeAddress: /[¥￥]\s*\d+(?:\.\d+)?\/人\s+\S+\s+\S+\s+([^【】]+)$/u.exec(text)?.[1],
  };
}

/** 只接受平台已知的两种同店登录提示，候选仍须商户核对，错误页不能进入候选。 */
export function isDianpingLogin(page: URL, location: string, poiId: string): boolean {
  if (!URL.canParse(location, page) || location.includes("\\")) return false;
  const login = new URL(location, page);
  if (login.username || login.password || login.hash) return false;
  if (login.origin === page.origin && login.pathname === "/shopinfo/error") {
    throw new ShopError(422, "大众点评未找到该门店，请核对分店并重新分享。");
  }
  if (login.searchParams.size !== 1) return false;
  if (login.origin === page.origin && login.pathname === "/shopinfo/login-redirect") {
    const target = requiredParam(login, "redir");
    return target === page.href || target === page.href.replace("https:", "http:");
  }
  return login.origin === "https://mlogin.dianping.com" && login.pathname === "/mlogin/smslogin" &&
    requiredParam(login, "redir") === "https://" + REVIEW_HOST.DIANPING + "/shop/" + poiId;
}
