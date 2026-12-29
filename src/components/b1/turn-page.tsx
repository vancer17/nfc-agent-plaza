/** B1 单轮分析步骤和依据的本地分页，只切换当前可见的记录，不改变订阅或来源总数。 */
import { useState, type ReactElement } from "react";
import { ChevronsLeft, ChevronsRight } from "lucide-react";
import styles from "./chat.module.css";

/** 控制每页挂载的记录数，较长的来源明细仍按整条展示。 */
const pageSize = 8;

/** 返回当前页记录和原序号起点。进行中的步骤默认跟随末页，主动翻页后保持阅读位置。 */
export function useTurnPage<T>(items: readonly T[], label: string, latest: boolean = false): {
  rows: readonly T[]; offset: number; pager: ReactElement | null;
} {
  const [selected, select] = useState<number>();
  const last = Math.max(0, Math.ceil(items.length / pageSize) - 1);
  const page = Math.min(selected ?? (latest ? last : 0), last);
  const offset = page * pageSize;
  // 三页以内可直接前后翻阅，长列表额外提供首尾跳转。
  const jump = last > 2;
  const pager = last === 0 ? null : <nav className={styles.turnPages} aria-label={label}>
    {jump && <button type="button" disabled={!page} aria-label="首页" title="首页" onClick={
      /** 返回最初记录。 */
      (): void => select(0)
    }><ChevronsLeft size={16} aria-hidden/></button>}
    <button type="button" disabled={!page} onClick={
      /** 向前查阅当前分组，新增步骤不抢回末页。 */
      (): void => select(page - 1)
    }>上一页</button>
    <span aria-live="polite">第 {page + 1} / {last + 1} 页</span>
    <button type="button" disabled={page === last} onClick={
      /** 保持用户指定的页码，直至再次主动翻页。 */
      (): void => select(page + 1)
    }>下一页</button>
    {jump && <button type="button" disabled={page === last} aria-label="末页" title="末页" onClick={
      /** 回到最新步骤时恢复自动跟随，已结束的分组和依据保持末页。 */
      (): void => select(latest ? undefined : last)
    }><ChevronsRight size={16} aria-hidden/></button>}
  </nav>;
  return { rows: last ? items.slice(offset, offset + pageSize) : items, offset, pager };
}
