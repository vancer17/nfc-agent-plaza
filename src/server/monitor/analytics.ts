/** 单墙读取边缘服务的最新匿名结果。仅连接固定回环地址，读取失败不会触碰视频播放。 */
import "server-only";
import { createHmac } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { getServerRuntimeConfig } from "@/config/runtime";
import { mixedMonitorIdSchema, monitorIdSchema, splitWallKey } from "@/domain/monitor";
import {
  analysisBoxSchema, analysisItemSchema, type AnalysisConfig, type AnalysisSnapshot, type AnalysisItem,
} from "@/domain/monitor-analytics";
import { sameShopOrigin, ShopError } from "@/server/shops/http";
import { requireMonitorAccess } from "./access";
import { todayIndicators } from "./observation";
import { countedBoxes } from "./counted-boxes";
import { readAnalysisConfig } from "./repository";

const wallLimit = 9;
/** 先限制整墙响应大小，逐路核对时再解析观测，避免一条坏数据抹掉整墙结果。 */
const workerEnvelope = z.strictObject({ items: z.unknown().array().max(wallLimit) });
/** 只有内部快照携带续轨框和计数标志。对外沿用原有事件格式，兼容已打开的监控台。 */
const workerItem = analysisItemSchema.extend({
  boxes: analysisBoxSchema.extend({ counted: z.boolean().optional() }).array().max(200),
});

/** 每个请求独立保存当前墙的授权规则和凭据；只有 config 可发给浏览器。 */
type Access = Awaited<ReturnType<typeof requireMonitorAccess>>;

interface Scope {
  config: AnalysisConfig;
  token: string;
}

/** 限制为最多九个机位，禁止任意源和额外转发参数。 */
function requestedCameras(request: Request, mixed: boolean) {
  const schema = mixed ? mixedMonitorIdSchema : monitorIdSchema;
  const query = new URL(request.url).searchParams;
  const ids = query.get("cameraIds")?.split(",") ?? [];
  const states = query.get("states") === "1";
  const visits = query.get("visits") === "1";
  const occupancy = query.get("occupancy") === "1";
  const indicators = query.get("indicators") === "1";
  if (query.size !== 1 + Number(indicators) + Number(states) + Number(visits) + Number(occupancy) ||
      !ids.length || ids.length > wallLimit || new Set(ids).size !== ids.length ||
      ids.some(/** 机位名必须符合监控台的公开格式。 */ id => !schema.safeParse(id).success)) {
    throw new ShopError(422, "请指定当前画面内的机位。");
  }
  return { ids: new Set(ids), states, visits, occupancy, indicators };
}

/** 重新核验会话、门店归属、机位、码流及其地址指纹，避免连接期间换源仍收到旧框。 */
function scope(shopId: string, ids: Set<string>, { owner, auth }: Access): Scope {
  const config = readAnalysisConfig(owner, shopId, auth);
  const cameras = config.cameras.filter(/** 仅订阅本墙所需机位。 */ c => ids.has(c.cameraId) && c.enabled);
  return {
    config: { version: config.version, cameras },
    token: createHmac("sha256", auth.accessKey).update("monitor/analytics/snapshot").digest("hex"),
  };
}

/** 即使上游省略或谎报 Content-Length 也限制实际字节，避免大结果占用监控台进程。 */
async function decodeResponse(response: Response, config: AnalysisConfig): Promise<unknown[]> {
  // 旧额度外只为本墙已授权的统计区预留明细，每区至多 200 条、每条 128 字节。
  const limit = 1024 * 1024 + config.cameras.reduce((bytes, c) => bytes + c.zones.length * 200 * 128, 0);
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
  const path = new URL(`http://127.0.0.1:${getServerRuntimeConfig().monitor.visionSnapshotPort}/snapshot`);
  path.searchParams.set("shopId", shopId);
  path.searchParams.set("cameraIds", current.config.cameras.map(/** 只向服务传入内部机位标识。 */ c => c.cameraId).join(","));
  try {
    const response = await fetch(path, {
      headers: { Authorization: "Bearer " + current.token }, redirect: "error", cache: "no-store",
      signal: AbortSignal.any([signal, AbortSignal.timeout(750)]),
    });
    return await decodeResponse(response, current.config);
  } catch {
    return [];
  }
}

