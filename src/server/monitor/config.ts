/** 门店监控私有源配置。由 Next.js 服务端与 Node 24 网关启动脚本共用，禁止导入客户端。 */
import { createHmac } from "node:crypto";
import { open } from "node:fs/promises";
import { resolve } from "node:path";
import { z } from "zod";

const id = z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/);
const rtsp = z.url({ protocol: /^rtsps?$/ }).max(4096);
const label = z.string().trim().min(1).regex(/^(?!.*rtsps?:\/\/)\P{Cc}+$/iu);
const sourceSchema = z.strictObject({
  shopId: z.string().regex(/^[a-zA-Z0-9_-]{1,90}$/),
  id, label: label.max(32), main: rtsp, sub: rtsp.optional(),
  cameraId: id.optional(), enabled: z.boolean().optional(), group: label.max(24).optional(),
}).transform(/** 新机位直接使用源标识，迁移机位沿用关联历史统计的编号。 */ source => ({
  ...source, cameraId: source.cameraId ?? source.id, enabled: source.enabled ?? true, group: source.group ?? "默认分组",
}));

/** 同店内分别保证机位、来源唯一，跨店可重用源名。 */
export const configSchema = z.object({
  accessKey: z.string().regex(/^[a-f0-9]{48}$/),
  sources: z.array(sourceSchema).max(512),
}).strict().refine(/** 先校验最终机位编号，避免兼容旧清单时产生歧义。 */ ({ sources }) => {
  const aliases = new Set<string>();
  const cameras = new Map<string, Set<string>>();
  for (const source of sources) {
    const ids = cameras.get(source.shopId) ?? new Set<string>();
    const alias = source.shopId + "/" + source.id;
    if (ids.size >= 64 || ids.has(source.cameraId) || aliases.has(alias)) return false;
    aliases.add(alias);
    cameras.set(source.shopId, ids.add(source.cameraId));
  }
  return true;
});

/** 原始地址仅供同机网关取流，各机位限所属门店使用。 */
export type PrivateMonitorConfig = z.infer<typeof configSchema>;

/** 打开受限文件并检查权限，不将包含 RTSP 的底层解析错误带到日志或用户界面。 */
export async function readPrivateConfig(configuredPath?: string): Promise<PrivateMonitorConfig> {
  const path = configuredPath || resolve(/*turbopackIgnore: true*/ process.env.SHOP_DATA_DIR || ".shop-data", "monitor/config.json");
  const file = await open(path, "r");
  try {
    const stat = await file.stat();
    // Windows 以目录 ACL 控制权限，Node 返回的模拟 POSIX 位不表示其他账户具有读取权限。
    if (!stat.isFile() || stat.size > 1024 * 1024 ||
        (process.platform !== "win32" && (stat.mode & 0o077))) throw new Error("配置权限或大小错误");
    return configSchema.parse(JSON.parse(await file.readFile("utf8")));
  } finally {
    await file.close();
  }
}

/** 网关只在回环地址接受播放协商，另用专属密码隔离同机其他进程。 */
export function gatewayAccess(key: string, address = "127.0.0.1:18889") {
  return {
    address,
    user: "plaza",
    password: createHmac("sha256", key).update("monitor/gateway").digest("hex"),
  };
}

/** 按门店和机位创建不包含上游地址的内部路径。 */
export function mediaPath(shopId: string, sourceId: string, quality: "main" | "sub"): string {
  return [shopId, sourceId, quality].join("/");
}
