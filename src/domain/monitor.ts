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
/** 边缘端完成质量核验与样本抑制后的单镜热度，空场和缺测分别表达。 */
export const heatResponse = z
  .object({
    status: z.enum(["ok", "empty", "insufficient", "missing", "disabled"]),
    width: z.literal(34),
    height: z.literal(20),
    start: z.number().int().nonnegative(),
    end: z.number().int().nonnegative(),
    coverage: unit,
    values: z.array(z.number().nonnegative().max(1e12)).max(680),
    reference: z.number().positive().nullable(),
    blocked: z.array(z.number().int().min(0).max(679)).max(680),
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
    (data) =>
      data.start <= data.end && data.values.length === (data.status === "ok" ? data.width * data.height : 0),
  );
/** 仅限本次预览会话的热度矩阵。 */
export type HeatResponse = z.infer<typeof heatResponse>;
