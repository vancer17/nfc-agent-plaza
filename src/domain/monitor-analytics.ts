/** 监控台匿名客流契约。规则和检测框用原画面的归一化坐标，禁止携带视频源地址。 */
import { z } from "zod";
import { MONITOR_LIMITS, monitorIdSchema } from "./monitor";

const unit = z.number().min(0).max(1);
const natural = z.int().nonnegative();
const quality = z.enum(["main", "sub"]);

/** 以画面左上角为原点的横纵坐标。 */
export const analysisPointSchema = z.tuple([unit, unit]);
/** 画面内的点。 */
export type AnalysisPoint = z.infer<typeof analysisPointSchema>;

/** 用有向面积判断点位于门线哪一侧，近乎共线时按边界处理。 */
function side([x, y]: AnalysisPoint, [u, v]: AnalysisPoint, [a, b]: AnalysisPoint): number {
  const cross = (u - x) * (b - y) - (v - y) * (a - x);
  return Math.abs(cross) < 1e-9 ? 0 : Math.sign(cross);
}

/** 闭线段是否相交，含端点接触、共线重叠。 */
function intersects(a: AnalysisPoint, b: AnalysisPoint, c: AnalysisPoint, d: AnalysisPoint): boolean {
  for (const axis of [0, 1]) {
    if (Math.max(a[axis], b[axis]) < Math.min(c[axis], d[axis]) ||
        Math.max(c[axis], d[axis]) < Math.min(a[axis], b[axis])) return false;
  }
  return side(a, b, c) * side(a, b, d) <= 0 && side(c, d, a) * side(c, d, b) <= 0;
}

/** 避免零面积、折返、重复顶点及自交多边形进入分析服务。 */
function simplePolygon(points: AnalysisPoint[]): boolean {
  const n = points.length;
  if (n < 3 || n > 64) return false;
  let area = 0;
  for (let i = 0; i < n; i++) {
    const a = points[i], b = points[(i + 1) % n], c = points[(i + 2) % n];
    if (!side(a, b, c) && (b[0] - a[0]) * (c[0] - b[0]) + (b[1] - a[1]) * (c[1] - b[1]) <= 0) return false;
    area += a[0] * b[1] - b[0] * a[1];
    for (let j = i + 2; j < n; j++) {
      if (i === 0 && j === n - 1) continue;
      if (intersects(a, b, points[j], points[(j + 1) % n])) return false;
    }
  }
  return Math.abs(area) > 1e-8;
}

/** 标定时末点与起点自动闭合。 */
export const analysisPolygonSchema = analysisPointSchema.array().min(3).max(64)
  .refine(simplePolygon, "区域不能相交、折返或退化。");
/** 门线两侧分别需要一个独立的确认区。 */
export const analysisDoorSchema = z.strictObject({
  line: z.tuple([analysisPointSchema, analysisPointSchema]),
  inside: analysisPolygonSchema,
  outside: analysisPolygonSchema,
}).refine(
  /** 确认区可与门线共边，不能跨越门线或处于同侧。 */
  ({ line: [a, b], inside, outside }): boolean => {
    const sets = [inside, outside].map(
      /** 排除边界后取多边形相对门线的全部侧别。 */
      points => new Set(points.map(/** 顶点方向。 */ p => side(a, b, p)).filter(Boolean)),
    );
    return sets[0].size === 1 && sets[1].size === 1 && sets[0].has(1) !== sets[1].has(1);
  }, "门线两侧需各有一个确认区。",
);
/** 双向门线和内外确认区。 */
export type AnalysisDoor = z.infer<typeof analysisDoorSchema>;
/** 单个具名统计区域。 */
export const analysisZoneSchema = z.strictObject({
  key: monitorIdSchema,
  label: z.string().trim().min(1).max(40).regex(/^(?!.*rtsps?:\/\/)\P{Cc}+$/iu),
  polygon: analysisPolygonSchema,
});
/** 用户绘制的统计区域。 */
export type AnalysisZone = z.infer<typeof analysisZoneSchema>;

