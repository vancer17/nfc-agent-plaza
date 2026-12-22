/** 经营管理 · 门店监控。前后端共用的机位与分屏契约，排除视频源地址和凭据。 */
import { z } from "zod";

/** 单店机位编辑器与接口共用的上限。 */
export const MONITOR_LIMITS = {
  /** 可绑定机位数。 */
  cameras: 64,
  /** 机位名称长度。 */
  name: 32,
  /** 分组名称长度。 */
  group: 24,
} as const;

/** 摄像头和视频源使用稳定的短标识符，不接受 URL。 */
export const monitorIdSchema = z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/);

/** 前端只能看到本店已登记的源别名。 */
export interface MonitorSource {
  id: string;
  label: string;
  hasSub: boolean;
}

const cameraSchema = z.object({
  id: monitorIdSchema,
  sourceId: monitorIdSchema,
  name: z.string().trim().min(1).max(MONITOR_LIMITS.name).regex(/^(?!.*rtsps?:\/\/)/i),
  group: z.string().trim().min(1).max(MONITOR_LIMITS.group).regex(/^(?!.*rtsps?:\/\/)/i),
  enabled: z.boolean(),
}).strict();

/** 每个机位只占一个槽位，停用时保留顺序和绑定。 */
export const monitorConfigSchema = z.object({
  version: z.number().int().nonnegative(),
  layout: z.union([z.literal(1), z.literal(2), z.literal(4), z.literal(6), z.literal(9)]),
  cameras: z.array(cameraSchema).max(MONITOR_LIMITS.cameras),
  order: z.array(monitorIdSchema).max(MONITOR_LIMITS.cameras),
}).strict().refine(({ cameras, order }) => {
  const ids = new Set(cameras.map(camera => camera.id));
  return ids.size === cameras.length && new Set(cameras.map(camera => camera.sourceId)).size === cameras.length
    && order.length === cameras.length && new Set(order).size === order.length && order.every(id => ids.has(id));
}, "机位、来源及显示顺序必须一一对应。");

/** 单店的分屏配置及乐观并发版本。 */
export type MonitorConfig = z.infer<typeof monitorConfigSchema>;
/** 已绑定的单个机位。 */
export type MonitorCamera = z.infer<typeof cameraSchema>;
/** 同时显示的画面数，其中 6 代表一大五小。 */
export type MonitorLayout = MonitorConfig["layout"];

/** 初次添加机位时按启用数量选择最小合适的布局。 */
export function defaultLayout(count: number): MonitorLayout {
  if (count <= 1) return 1;
  if (count <= 2) return 2;
  if (count <= 4) return 4;
  if (count <= 6) return 6;
  return 9;
}
