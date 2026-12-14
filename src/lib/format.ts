/**
 * 通用展示格式化工具。
 *
 * 只提供当前工作台实际使用的日期时间格式，不承载业务判断。
 */

/** 将 ISO 时间格式化为商家熟悉的本地时间。 */
export function formatDateTime(iso: string): string {
  return new Intl.DateTimeFormat("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(iso));
}
