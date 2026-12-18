/**
 * 门店监控分屏。网格槽位记录授权通道的位置；订阅集合独立控制本页的播放额度。
 * 本地偏好只记录格数，设备、门店归属和播放权限由当前授权目录决定。
 */
import type { MonitorChannel } from "@/domain/monitor";

/** 商家端可选的窗口数，八窗使用一个大窗及七个辅窗。 */
export type Layout = 1 | 4 | 8 | 16;

/** 与监控桥的共享编码上限对齐。其他浏览器也可能占用网关名额。 */
export const PREVIEW_LIMIT = 4;

/** 小屏与桌面分开保存，沿用既有桌面键。 */
function layoutKey(shop: string, mobile: boolean): string {
  return (mobile ? "monitor.layout.mobile." : "monitor.layout.") + shop;
}

/** 旧双画面迁移至四宫格，用户选择的空窗不受设备数和在线情况影响。 */
export function rememberedLayout(shop: string, mobile: boolean): Layout | undefined {
  try {
    const layout = localStorage.getItem(layoutKey(shop, mobile));
    if (layout === "1") return 1;
    if (layout === "4" || layout === "2") return 4;
    if (!mobile && (layout === "8" || layout === "16")) return layout === "8" ? 8 : 16;
  } catch { /* 禁用本地存储时采用本次的默认布局。 */ }
}

/** 只写入用户明确选择的布局及已迁移的偏好。 */
export function saveLayout(shop: string, mobile: boolean, layout: Layout): void {
  try {
    localStorage.setItem(layoutKey(shop, mobile), String(layout));
  } catch { /* 保持内存中本次选择。 */ }
}

/** 沿用已排布的位置，撤权或重复的通道留空，新通道按目录顺序填入空位。 */
export function orderedSlots(cameras: Map<string, MonitorChannel>, split: Layout, order?: string[]): string[] {
  const rest = new Set(cameras.keys());
  const slots = (order ?? []).map(
    /** 同一设备最多出现一次，未授权标识不可进入画面。 */
    (id): string => rest.delete(id) ? id : "",
  );
  let cursor = 0;
  for (const id of rest) {
    while (slots[cursor]) cursor++;
    slots[cursor++] = id;
  }
  while (slots.at(-1) === "") slots.pop();
  while (slots.length % split) slots.push("");
  return slots;
}

/** 将源通道与目标槽位互换。目标可以是空窗，不修改其他槽位或原数组。 */
export function swapSlots(slots: string[], from: string, target: number): string[] {
  const source = slots.indexOf(from);
  if (source < 0 || target < 0 || target >= slots.length || source === target) return slots;
  const result = slots.slice();
  [result[source], result[target]] = [result[target], result[source]];
  return result;
}

/** 优先保留焦点与最近选择的播放通道。空窗、离线、关闭、不可见的通道不占用名额。 */
export function playingIds(
  visible: (MonitorChannel | undefined)[], focus: string, previous: string[],
): string[] {
  const online = new Set<string>();
  for (const channel of visible) {
    if (channel?.online) online.add(channel.id);
  }
  const playing: string[] = [];
  for (const id of [focus, ...previous, ...online]) {
    if (online.delete(id)) playing.push(id);
    if (playing.length === PREVIEW_LIMIT) break;
  }
  return playing;
}
