/** 监控调试只传输同一帧的缩略图与推理结果。临时轨迹编号仅在本次连接内有效。 */
import { z } from "zod";
import { monitorIdSchema } from "./monitor";
import { monitorRuleSchema } from "./monitor-rules";

const count = z.number().int().nonnegative();
/** 视频墙只提交上一帧的位置。采集重连后即使序号重置，也能收到新会话首帧。 */
const cursor = z.object({ session: monitorIdSchema, sequence: count }).strict();

/** 试算只使用浏览器正在编辑的规则，已发布规则只从数据库取。 */
export const analysisInputSchema = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("live"), after: cursor.optional() }).strict(),
  z.object({ mode: z.literal("reference") }).strict(),
  z.object({ mode: z.literal("trial"), trialId: monitorIdSchema, rule: monitorRuleSchema }).strict(),
  z.object({ mode: z.literal("published"), version: z.number().int().positive() }).strict(),
]);

/** 同一归一化坐标系下的行人框、脚点和最近轨迹。 */
const normalized = z.number().min(0).max(1);
const trackSchema = z.object({
  id: count, x: normalized, y: normalized, box: z.tuple([normalized, normalized, normalized, normalized]),
  trail: z.array(z.tuple([normalized, normalized])).max(12),
});

/** 逐项校验本机分析返回值，避免代理不属于帧契约的内容。 */
export const analysisFrameSchema = z.object({
  session: monitorIdSchema, sequence: count, at: count, image: z.string().min(4).max(1500000),
  width: z.number().int().positive(), height: z.number().int().positive(),
  tracks: z.array(trackSchema),
  applied: z.object({ version: count, at: count }).nullable(),
  stats: z.object({
    entered: count, exited: count,
    zones: z.array(z.object({ id: monitorIdSchema, current: count, visits: count, completed: count,
      averageSeconds: z.number().nonnegative().nullable() })),
    people: z.array(z.object({ id: count, dwell: z.record(monitorIdSchema, z.number().nonnegative()) })),
  }).nullable(),
});

/** 前端只能选择预览用途和试算规则。 */
export type AnalysisInput = z.infer<typeof analysisInputSchema>;
/** 调试画面、同帧统计与实际生效确认。 */
export type AnalysisFrame = z.infer<typeof analysisFrameSchema>;
