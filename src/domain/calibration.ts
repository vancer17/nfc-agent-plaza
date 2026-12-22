/** 标定工作台与受控边缘服务的公开契约。坐标相对完整画幅，草稿允许保留未闭合的区域。 */
import { z } from "zod";

const point = z.tuple([z.number().min(0).max(1), z.number().min(0).max(1)]);
const polygon = z.array(point).max(64);
const label = z.string().max(48);
const id = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const ms = z.number().int().nonnegative();
/** 仅开放单路的几何规则。编辑端无权设置来源、授权、帧率、开关或修订。 */
export const geometrySchema = z.strictObject({
  door: z.strictObject({ key: label, line: z.array(point).max(2), outside: polygon, inside: polygon }).optional(),
  zones: z.array(z.strictObject({ key: label, polygon })).max(16),
  // 已保存的旧草稿缺少核准区域，恢复时仍视为位置未核准。
  position_regions: z.array(polygon).max(16).default([]),
  exclude: z.array(polygon).max(16), heat_exclude: z.array(polygon).max(16),
});
/** 完整画幅内从左上角起算的归一化横纵坐标。 */
export type Point = z.infer<typeof point>;
/** 编辑器与边缘候选计划共用的单路规则，未填写门线表示不统计进出。 */
export type Geometry = z.infer<typeof geometrySchema>;
/** 发布前按整份计划计算影响，预检摘要并非发布授权。 */
export const previewSchema = z.object({
  digest: id, changed: z.boolean(), revision: ms, effectiveAt: ms, warnings: z.array(z.string()),
  channels: ms, sharedRisk: z.boolean(),
});
/** 一次整计划预检的回执，摘要绑定本次修订和预计窗口。 */
export type Preview = z.infer<typeof previewSchema>;
/** 发布进度独立于页面连接。inactive 表示原本未开启分析，不自动激活。 */
export const jobSchema = z.object({
  id, state: z.enum(["queued","switching","waiting","active","inactive","failed","cancelled"]),
  revision: ms, effectiveAt: ms, message: z.string(),
});
/** 工作台可显示的发布进度，不含控制器的内部恢复资料。 */
export type Job = z.infer<typeof jobSchema>;
/** 一次性取得同一张已遮挡图像和它的机位依据。jpeg 为不带前缀的 base64。 */
export const frameSchema = z.object({
  label: z.string().max(128).optional(), canPublish: z.boolean().optional(),
  base: id, version: z.string().max(128), revision: ms, width: ms, height: ms, frameRef: id, jpeg: z.string().max(650000),
  geometry: geometrySchema, rollback: geometrySchema.nullable(),
});
/** 仅供当前短时任务展示的已遮挡画面及原始规则。 */
export type CalibrationFrame = z.infer<typeof frameSchema>;
/** 草稿保存的显示名不参与统计口径。 */
export const namesSchema = z.record(z.string().regex(/^[a-z][a-z0-9_-]{0,47}$/), z.string().max(40));
/** 关联基础版本的持久草稿，更新需核对上次保存版本。 */
export interface Draft {
  version: number;
  base: string;
  geometry: Geometry;
  names: Record<string,string>;
  submitted: boolean;
  updatedAt: number;
}
/** 当前成员可见的任务信息，发布与编辑分别授权。 */
export interface TaskInfo {
  task: string;
  channel: string;
  maintenance: boolean;
  expiresAt: number;
  canPublish: boolean;
  canEdit: boolean;
  shopName: string;
  label: string;
}
/** 通过任务鉴权后恢复的工作区，包含最近一次草稿和发布结果。 */
export interface CalibrationStatus extends TaskInfo {
  draft: Draft | null;
  job: Job | null;
}
const target = { shop: id, task: id };
const check = { ...target, version: ms, base: id, frameRef: id };
/** 仅受理固定任务内操作。草稿版本 0 代表首次保存。 */
export const calibrationCommand = z.discriminatedUnion("op", [
  z.strictObject({op:z.literal("list"), shop:id}),
  z.strictObject({op:z.literal("status"), ...target}),
  z.strictObject({op:z.literal("watch"), ...target, source:z.union([
    z.strictObject({key:id}), z.strictObject({frameRef:id}),
  ])}),
  z.strictObject({op:z.literal("overlay"), ...target, version:ms}),
  z.strictObject({op:z.literal("frame"), ...target}),
  z.strictObject({op:z.literal("check"), ...target, frameRef:id}),
  z.strictObject({op:z.literal("save"), ...check, geometry:geometrySchema, names:namesSchema}),
  z.strictObject({op:z.literal("validate"), ...check}),
  z.strictObject({op:z.literal("submit"), ...check, digest:id}),
  z.strictObject({op:z.literal("publish"), ...check, digest:id, currentPassword:z.string().min(1).max(128), key:z.string().uuid()}),
]);
/** 只接受固定任务操作，发布口令在 Web 复核后立即丢弃。 */
export type CalibrationCommand = z.infer<typeof calibrationCommand>;

/** 任务阶段与有效定格是仅有的两类通知，空行保活不携带数据。 */
export const calibrationEventSchema = z.union([jobSchema, z.strictObject({ valid: z.literal(true) })]);
/** 每个订阅只读取本次任务的阶段或定格结果。 */
export type CalibrationEvent = z.infer<typeof calibrationEventSchema>;