/** 对照请求完成后的权限，剔除换绑前、重复或不属于该机位的快照。 */
function checkedSnapshot(raw: unknown[], config: AnalysisConfig, start: number, options: ReturnType<typeof requestedCameras>): AnalysisSnapshot {
  const items: AnalysisItem[] = [];
  for (const rule of config.cameras) {
    const matches = raw.filter(/** 重复项中即使只有一条合规，该机位仍然有歧义。 */ it =>
      typeof it === "object" && it !== null && "cameraId" in it && it.cameraId === rule.cameraId);
    if (matches.length !== 1) continue;
    const parsed = workerItem.safeParse(matches[0]);
    if (!parsed.success) continue;
    const item = parsed.data;
    if (item.sourceId !== rule.sourceId || item.revision !== rule.revision || item.quality !== rule.quality) continue;
    if (item.summary?.zones.some(/** 不能引入其他机位的统计区域。 */ zone =>
      !rule.zones.some(/** 统计区域需在当前修订中存在。 */ configured => configured.key === zone.key))) continue;
    const ageMs = Math.min(Number.MAX_SAFE_INTEGER, item.ageMs + Math.ceil(performance.now() - start));
    const status = item.status === "ok" && ageMs >= 1000 ? "stale" : item.status;
    const boxes = status === "ok" ? countedBoxes(item.boxes, item.summary?.current, options.states) : [];
    if (!boxes) continue;
    const occupancy = options.occupancy && status === "ok";
    if (!occupancy) delete item.dayHeat;
    if (item.summary) {
      delete item.summary.doorStatus;
      delete item.summary.interrupted;
      // 旧页面严格校验字段。区域经营指标与旧逐人明细独立协商，过期时撤下动态数据。
      if (!occupancy) for (const zone of item.summary.zones) delete zone.occupancy;
      if (options.visits && status === "ok") {
        // 同一人可以在重叠区域中各出现一次，但必须在本次可呈现的计数集合内。
        const visible = new Set(boxes.map(box => box.trackId));
        if (item.summary.zones.some(zone =>
          "active" in zone && zone.active.some(visit => !visible.has(visit.trackId)))) continue;
      } else {
        item.summary.zones = item.summary.zones.map(({ key, current, entries, visits, dwellSeconds, occupancy }) =>
          ({ key, current, entries, visits, dwellSeconds, occupancy }));
      }
    }
    items.push({ ...item, ageMs, status, boxes });
  }
  return { items };
}

type WorkerRead = { shopId: string; start: number; raw: unknown[] };

/** 每店独立计算版本、帧龄与重试间隔。慢机位所在门店只占用自己的一个在途请求。 */
function channel(request: Request, shopId: string, ids: Set<string>, initial: Access,
  options: ReturnType<typeof requestedCameras>, mixed: boolean) {
  function load(access: Access) {
    try { return scope(shopId, ids, access); }
    catch (error) {
      // 仅隔离已核权门店的存量标定格式错误。会话、门店归属和系统错误仍按原路径拒绝。
      if (mixed && (error instanceof SyntaxError || error instanceof z.ZodError)) return undefined;
      throw error;
    }
  }
  let current = load(initial);
  const decorate = options.indicators ? todayIndicators(shopId) : undefined;
  const encode = (payload: AnalysisConfig | AnalysisSnapshot) => JSON.stringify(mixed ? { shopId, payload } : payload);
  const handshake = () => current ? "event: config\ndata: " + encode(current.config) + "\n\n"
    : "event: unavailable\ndata: " + JSON.stringify({ shopId }) + "\n\n";
  let config = handshake(), previous = "", wait = 0;
  return {
    handshake: config,
    async read(signal: AbortSignal): Promise<WorkerRead> {
      if (wait) await delay(wait, undefined, { signal });
      const start = performance.now();
      const raw = current ? await readWorker(shopId, current, signal) : [];
      return { shopId, start, raw };
    },
    async check(result: WorkerRead, signal: AbortSignal) {
      signal.throwIfAborted();
      current = load(await requireMonitorAccess(request));
      signal.throwIfAborted();
      if (!current) { wait = 1000; return { items: [] }; }
      const snapshot = checkedSnapshot(result.raw, current.config, result.start, options);
      decorate?.(current.config, snapshot);
      wait = snapshot.items.length ? 90 : 1000;
      return snapshot;
    },
    message(snapshot: AnalysisSnapshot) {
      let message = "";
      const version = handshake();
      if (config !== version) {
        config = version;
        previous = "";
        message = config;
      }
      if (!current) return message;
      const key = JSON.stringify(snapshot.items.map(
        /** 只有帧龄自然增长时不重发整幅热度和框。 */
        item => [item.cameraId, item.streamEpoch, item.seq, item.status, item.heat?.validSeconds, item.dayHeat?.validSeconds],
      ));
      if (key !== previous) {
        previous = key;
        message += "data: " + encode(snapshot) + "\n\n";
      }
      return message;
    },
  };
}

