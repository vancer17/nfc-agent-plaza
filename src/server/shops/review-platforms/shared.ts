/** 门店分享解析的最小数据边界。平台适配器只返回门店标识和待商户核对的资料。 */
import type { ReviewTarget } from "@/domain/a1/schema";
import { ShopError } from "../http";

/** 门店编号始终按字符串处理，保留分享路径差异，省略分享者和来源参数。 */
export interface SharedStore extends Pick<ReviewTarget, "platform" | "storeName" | "storeAddress"> {
  poiId: string;
  poiIdEncrypt?: string;
  variant?: "shopshare" | "shop";
}

/** 不允许关键参数缺失或重复，避免平台和服务端取到不同门店。 */
export function requiredParam(url: URL, name: string): string {
  const values = url.searchParams.getAll(name);
  if (values.length !== 1 || !values[0]) throw new ShopError(422, "门店链接参数缺失或重复，请重新分享。");
  return values[0];
}
