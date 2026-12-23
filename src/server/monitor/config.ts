/** 门店监控私有源配置。由 Next.js 服务端与 Node 24 网关启动脚本共用，禁止导入客户端。 */
import { createHmac } from "node:crypto";
import { open } from "node:fs/promises";
import { resolve } from "node:path";
import { z } from "zod";

const id = z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/);
const rtsp = z.url({ protocol: /^rtsps?$/ }).max(4096);
export const configSchema = z.object({
  accessKey: z.string().regex(/^[a-f0-9]{48}$/),
  sources: z.array(z.object({
    shopId: z.string().regex(/^[a-zA-Z0-9_-]{1,90}$/),
    id, label: z.string().trim().min(1).max(32).regex(/^(?!.*rtsps?:\/\/)/i),
    main: rtsp, sub: rtsp.optional(),
  }).strict()).max(512),
}).strict().refine(({ sources }) =>
  new Set(sources.map(s => s.shopId + "/" + s.id)).size === sources.length);

/** 原始地址仅供同机网关取流，各机位限所属门店使用。 */
export type PrivateMonitorConfig = z.infer<typeof configSchema>;

/** 打开受限文件并检查权限，不将包含 RTSP 的底层解析错误带到日志或用户界面。 */
export async function readPrivateConfig(): Promise<PrivateMonitorConfig> {
  const path = resolve(/*turbopackIgnore: true*/ process.env.SHOP_DATA_DIR || ".shop-data", "monitor/config.json");
  const file = await open(path, "r");
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > 1024 * 1024 || (stat.mode & 0o077)) throw new Error("配置权限或大小错误");
    return configSchema.parse(JSON.parse(await file.readFile("utf8")));
  } finally {
    await file.close();
  }
}

/** 网关只在回环地址接受播放协商，另用专属密码隔离同机其他进程。 */
export function gatewayAccess(key: string) {
  return {
    address: "127.0.0.1:18889",
    user: "plaza",
    password: createHmac("sha256", key).update("monitor/gateway").digest("hex"),
  };
}

/** 按门店和机位创建不包含上游地址的内部路径。 */
export function mediaPath(shopId: string, sourceId: string, quality: "main" | "sub"): string {
  return [shopId, sourceId, quality].join("/");
}

/** 试算进程只在本机受限目录内监听 Unix 套接字。 */
export function analysisSocket(): string {
  return resolve(/*turbopackIgnore: true*/ process.env.SHOP_DATA_DIR || ".shop-data", "monitor/analysis.sock");
}
