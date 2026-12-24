/** 单墙读取边缘服务的最新匿名结果。仅连接固定回环地址，读取失败不会触碰视频播放。 */
import "server-only";
import { createHmac } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { monitorIdSchema } from "@/domain/monitor";
import {
  analysisItemSchema, type AnalysisConfig, type AnalysisSnapshot, type AnalysisItem,
} from "@/domain/monitor-analytics";
import { sameShopOrigin, ShopError, shopIdentity } from "@/server/shops/http";
import { requireMonitorAccess } from "./access";
import { readAnalysisConfig } from "./repository";

const wallLimit = 9;
/** 先限制整墙响应大小，逐路核对时再解析观测，避免一条坏数据抹掉整墙结果。 */
const workerEnvelope = z.strictObject({ items: z.unknown().array().max(wallLimit) });

/** 每个请求独立保存当前墙的授权规则和凭据；只有 config 可发给浏览器。 */
interface Scope {
  config: AnalysisConfig;
  token: string;
}

/** 限制为最多九个机位，禁止任意源和额外转发参数。 */
function requestedCameras(request: Request): Set<string> {
  const query = new URL(request.url).searchParams;
  const ids = query.get("cameraIds")?.split(",") ?? [];
  if (query.size !== 1 || !ids.length || ids.length > wallLimit || new Set(ids).size !== ids.length ||
      ids.some(/** 机位名必须符合监控台的公开格式。 */ id => !monitorIdSchema.safeParse(id).success)) {
    throw new ShopError(422, "请指定当前画面内的机位。");
  }
  return new Set(ids);
}

/** 重新核验会话、门店归属、机位、码流及其地址指纹，避免连接期间换源仍收到旧框。 */
async function scope(request: Request, shopId: string, ids: Set<string>): Promise<Scope> {
  const auth = await requireMonitorAccess(request);
  const config = readAnalysisConfig(shopIdentity(request).owner, shopId, auth);
  const cameras = config.cameras.filter(/** 仅订阅本墙所需机位。 */ c => ids.has(c.cameraId) && c.enabled);
  return {
    config: { version: config.version, cameras },
    token: createHmac("sha256", auth.accessKey).update("monitor/analytics/snapshot").digest("hex"),
  };
}

/** 即使上游省略或谎报 Content-Length 也限制实际字节，避免大结果占用监控台进程。 */
async function decodeResponse(response: Response): Promise<unknown[]> {
  const limit = 1024 * 1024;
  if (!response.ok || !response.headers.get("content-type")?.startsWith("application/json") ||
      Number(response.headers.get("content-length")) > limit || !response.body) {
    await response.body?.cancel();
    throw new Error("分析响应不可用");
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > limit) {
        await reader.cancel();
        throw new Error("分析响应过大");
      }
      chunks.push(value);
    }
    return workerEnvelope.parse(JSON.parse(Buffer.concat(chunks).toString("utf8"))).items;
  } finally { reader.releaseLock(); }
}

/** 结果读取失败仅清空检测图层。没有启用分析的机位时不访问边缘服务。 */
async function readWorker(shopId: string, current: Scope, signal: AbortSignal): Promise<unknown[]> {
  if (!current.config.cameras.length) return [];
  const path = new URL("http://127.0.0.1:18555/snapshot");
  path.searchParams.set("shopId", shopId);
  path.searchParams.set("cameraIds", current.config.cameras.map(/** 只向服务传入内部机位标识。 */ c => c.cameraId).join(","));
  try {
    const response = await fetch(path, {
      headers: { Authorization: "Bearer " + current.token }, redirect: "error", cache: "no-store",
      signal: AbortSignal.any([signal, AbortSignal.timeout(750)]),
    });
    return await decodeResponse(response);
  } catch {
    return [];
  }
}

