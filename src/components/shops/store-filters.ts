/** 门店清单与详情返回链接共用的筛选参数。 */
import type { ShopConfig } from "@/domain/shops";
import { STATUS_LABELS } from "./shop-admin";

export type DirectoryFilters = { name: string; status: "" | ShopConfig["status"] };

/** 只恢复门店清单支持的筛选项。 */
export function getDirectoryFilters(search: string): DirectoryFilters {
  const params = new URLSearchParams(search);
  const status = params.get("status") ?? "";
  return { name: (params.get("q") ?? "").slice(0, 80), status: Object.hasOwn(STATUS_LABELS, status) ? status as ShopConfig["status"] : "" };
}

/** 仅在设置了筛选条件时附加查询串。 */
export function directoryQuery(filters: DirectoryFilters): string {
  const params = new URLSearchParams();
  if (filters.name) params.set("q", filters.name);
  if (filters.status) params.set("status", filters.status);
  return params.size ? "?" + params : "";
}
