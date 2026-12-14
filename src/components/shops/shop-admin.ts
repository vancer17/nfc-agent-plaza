/** 经营端对门店 HTTP 契约的调用及共用展示文本。 */
import { SHOP_APPLICATIONS, type ShopConfig } from "@/domain/shops";

export const SHOP_ENDPOINT = "/api/merchant/shops";
export { SHOP_CATEGORIES as CATEGORY_LABELS } from "@/domain/shops";
export const STATUS_LABELS = { draft: "草稿", active: "已发布", paused: "已暂停" } as const;

export const APPLICATIONS = Object.values(SHOP_APPLICATIONS);

/** 解析管理接口响应，并将错误留给当前表单展示。 */
export async function shopRequest<T>(url: string, options?: RequestInit): Promise<T> {
  const response = await fetch(url, {
    cache: "no-store",
    ...options,
    headers: options?.body ? { "Content-Type": "application/json", ...options.headers } : options?.headers,
  });
  const data = await response.json();
  if (!response.ok) {
    if (response.status === 409) throw new Error("门店已在其他窗口修改。当前输入已保留，请核对后重新载入门店。");
    throw new Error(typeof data.error === "string" ? data.error : data.error?.message ?? data.message ?? "操作未完成，请重试。");
  }
  return data as T;
}

/** 保存整份配置后返回服务端分配的版本和点位短码。 */
export async function writeShop(shop: ShopConfig): Promise<ShopConfig> {
  const { shop: saved } = await shopRequest<{ shop: ShopConfig }>(SHOP_ENDPOINT + "/" + shop.merchant.id, {
    method: "PUT", body: JSON.stringify(shop),
  });
  return saved;
}

/** 为输入框及操作结果提供可读的错误信息。 */
export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : "暂时无法完成操作，请重试。";
}