/** 单店沿用原事件协议，混合墙用门店标识包裹每次推送。每店沿用单店鉴权与过滤。 */
export async function analysisResponse(request: Request, shopId: string | undefined, stream: boolean): Promise<Response> {
  sameShopOrigin(request);
  const mixed = shopId === undefined;
  const options = requestedCameras(request, mixed);
  const initial = await requireMonitorAccess(request);
  const groups = new Map<string, Set<string>>();
  if (shopId !== undefined) groups.set(shopId, options.ids);
  else {
    for (const key of options.ids) {
      const { shopId: shop, id } = splitWallKey(key);
      if (!initial.auth.sources.some(source => source.shopId === shop && source.cameraId === id && source.enabled)) {
        throw new ShopError(404, "找不到可查看的机位。");
      }
      const group = groups.get(shop) ?? new Set<string>();
      groups.set(shop, group.add(id));
    }
  }
  // 开始访问检测进程之前完成所有门店的归属验证。
  const channels = new Map([...groups].map(([shop, ids]) => [shop, channel(request, shop, ids, initial, options, mixed)]));
  if (!stream && shopId !== undefined) {
    const single = channels.get(shopId)!;
    return Response.json(await single.check(await single.read(request.signal), request.signal));
  }
  const stop = new AbortController();
  const signal = AbortSignal.any([request.signal, stop.signal]);
  const encoder = new TextEncoder();
  const pending = new Map<string, Promise<WorkerRead>>();
  let lastWrite = Date.now();

  const body = new ReadableStream<Uint8Array>({
    start(controller): void {
      controller.enqueue(encoder.encode([...channels.values()].map(store => store.handshake).join("")));
    },
    /** 背压时各店最多保留一份结果，写出前复核权限、修订和帧龄。 */
    async pull(controller): Promise<void> {
      try {
        while (!signal.aborted && channels.size) {
          for (const [shop, store] of channels) {
            if (!pending.has(shop)) pending.set(shop, store.read(signal));
          }
          const result = await Promise.race(pending.values());
          pending.delete(result.shopId);
          const store = channels.get(result.shopId)!;
          let message: string;
          try {
            message = store.message(await store.check(result, signal));
          } catch (error) {
            if (signal.aborted || !mixed || !(error instanceof ShopError) || error.status !== 404) throw error;
            channels.delete(result.shopId);
            message = "event: unavailable\ndata: " + JSON.stringify({ shopId: result.shopId }) + "\n\n";
          }
          if (!message && Date.now() - lastWrite < 5000) continue;
          lastWrite = Date.now();
          controller.enqueue(encoder.encode(message || ": keep-alive\n\n"));
          return;
        }
      } catch (error) {
        if (!signal.aborted && error instanceof ShopError && [401, 403, 404].includes(error.status)) {
          controller.enqueue(encoder.encode(`event: revoked\ndata: ${JSON.stringify({ status: error.status })}\n\n`));
        }
      }
      if (!stop.signal.aborted) {
        stop.abort();
        controller.close();
      }
    },
    cancel(): void { stop.abort(); },
  }, { highWaterMark: 0 });
  return new Response(body, { headers: { "Content-Type": "text/event-stream; charset=utf-8", "X-Accel-Buffering": "no" } });
}
