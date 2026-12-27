/** 经营管理 · 门店监控。边缘清单提供只读机位，工作台只保存分屏与画面顺序。 */
import { z } from "zod";

/** 单店视频墙和分析配置共用的上限。 */
export const MONITOR_LIMITS = {
  /** 允许分页显示的机位总数。 */
  cameras: 64,
} as const;

/** 摄像头和视频源使用稳定的短标识符，不接受 URL。 */
export const monitorIdSchema = z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/);

/** 前端只能看到本店已登记的源别名。 */
export interface MonitorSource {
  id: string;
  label: string;
  hasSub: boolean;
}

/** 由门店视频源清单生成的机位，不接收浏览器变更。 */
export interface MonitorCamera {
  id: string;
  sourceId: string;
  name: string;
  group: string;
  enabled: boolean;
}

/** 布局写入契约。停用机位也保留在顺序中，实际成员由服务端按本店清单核对。 */
export const monitorLayoutSchema = z.strictObject({
  version: z.int().nonnegative(),
  layout: z.union([z.literal(1), z.literal(2), z.literal(4), z.literal(6), z.literal(9)]),
  order: z.array(monitorIdSchema).max(MONITOR_LIMITS.cameras).refine(
    /** 每个机位恰好占用一个槽位。 */ ids => new Set(ids).size === ids.length,
    "机位顺序不可重复。",
  ),
});

/** 跨店键只用于混合墙。单店 ID 不包含冒号，传给播放和分析服务时恢复原值。 */
export const mixedMonitorIdSchema = z.string().regex(/^[a-zA-Z0-9_-]{1,90}:[a-zA-Z0-9_-]{1,64}$/);
export const mixedMonitorLayoutSchema = monitorLayoutSchema.extend({
  order: z.array(mixedMonitorIdSchema).max(512).refine(ids => new Set(ids).size === ids.length),
});

export function wallKey(shopId: string, id: string): string {
  return shopId + ":" + id;
}

export function splitWallKey(key: string) {
  const [shopId, id] = key.split(":");
  return { shopId, id };
}

/** 单店可编辑的分屏、顺序和并发版本。 */
export type MonitorLayoutInput = z.infer<typeof monitorLayoutSchema>;
/** 合并本机视频源和门店布局后交给监控台的快照。 */
export interface MonitorConfig extends MonitorLayoutInput {
  cameras: MonitorCamera[];
}
/** 同时显示的画面数，其中 6 代表一大五小。 */
export type MonitorLayout = MonitorLayoutInput["layout"];

/** 初次接入或增加机位时按启用数量选择最小合适的布局。 */
export function defaultLayout(count: number): MonitorLayout {
  if (count <= 1) return 1;
  if (count <= 2) return 2;
  if (count <= 4) return 4;
  if (count <= 6) return 6;
  return 9;
}
