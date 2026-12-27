/** 设备树仅提供门店内的显示偏好，视频源、分析规则和分屏有各自的配置。 */
import { z } from "zod";
import { MONITOR_LIMITS, monitorIdSchema } from "./monitor";

export const MONITOR_TREE_LIMITS = { groups: 64, name: 32 } as const;

export function defaultCameraName(number: number): string {
  return "摄像头 " + String(number).padStart(2, "0");
}

const name = z.string().trim().min(1).max(MONITOR_TREE_LIMITS.name)
  .regex(/^(?!.*:\/\/)\P{Cc}+$/u, "名称不能包含地址或控制字符。");
const group = z.strictObject({ id: monitorIdSchema, name, parentId: monitorIdSchema.nullable() });
const device = z.strictObject({
  id: monitorIdSchema, number: z.int().positive().optional(), name, groupId: monitorIdSchema.nullable(), hidden: z.boolean(),
});

export type MonitorTreeGroup = z.infer<typeof group>;
export type MonitorTreeDevice = z.infer<typeof device>;

/** 分组与设备分别按数组顺序排列，null 表示直接挂在门店下。 */
export const monitorTreeSchema = z.strictObject({
  version: z.int().nonnegative(),
  groups: z.array(group).max(MONITOR_TREE_LIMITS.groups),
  devices: z.array(device).max(MONITOR_LIMITS.cameras),
}).superRefine(({ groups, devices }, ctx) => {
  if (groups.length > MONITOR_TREE_LIMITS.groups || devices.length > MONITOR_LIMITS.cameras) return;
  const byId = new Map(groups.map(g => [g.id, g]));
  if (byId.size !== groups.length) {
    ctx.addIssue({ code: "custom", message: "分组编号不可重复。" });
    return;
  }
  const siblings = new Set<string>();
  for (const g of groups) {
    const key = (g.parentId ?? "") + "/" + g.name.normalize().toLowerCase();
    if (siblings.has(key)) {
      ctx.addIssue({ code: "custom", message: "同一级下的分组名称不可重复。" });
      return;
    }
    siblings.add(key);
    const ancestors = new Set([g.id]);
    let parent = g.parentId;
    while (parent !== null) {
      const node = byId.get(parent);
      if (!node || ancestors.has(parent)) {
        ctx.addIssue({ code: "custom", message: "上级分组不存在或形成了循环。" });
        return;
      }
      ancestors.add(parent);
      parent = node.parentId;
    }
  }
  if (new Set(devices.map(d => d.id)).size !== devices.length) {
    ctx.addIssue({ code: "custom", message: "每个机位只能出现一次。" });
  }
  if (devices.some(d => d.groupId !== null && !byId.has(d.groupId))) {
    ctx.addIssue({ code: "custom", message: "机位所属分组不存在。" });
  }
});

export type MonitorTree = z.infer<typeof monitorTreeSchema>;
