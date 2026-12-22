/** 门店监控的公开数据契约。设备地址、上游账户与原始轨迹不得进入浏览器。 */
import { z } from "zod";

/** 同一个网关内稳定的逻辑通道名。 */
export const channelId = z.string().regex(/^[a-z][a-z0-9_-]{0,47}$/);
/** 边缘规则修订与指纹，切换版本时使在途帧和热度同时失效。 */
export const monitorVersion = z.string().regex(/^p1\.[1-9]\d{0,9}\.[a-f0-9]{16}$/);
/** 手动分组仅用于查找设备，不参与算法统计。 */
export const deviceLabel = z
  .object({
    id: channelId,
    label: z
      .string()
      .trim()
      .min(1)
      .regex(/^\P{Cc}+$/u)
      .refine(
        /** 与边缘端一样按 Unicode 码点计算名称长度。 */
        (value) => Array.from(value).length <= 40,
      ),
    group: z
      .string()
      .trim()
      .max(24)
      .regex(/^\P{Cc}*$/u),
  })
  .strict();
/** 已批准机位的运行操作，来源只由边缘管理员核验并生成一次性接入码。 */
export const deviceAction = z.enum(["enable", "disable", "reconnect", "analyze", "pause", "remove", "activate"]);
/** 单个运行操作。 */
export type DeviceAction = z.infer<typeof deviceAction>;
/** 现场管理员针对指定机位签发的单次接入码。 */
export const deviceCode = z.string().regex(/^[A-Za-z0-9_-]{24}$/);
/** 运行策略版本防止旧页面操作刚更换来源的机位。 */
export const deviceRevision = z.string().regex(/^[0-9a-f]{24}$/);
/** 当前配对可观看的通道，顺序由服务端确定。 */
export const monitorChannel = deviceLabel.extend({
  version: monitorVersion,
  heatmap: z.boolean(),
  online: z.boolean(),
  device: z.object({
    state: z.enum(["online", "connecting", "retrying", "offline", "disabled", "auth_required", "unbound"]),
    analysis: z.boolean(),
    lastSeen: z.number().int().nonnegative().nullable(),
    revision: deviceRevision.optional(),
    operate: z.boolean().optional(),
    /** 本地账号只能看见被授予的具体设备操作。 */
    actions: deviceAction.array().optional(),
  }).strict().optional(),
});
/** 已按权限过滤的单路设备。 */
export type MonitorChannel = z.infer<typeof monitorChannel>;
/** 已配对的单店设备目录。 */
export const monitorDirectory = z.object({
  channels: z.array(monitorChannel).max(64),
  canManage: z.boolean(),
  canEdit: z.boolean().optional(),
  canOverlay: z.boolean().optional(),
  canAnalyze: z.boolean().optional(),
  /** 独立取景先验证任务，再展示店名。 */
  installShopName: z.string().optional(),
  expiresAt: z.number().int(),
  /** 是否由当前部署提供同源实时控制和视频通道。 */
  stream: z.boolean().default(false),
});
/** 从实时汇总读取累计人秒或去抖后的单镜入格次数。 */
export const heatMetric = z.enum(["dwell", "passages"]);
/** 可选择的统计指标。 */
export type HeatMetric = z.infer<typeof heatMetric>;
/** 本地时区由边缘端统一处理，客户端只能选择预定窗口。 */
export const heatPeriod = z.literal("5m");
/** 统计时间范围。 */
export type HeatPeriod = z.infer<typeof heatPeriod>;
/** 图层的显示尺度，不改变原始统计量。 */
export type HeatRange = "auto" | "fine" | "wide";