/** 对照请求完成后的权限，剔除换绑前、重复或不属于该机位的快照。 */
function checkedSnapshot(raw: unknown[], config: AnalysisConfig, start: number): AnalysisSnapshot {
  const items: AnalysisItem[] = [];
  for (const rule of config.cameras) {
    const matches = raw.filter(/** 重复项中即使只有一条合规，该机位仍然有歧义。 */ it =>
      typeof it === "object" && it !== null && "cameraId" in it && it.cameraId === rule.cameraId);
    if (matches.length !== 1) continue;
    const parsed = analysisItemSchema.safeParse(matches[0]);
    if (!parsed.success) continue;
    const item = parsed.data;
    if (item.sourceId !== rule.sourceId || item.revision !== rule.revision || item.quality !== rule.quality) continue;
    if (item.summary?.zones.some(/** 不能引入其他机位的统计区域。 */ zone =>
      !rule.zones.some(/** 统计区域需在当前修订中存在。 */ configured => configured.key === zone.key))) continue;
    const ageMs = Math.min(Number.MAX_SAFE_INTEGER, item.ageMs + Math.ceil(performance.now() - start));
    const status = item.status === "ok" && ageMs >= 1000 ? "stale" : item.status;
    items.push({ ...item, ageMs, status, boxes: status === "ok" ? item.boxes : [] });
  }
  return { items };
}

/** 订阅及按需查询共用同一条门店访问与快照过滤路径。 */
export async function analysisResponse(request: Request, shopId: string, stream: boolean): Promise<Response> {
  sameShopOrigin(request);
  const ids = requestedCameras(request);
  let current = await scope(request, shopId, ids);

  /** 发送前复核版本与权限，计算保守帧龄。 */
  async function latest(signal: AbortSignal): Promise<AnalysisSnapshot> {
    const start = performance.now();
    const snapshot = await readWorker(shopId, current, signal);
    signal.throwIfAborted();
    current = await scope(request, shopId, ids);
    signal.throwIfAborted();
    return checkedSnapshot(snapshot, current.config, start);
  }

  if (!stream) return Response.json(await latest(request.signal));
  const stop = new AbortController();
  const signal = AbortSignal.any([request.signal, stop.signal]);
  const encoder = new TextEncoder();
  let config = JSON.stringify(current.config), previous = "", wait = 0, lastWrite = Date.now();

  const body = new ReadableStream<Uint8Array>({
    /** 配置先于任何检测结果到达；不等待分析服务。 */
    start(controller): void {
      controller.enqueue(encoder.encode("event: config\ndata: " + config + "\n\n"));
    },
    /** 每墙最多一个在途请求。下游背压暂停拉取，恢复后只读新快照。 */
    async pull(controller): Promise<void> {
      try {
        while (!signal.aborted) {
          if (wait) await delay(wait, undefined, { signal });
          const snapshot = await latest(signal);
          wait = snapshot.items.length ? 90 : 1000;
          let message = "";
          const version = JSON.stringify(current.config);
          if (config !== version) {
            config = version;
            previous = "";
            message = "event: config\ndata: " + config + "\n\n";
          }
          const key = JSON.stringify(snapshot.items.map(
            /** 只有帧龄自然增长时不重发整幅热度和框。 */
            item => [item.cameraId, item.streamEpoch, item.seq, item.status, item.heat?.validSeconds],
          ));
          if (key !== previous) {
            previous = key;
            message += "data: " + JSON.stringify(snapshot) + "\n\n";
          }
          if (!message && Date.now() - lastWrite < 5000) continue;
          lastWrite = Date.now();
          controller.enqueue(encoder.encode(message || ": keep-alive\n\n"));
          return;
        }
      } catch (error) {
        if (!signal.aborted && error instanceof ShopError && [401, 403, 404].includes(error.status)) {
          controller.enqueue(encoder.encode("event: revoked\ndata: {}\n\n"));
        }
      }
      if (!stop.signal.aborted) controller.close();
    },
    /** 浏览器取消订阅时同时取消本机读取与退避。 */
    cancel(): void { stop.abort(); },
  }, { highWaterMark: 0 });
  return new Response(body, { headers: { "Content-Type": "text/event-stream; charset=utf-8", "X-Accel-Buffering": "no" } });
}
