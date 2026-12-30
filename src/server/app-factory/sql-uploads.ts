/** 应用工厂任务专用资料暂存。门店库只保留附件名称和大小；原件不落盘，任务结束立即清理。 */
import { mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { RequestError } from "@/server/request";
import { shopDataRoot } from "@/server/shops/database";
import type { SqlMaterial } from "./sql-agent-material";

const material = z.object({ images: z.array(z.string()), documents: z.array(z.string()) });
const ttl = 60 * 60_000;

/** 暂存位置与应用运行卷分离，目录只对 Web 账号可读。 */
function folder(): string { return join(shopDataRoot(), "factory-uploads"); }

/** 使用服务端唯一任务号，绝不使用原文件名作为路径。 */
function location(id: string): string { return join(folder(), z.uuid().parse(id)); }

/** 先持久化已处理资料，成功后才能让后台领取任务。 */
export async function stageUpload(id: string, data: SqlMaterial): Promise<void> {
  await mkdir(folder(), { recursive: true, mode: 0o700 });
  await writeFile(location(id), JSON.stringify(material.parse(data)), { mode: 0o600, flag: "wx" });
}

/** 上传文件到期、意外丢失或格式错误时阻止模型猜测内容。 */
export async function takeUpload(id: string): Promise<SqlMaterial> {
  try {
    const file = location(id);
    if ((await stat(file)).mtimeMs + ttl > Date.now()) return material.parse(JSON.parse(await readFile(file, "utf8")));
  } catch { /* 统一告知重新上传，不公开文件路径。 */ }
  throw new RequestError(422, "资料已过期或丢失，请重新上传。");
}

/** 结束、停止或重复受理时删除自己的专用资料。 */
export async function forgetUpload(id: string): Promise<void> {
  await rm(location(id), { force: true });
}

/** 清理受理前中断、排队超时及执行进程异常退出留下的孤儿材料。 */
export async function cleanUploads(): Promise<void> {
  const dir = folder();
  await mkdir(dir, { recursive: true, mode: 0o700 });
  for (const id of await readdir(dir)) {
    if (!z.uuid().safeParse(id).success) continue;
    const modified = await stat(location(id)).catch(/** 其他任务可能已先清理。 */ () => null);
    if (modified && modified.mtimeMs + ttl <= Date.now()) await forgetUpload(id);
  }
}

/** 不可发布的半成品只保留一小时，用于原项目补充要求、从上次失败继续修复。 */
export async function saveAttempt(id: string, files: Record<string, string>): Promise<void> {
  const body = JSON.stringify(files);
  if (Buffer.byteLength(body) > 512 * 1024) return;
  await mkdir(folder(), { recursive: true, mode: 0o700 });
  await writeFile(location(id), body, { mode: 0o600, flag: "wx" });
}

/** 半成品不包含试跑数据和附件，过期后从最后可用的草稿重新开始。 */
export async function readAttempt(id?: string): Promise<Record<string, string> | undefined> {
  if (!id) return;
  try {
    const file = location(id);
    if ((await stat(file)).mtimeMs + ttl > Date.now()) {
      return z.record(z.string(), z.string()).parse(JSON.parse(await readFile(file, "utf8")));
    }
  } catch { /* 半成品不作为已验证的交付依据。 */ }
}