const binding = { cameraId: monitorIdSchema, sourceId: monitorIdSchema, quality };
/** 机位分析规则，新增机位提交修订零，持久修订由服务端分配。 */
export const analysisRuleSchema = z.strictObject({
  ...binding, revision: natural, enabled: z.boolean(), fps: z.union([z.literal(3), z.literal(5), z.literal(10)]),
  zones: analysisZoneSchema.array().max(16), door: analysisDoorSchema.optional(),
}).refine(
  /** 区域编号在同一机位上唯一。 */
  ({ zones }) => new Set(zones.map(/** 统计键。 */ zone => zone.key)).size === zones.length,
  "区域编号重复。",
);
/** 单机位标定和分析参数。 */
export type AnalysisRule = z.infer<typeof analysisRuleSchema>;
/** 单店的分析配置独立于监控台布局版本。 */
export const analysisConfigSchema = z.strictObject({
  version: natural, cameras: analysisRuleSchema.array().max(MONITOR_LIMITS.cameras),
}).refine(
  /** 一路视频不重复分析。 */
  ({ cameras }) => new Set(cameras.map(/** 机位标识。 */ c => c.cameraId)).size === cameras.length &&
    new Set(cameras.map(/** 来源标识。 */ c => c.sourceId)).size === cameras.length,
  "机位或视频源重复。",
);
/** 监控分析配置接口的请求和响应。 */
export type AnalysisConfig = z.infer<typeof analysisConfigSchema>;

/** 单次已确认的匿名轨迹检测。 */
export const analysisBoxSchema = z.strictObject({
  trackId: natural,
  xyxy: z.tuple([unit, unit, unit, unit]).refine(
    /** 退化框和倒置框使本次结果失效。 */
    ([x, y, u, v]) => x < u && y < v,
  ),
  score: unit,
});
/** 仅当次跟踪段有效的检测框。 */
export type AnalysisBox = z.infer<typeof analysisBoxSchema>;
/** 机位计数和每区已完成访问的累计时长。 */
export const analysisSummarySchema = z.strictObject({
  current: natural, entries: natural, exits: natural,
  zones: z.strictObject({
    key: monitorIdSchema, current: natural, entries: natural, visits: natural, dwellSeconds: z.number().nonnegative(),
  }).array().max(16),
});
/** 匿名统计汇总。 */
export type AnalysisSummary = z.infer<typeof analysisSummarySchema>;
/** 网格按从左至右、从上至下的顺序存放人秒和经过次数。 */
export const analysisHeatSchema = z.strictObject({
  width: z.literal(34), height: z.literal(20),
  dwell: z.number().nonnegative().array().length(680), passages: natural.array().length(680),
  validSeconds: z.number().nonnegative(),
});
/** 机位热力。 */
export type AnalysisHeat = z.infer<typeof analysisHeatSchema>;
/** 快照携带采集代次及帧时钟，摘要与热力缺失时不能解释为零。 */
export const analysisItemSchema = z.strictObject({
  ...binding, revision: z.int().positive(), streamEpoch: z.string().regex(/^[a-zA-Z0-9_.:-]{1,128}$/),
  seq: natural, rtpTimestamp: natural.max(0xffffffff), ageMs: natural,
  reduced: z.boolean().optional(),
  status: z.enum(["ok", "offline", "starting", "stale"]), boxes: analysisBoxSchema.array().max(200),
  summary: analysisSummarySchema.optional(), heat: analysisHeatSchema.optional(),
});
/** 一路分析的最新观测。 */
export type AnalysisItem = z.infer<typeof analysisItemSchema>;
/** 单墙最多九格，完整快照取代历史状态。 */
export const analysisSnapshotSchema = z.strictObject({ items: analysisItemSchema.array().max(9) });
/** 监控墙分析事件负载。 */
export type AnalysisSnapshot = z.infer<typeof analysisSnapshotSchema>;