const unit = z.number().min(0).max(1);
const point = z.tuple([unit, unit]);
const outline = point.array().max(64);
/** 允许显示未画完的草稿，仅投影普通预览所需的轮廓。 */
export const overlayResponse = z.strictObject({
  version: monitorVersion,
  door: z.strictObject({ line: point.array().max(2), inside: outline, outside: outline }).optional(),
  zones: z.strictObject({ key: z.string().max(48), polygon: outline, name: z.string().max(40).optional() }).array().max(16),
});
/** 标线仅在画面与规则版本相同的窗口内显示。 */
export type MonitorOverlay = z.infer<typeof overlayResponse>;
/** 归一化边界和仅在本机位短期有效的展示号，不含持久身份、置信度或特征。 */
export const analysisBoxes = z.tuple([unit, unit, unit, unit, z.number().int().nonnegative().max(999999)]).refine(
  /** 忽略负面积或退化框会导致误报空场，因此拒绝整帧。 */
  ([left, top, right, bottom]) => left < right && top < bottom,
).array().max(200).refine(
  /** 同一画面不能把同一编号展示在两个人身上。 */
  (boxes): boolean => new Set(boxes.map(/** 提取当前机位内的显示号。 */ (box): number => box[4])).size === boxes.length,
);
/** 第二版实际观测；源 PTS 分子用字符串保留精度，编号仅在连续代次内有效。 */
export const trackingMetadata = z.strictObject({
  segment: z.string().regex(/^[A-Za-z0-9:._-]{1,192}$/),
  source: z.strictObject({
    num: z.string().regex(/^-?(0|[1-9]\d{0,28})$/).refine(
      /** 与边缘 PTS 协议使用相同有界整数，避免任意精度输入。 */
      (value): boolean => /^-?(0|[1-9]\d{0,28})$/.test(value) &&
        BigInt(value) >= -(BigInt(2) ** BigInt(95)) && BigInt(value) <= BigInt(2) ** BigInt(95),
    ),
    den: z.int().min(1).max(2 ** 31),
  }),
  observations: z.strictObject({
    id: z.int().min(0).max(999999), evidence: z.enum(["strong", "weak"]),
  }).array().max(200),
});
/** RTC、MSE、JPEG 和回放核查共用的观测字段。 */
export const analysisFields = {
  boxes: analysisBoxes.optional(),
  analysisVersion: z.literal(2).optional(), tracking: trackingMetadata.optional(),
};
/** 不得把缺失的第二版证据默认为强观测，且每个框必须恰好有一条证据。 */
export function validAnalysis(data: {
  boxes?: z.infer<typeof analysisBoxes>;
  analysisVersion?: 2; tracking?: z.infer<typeof trackingMetadata>;
}): boolean {
  if ((data.tracking !== undefined) !== (data.boxes !== undefined)) return false;
  if ((data.analysisVersion === 2) !== (data.tracking !== undefined)) return false;
  if (!data.tracking) return true;
  const ids = data.tracking.observations.map(/** 证据与框采用相同临时编号。 */ (item): number => item.id);
  return ids.length === data.boxes?.length && new Set(ids).size === ids.length &&
    data.boxes.every(/** 不接受额外、丢失或借用其他人的观测证据。 */ (box): boolean => ids.includes(box[4]));
}
/** 不含播放时钟的同帧观测，可供隔离回放和HTTP快照共用。 */
export const analysisPayload = z.strictObject(analysisFields).refine(validAnalysis);
/** 时间戳仅在指定播放连接上有效，单位为 90 kHz。 */
export const trackingResponse = z.strictObject({
  ...analysisFields,
  mode: z.enum(["rtc", "mse"]), stamp: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  ageMs: z.number().int().min(0).max(1000), windowMs: z.number().int().min(50).max(300), boxes: analysisBoxes,
}).refine(validAnalysis);
/** 边缘端完成质量核验与样本抑制后的单镜热度，空场和缺测分别表达。 */
export const heatResponse = z
  .object({
    status: z.enum(["ok", "empty", "insufficient", "missing", "disabled"]),
    width: z.literal(34),
    height: z.literal(20),
    start: z.number().int().nonnegative(),
    end: z.number().int().nonnegative(),
    coverage: unit,
    values: z.array(z.number().nonnegative().max(1e12)).max(34 * 20),
    reference: z.number().positive().nullable(),
    blocked: z.array(z.number().int().min(0).max(34 * 20 - 1)).max(34 * 20),
    exclude: z
      .array(
        z
          .array(z.tuple([unit, unit]))
          .min(3)
          .max(64),
      )
      .max(16),
  })
  .strict()
  .refine(
    /** 校验矩阵形状和时间范围，禁止把缺失数据作为空场展示。 */
    (data): boolean => {
      if (data.start > data.end || data.values.length !== (data.status === "ok" ? data.width * data.height : 0)) return false;
      return true;
    },
  );
/** 仅限本次预览会话的热度矩阵。 */
export type HeatResponse = z.infer<typeof heatResponse>;

/** 每个游标仅在本次采集代次内有效。 */
export const frameCursor = z.string().regex(/^[A-Za-z0-9]{1,64}\.[1-9][0-9]{0,18}$/);
/** 普通快照与二进制媒体消息共用的遮挡图像头。 */
export const jpegHeader = z
  .object({
    ok: z.literal(true),
    cursor: frameCursor,
    ageMs: z.number().int().min(0).max(1000),
    width: z.number().int().positive().max(16384),
    height: z.number().int().positive().max(16384),
    length: z.number().int().min(4).max(524288),
  })
  .strict();
/** 分析JPEG与普通JPEG采用显式不同契约，不能丢弃未知版本或观测字段。 */
export const analysisJpegHeader = jpegHeader.extend(analysisFields).refine(validAnalysis);
