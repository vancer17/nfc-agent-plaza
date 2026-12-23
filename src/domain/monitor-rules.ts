/** 门店监控标定规则。前端绘制与服务端持久化使用相同的归一化坐标和几何约束。 */
import { z } from "zod";
import { monitorIdSchema } from "./monitor";

/** 限制单机位的编辑规模，避免大量顶点拖慢交叉检查和预览。 */
export const RULE_LIMITS = {
  /** 每路允许的区域数量。 */
  zones: 32,
  /** 单个多边形的顶点数，不含自动闭合的起点。 */
  points: 64,
  /** 区域名称长度。 */
  name: 32,
} as const;

const coordinate = z.number().min(0).max(1);
const pointSchema = z.object({ x: coordinate, y: coordinate }).strict();
/** 相对原始画面左上角的横纵坐标，包含画面两端的边界。 */
export type Point = z.infer<typeof pointSchema>;

const epsilon = 1e-10;

/** 有向面积的二倍，用于判断点位于线段哪侧。 */
function cross(a: Point, b: Point, c: Point): number {
  return (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
}

/** 忽略归一化过程中的浮点误差，判断两点能否形成一条边。 */
function samePoint(a: Point, b: Point): boolean {
  return Math.hypot(a.x - b.x, a.y - b.y) <= epsilon;
}

/** 浮点误差范围内按落在直线上处理。 */
function sign(value: number): number {
  return Math.abs(value) <= epsilon ? 0 : Math.sign(value);
}

/** 两条非相邻边相交、接触或共线重叠均使多边形无效。 */
function intersects(a: Point, b: Point, c: Point, d: Point): boolean {
  for (const key of ["x", "y"] as const) {
    if (Math.max(a[key], b[key]) + epsilon < Math.min(c[key], d[key])
      || Math.max(c[key], d[key]) + epsilon < Math.min(a[key], b[key])) return false;
  }
  return sign(cross(a, b, c)) * sign(cross(a, b, d)) <= 0
    && sign(cross(c, d, a)) * sign(cross(c, d, b)) <= 0;
}

/** 检查简单多边形，允许顺逆时针、凹形和共边加点，但拒绝回折、自交和退化。 */
export function isValidPolygon(points: Point[]): boolean {
  const n = points.length;
  if (n < 3 || n > RULE_LIMITS.points) return false;
  for (const point of points) if (!pointSchema.safeParse(point).success) return false;
  let area = 0;
  for (let i = 0; i < n; i++) {
    const a = points[i], b = points[(i + 1) % n], c = points[(i + 2) % n];
    if (samePoint(a, b)) return false;
    if (Math.abs(cross(a, b, c)) <= epsilon
      && (a.x - b.x) * (c.x - b.x) + (a.y - b.y) * (c.y - b.y) > 0) return false;
    area += a.x * b.y - b.x * a.y;
    for (let j = i + 2; j < n; j++) {
      if (i === 0 && j === n - 1) continue;
      if (intersects(a, b, points[j], points[(j + 1) % n])) return false;
    }
  }
  return Math.abs(area) > epsilon;
}

const lineSchema = z.object({ a: pointSchema, b: pointSchema, reverse: z.boolean() }).strict()
  .refine(({ a, b }) => !samePoint(a, b), "门线两端不能重合。");
const zoneSchema = z.object({
  id: monitorIdSchema,
  name: z.string().trim().min(1).max(RULE_LIMITS.name).regex(/^(?!.*rtsps?:\/\/).+$/i),
  points: z.array(pointSchema).min(3).max(RULE_LIMITS.points).refine(isValidPolygon, "区域不能自交或退化。"),
}).strict();

/** 名称用于用户辨认区域，标识用于归档统计，两者在同一机位均须唯一。 */
function distinctZones({ zones }: { zones: z.infer<typeof zoneSchema>[] }): boolean {
  const ids = new Set<string>();
  const names = new Set<string>();
  for (const zone of zones) {
    if (ids.has(zone.id) || names.has(zone.name)) return false;
    ids.add(zone.id);
    names.add(zone.name);
  }
  return true;
}

/** 草稿可以清空。发布时由仓储校验必须存在门线或区域。 */
export const monitorRuleSchema = z.object({
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  line: lineSchema.nullable(),
  zones: z.array(zoneSchema).max(RULE_LIMITS.zones),
}).strict().refine(distinctZones, "区域标识和名称不能重复。");

/** 一台机位在参考画幅下设置的门线和多个独立区域。 */
export type MonitorRule = z.infer<typeof monitorRuleSchema>;

/** 不可变的发布记录，使用发布时的配置版本号。 */
type Release = { version: number; rule: MonitorRule };

/** 分开记录草稿、最近发布和已确认生效的版本。生效确认不改变编辑版本。 */
export interface RuleSnapshot {
  version: number;
  draft: MonitorRule | null;
  published: Release | null;
  active: (Release & { at: number }) | null;
  history: Release[];
}
