/** 美团的餐饮门店中转页。只提取固定模板的标识，不执行、转发或保存原始 Scheme。 */
import { REVIEW_PLATFORM } from "@/domain/a1/schema";
import { ShopError } from "../http";
import { requiredParam, type SharedStore } from "./shared";

/** 仅在餐饮组件、业务线与入口全部匹配时生成门店候选。 */
export function parseMeituan(url: URL, text: string): SharedStore {
  if (url.pathname !== "/cube/evoke/meituan.html") throw new ShopError(422, "请分享美团餐饮门店详情页。");
  const raw = requiredParam(url, "url");
  if (!raw.startsWith("imeituan://www.meituan.com/mrn?") || !URL.canParse(raw)) {
    throw new ShopError(422, "未识别到美团门店，请从餐厅详情页重新分享。");
  }
  const app = new URL(raw);
  if (requiredParam(app, "mrn_biz") !== "meishi" || requiredParam(app, "mrn_entry") !== "food-poi" ||
      requiredParam(app, "mrn_component") !== "food-poi") {
    throw new ShopError(422, "当前仅支持美团餐饮门店，请分享餐厅详情页。");
  }
  return {
    platform: REVIEW_PLATFORM.MEITUAN, poiId: requiredParam(app, "poiId"), poiIdEncrypt: requiredParam(app, "poiIdEncrypt"),
    storeName: /^【([^】]+)】/u.exec(text)?.[1],
    storeAddress: /【地址[：:]([^】]+)】/u.exec(text)?.[1],
  };
}
