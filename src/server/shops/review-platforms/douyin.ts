/** 抖音生活服务的地点详情分享，仅识别地点编号，排除视频、用户主页及团购商品。 */
import { REVIEW_PLATFORM } from "@/domain/a1/schema";
import { ShopError } from "../http";
import { requiredParam, type SharedStore } from "./shared";

/** 地点编号直接使用参数字符串，避免将长整数转成浮点数。 */
export function parseDouyin(url: URL, text: string): SharedStore {
  if (url.pathname !== "/falcon/poi_mwa/poi_detail") {
    throw new ShopError(422, "请分享抖音地点详情页，视频、账号和商品链接无法识别分店。");
  }
  return {
    platform: REVIEW_PLATFORM.DOUYIN, poiId: requiredParam(url, "poi_id"),
    storeName: /^(?:\d+\s*[-－]\s*)?([^，,\n]+)[，,]\s*(?:人均|戳链接查看地点详情)/u.exec(text)?.[1],
  };
}
