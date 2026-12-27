/** 小红书地点分享。只从已识别的地点页路径或官方 POI Scheme 获取门店标识。 */
import { REVIEW_PLATFORM } from "@/domain/a1/schema";
import { ShopError } from "../http";
import type { SharedStore } from "./shared";

/** 保留名称中的门店状态，去掉末尾评分和社区文案，不从笔记、个人主页或分享参数推断分店。 */
export function parseXiaohongshu(url: URL, text: string): SharedStore {
  const poiId = url.protocol === "xhsdiscover:"
    ? /^xhsdiscover:\/\/poi\/([A-Za-z0-9_-]{1,80})$/u.exec(url.href)?.[1]
    : /^\/apps\/sns-poi\/detail\/([A-Za-z0-9_-]{1,80})\/?$/u.exec(url.pathname)?.[1];
  if (!poiId) throw new ShopError(422, "请分享小红书地点详情页，笔记、个人主页和网店链接无法确认分店。");
  return {
    platform: REVIEW_PLATFORM.XIAOHONGSHU, poiId,
    storeName: /^【([^】]+)】/u.exec(text)?.[1].replace(/·\s*\d+(?:\.\d+)?分$/u, ""),
    storeAddress: /[¥￥]\s*\d+(?:\.\d+)?\/人\s+([^【】]+?)\s+小红书[，,]你的生活兴趣社区/u.exec(text)?.[1],
  };
}
