/** 门店互联的工作台边界。邀请、授权和摘要分开校验，业务时间均为 Unix 毫秒。 */
import { z } from "zod";
import notice from "./federation-notice.json";

/** 管理员逐次阅读的风险告知。版本和正文摘要均由节点在启用时记录。 */
export const NOTICE = notice.paragraphs;
export const noticeVersion = notice.version;

/** 只接受本产品的签名邀请，禁止打开、跟随或解析外部网址。 */
export const invitationLink = z.string().max("plaza://pair/v1#".length + 2900)
  .regex(/^plaza:\/\/pair\/v1#[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
const timestamp = z.int().nonnegative().max(8640000000000000);
const reference = z.string().min(1).max(256);
const revision = z.int().nonnegative();
const direction = z.enum(["out", "in"]);
const problem = z.string().max(64).nullable();
const id = { id: reference };
const relationKey = { ...id, epoch: revision };
const fingerprint = z.string().min(1).max(160);
const write = { key: z.uuid() };
const verified = { ...write, currentPassword: z.string().min(1).max(128) };

/** 浏览器只能发起已登记的操作。身份、统计窗口和数据源路径一律不从表单读取，告知版本与摘要还需在服务端复核。 */
export const command = z.discriminatedUnion("op", [
  z.strictObject({ op: z.literal("status") }),
  z.strictObject({ op: z.literal("readiness"), shopId: reference }),
  z.strictObject({ op: z.literal("enable"), ...verified, version: z.literal(noticeVersion), accepted: z.literal(true), digest: z.string().regex(/^[0-9a-f]{64}$/), revision }),
  z.strictObject({ op: z.literal("disable"), ...write }),
  z.strictObject({ op: z.literal("list") }),
  z.strictObject({ op: z.literal("invite"), ...verified, shopId: reference, source: reference }),
  z.strictObject({ op: z.literal("join"), ...write, link: invitationLink }),
  z.strictObject({ op: z.literal("approve"), ...verified, ...id, code: fingerprint }),
  z.strictObject({ op: z.literal("cancel"), ...write, ...id }),
  z.strictObject({ op: z.enum(["pause", "retry"]), ...write, ...relationKey }),
  z.strictObject({ op: z.enum(["resume", "renew", "remove"]), ...verified, ...relationKey }),
  z.strictObject({ op: z.literal("summary"), ...relationKey }),
]);

/** 启用后可核对指定本地门店是否具备共享入口，不返回来源明细。 */
export const readiness = z.strictObject({ available: z.boolean() });
/** 只有工作台能在本地核对当前门店能否进入监控，节点无权指定跳转或提供设备信息。 */
export const shopReadiness = readiness.extend({ monitor: z.literal(true).optional() });
/** 服务启用状态和管理员已接受的版本。 */
export const serviceStatus = z.strictObject({
  enabled: z.boolean(), revision, acceptedVersion: z.string().nullable(), acceptedAt: timestamp.nullable(),
  node: reference.nullable(), problem,
});
/** 互联目录只包含公开短标识和单向授权，不混入工作台的本地门店及设备范围。 */
export const directory = z.strictObject({
  node: reference,
  sources: z.array(z.strictObject({ ...id, shopId: reference, label: reference })).max(256),
  pending: z.strictObject({
    ...id, direction, label: reference, stage: z.enum(["waiting", "review", "approved", "failed"]),
    peer: reference.nullable(), code: fingerprint.nullable(), expiresAt: timestamp, until: timestamp.nullable(), problem,
  }).nullable(),
  relations: z.array(z.strictObject({
    ...id, direction, peer: reference, label: reference,
    state: z.enum(["active", "paused", "expired", "suspended"]),
    connected: z.boolean(), until: timestamp, epoch: revision, problem,
  })).max(256),
});
/** 原图为本机生成的单码 PNG，禁止由节点指定外部图片地址。 */
export const invitation = z.strictObject({
  link: invitationLink, png: z.string().max(256 * 1024).regex(/^iVBORw0KGgo[A-Za-z0-9+/]*={0,2}$/), expiresAt: timestamp,
});
/** 仅完整或部分观测可携带次数。缺测与零次必须始终可区分。 */
export const observation = z.strictObject({
  leaseUntil: timestamp, firstWindowEnd: timestamp.optional(),
  summary: z.strictObject({
    state: z.enum(["complete", "partial", "missing", "pending", "waiting", "delayed", "unplanned", "unavailable"]),
    start: timestamp, end: timestamp, asOf: timestamp, revision,
    plannedMs: z.int().min(0).max(300000), validMs: z.int().min(0).max(300000), entries: z.int().nonnegative().nullable(),
  }).refine(
    /** 毫秒精度核对计划上限及覆盖率，禁止不足一窗的数据被向上取整。 */
    ({ start, end, plannedMs, validMs, entries, state }): boolean => {
      if (end % 300000 || end - start !== 300000 || validMs > plannedMs) return false;
      if (state === "complete") return entries !== null && validMs === 300000;
      if (state === "partial") return entries !== null && validMs > 0 && validMs < 300000;
      return entries === null;
    },
  ),
});
/** 非查询操作只返回成功标记，变更后的状态单独重新核对。 */
export const acknowledgement = z.strictObject({ ok: z.literal(true) });
/** 互联命令来自工作台，写请求携带独立幂等键。 */
export type Command = z.infer<typeof command>;
/** 门店管理使用的节点状态。 */
export type ServiceStatus = z.infer<typeof serviceStatus>;
/** 过期的风险告知不能恢复原有业务权限。 */
export function isEnabled(status: ServiceStatus | null): boolean {
  return !!status?.enabled && status.acceptedVersion === noticeVersion && status.acceptedAt !== null;
}
/** 单次互联页面的业务目录。 */
export type Directory = z.infer<typeof directory>;
/** 每项只读授权限定一个来源和代次。 */
export type Relation = Directory["relations"][number];
/** 配对与查看摘要共用的单一统计范围。 */
export const CROSSING_LABEL = "脚点门线 · 五分钟进入人次（估算）";
/** 只在签发页内存中保存的一次性邀请。 */
export type Invitation = z.infer<typeof invitation>;
/** 按来源许可短时显示的统计结果。 */
export type Observation = z.infer<typeof observation>;

/** 对端错误只能投影为工作台预先定义的描述，不透传任意异常或设备地址。 */
const feedback = new Map<string, string>([
  ["disabled", "本机互联已关闭，请在「门店管理 → 客流共享」重新启用。"],
  ["unavailable", "互联服务暂不可用，请检查本机服务后重试。"],
  ["unconfigured", "本机尚未配置互联服务，请联系安装人员。"],
  ["forbidden", "当前身份无权执行此操作。"],
  ["stale", "状态已变化，请刷新后重新确认。"],
  ["conflict", "已有其他操作正在进行，请刷新后重试。"],
  ["peer_invalid", "对端配对凭据已失效。请解除旧配对，核实对端身份后重新配对。"],
  ["source_invalid", "请检查门店绑定、入口标定与客流分析开关。"],
  ["invalid_invite", "邀请无效，请获取新的邀请。"],
  ["expired", "已超过有效期，请重新发起。"],
  ["clock", "请检查双方主机时钟是否同步。"],
  ["renewal_due", "节点身份清单将在 6 小时内到期，请联系安装人员检查自动更新。到期后将暂停互联。"],
  ["certificate", "节点证明已失效，请更新身份清单。"],
  ["authorization", "授权状态有变化，请重新核对。"],
  ["protocol", "双方服务版本不兼容，请更新服务。"],
  ["broker", "信令服务不可达，请检查网络后重试。"],
  ["contact", "正在等待对端上线，立即重试只会提前唤醒本机。"],
  ["ice", "无法直连，请检查两端网络是否允许点对点通信。"],
  ["offline", "对端尚未连接，请稍后重试。"],
  ["invalid", "请检查输入内容。"],
  ["denied", "未通过节点身份或授权检查。"],
  ["timeout", "连接超时，请检查双方状态。"],
]);

/** 输出可读的恢复提示，未知问题统一按服务故障处理。 */
export function reason(code: string): string {
  return feedback.get(code) ?? "互联服务异常，请检查节点配置后重试。";
}
