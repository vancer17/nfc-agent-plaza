/** 监控布局的标签页暂存。复用布局提交契约，只记录修改过的分屏和机位顺序。 */
import { mixedMonitorLayoutSchema, monitorLayoutSchema, type MonitorLayoutInput } from "@/domain/monitor";

/** 未改动的字段继续跟随服务端清单。版本用于识别其他终端的更新。 */
export type LayoutDraft = Pick<MonitorLayoutInput, "version"> & Partial<Pick<MonitorLayoutInput, "layout" | "order">>;

const singleDraft = monitorLayoutSchema.partial({ layout: true, order: true });
const mixedDraft = mixedMonitorLayoutSchema.partial({ layout: true, order: true });

/** 仅在当前范围的监控快照已获授权后读取。旧版本交给监控墙核对，未来版本和损坏记录不恢复。 */
export function readLayoutDraft(key: string, mixed: boolean, version: number): LayoutDraft | null {
  try {
    const value = sessionStorage.getItem(key);
    if (!value) return null;
    const draft = (mixed ? mixedDraft : singleDraft).safeParse(JSON.parse(value));
    if (!draft.success || draft.data.version > version) return null;
    return draft.data;
  } catch {
    return null;
  }
}

/** 显式挑选字段，不写入摄像头配置、来源或画面。传入空值时清除本范围的草稿。 */
export function storeLayoutDraft(key: string, draft: LayoutDraft | null): void {
  try {
    if (!draft) sessionStorage.removeItem(key);
    else sessionStorage.setItem(key, JSON.stringify({ version: draft.version, layout: draft.layout, order: draft.order }));
  } catch {
    // 浏览器禁用存储时仍可在本页编辑、保存，并保留导航确认。
  }
}
