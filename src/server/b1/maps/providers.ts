/** 供应商适配契约。经纬度均用 GCJ-02，第三方原始响应不进入会话。 */
import { AsyncLocalStorage } from "node:async_hooks";
import { boundedBody } from "@/server/request";
import type { B1MapPlace, B1MapPoint, B1MapRequest, B1MapRoute, B1PlaceDetail } from "@/domain/b1/map-investigation";
import { haversine } from "../../../../third-party/site-selection/geo";

export type Coordinates = Pick<B1MapPoint, "lat" | "lng">;
export interface Nearby {
  places: B1MapPlace[];
  raw: number;
  limited: boolean;
}
export type GeocodeIssue = "no_match" | "ambiguous" | "coarse";
/** 概览不指定关键词，定向查询保留原始检索词和可选的地图原生分类。 */
export type NearbyQuery = Pick<B1MapRequest, "keyword" | "osmTags">;
/** 各地图提供方只接收单次操作所需的已授权位置、检索条件和取消信号。 */
export interface MapProvider {
  source: string;
  /** 支持独立于地名的 OpenStreetMap 主标签查询。 */
  supportsOsmTags?: true;
  geocode(address: string, city: string, signal?: AbortSignal, report?: (code: GeocodeIssue) => void): Promise<B1MapPoint | undefined>;
  detail(id: string, signal?: AbortSignal, knownPlace?: B1MapPlace): Promise<B1PlaceDetail | undefined>;
  walkingMatrix?(origins: B1MapPoint[], destination: B1MapPoint, signal?: AbortSignal): Promise<(B1MapRoute | undefined)[]>;
  nearby(point: B1MapPoint, query: NearbyQuery, radius: number, signal?: AbortSignal): Promise<Nearby>;
  walk(origin: B1MapPoint, destination: B1MapPoint, signal?: AbortSignal): Promise<B1MapRoute | undefined>;
}

export function object(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}
export function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}
export function word(value: unknown): string {
  return typeof value === "string" ? value.trim().slice(0, 240) : "";
}
export function number(value: unknown): number | undefined {
  if (typeof value !== "number" && !(typeof value === "string" && value.trim())) return;
  const n = Number(value);
  return Number.isFinite(n) ? n : undefined;
}
export function point(lngValue: unknown, latValue: unknown): Coordinates | undefined {
  const lng = number(lngValue),
    lat = number(latValue);
  if (lng === undefined || lat === undefined || Math.abs(lng) > 180 || Math.abs(lat) > 90) return;
  return { lng, lat };
}
/** 仅本次经营诊断调用的传输钩子。并发工具之间隔离，计量方无法读取地图密钥或坐标。 */
export const mapTransfer = new AsyncLocalStorage<(sent: number, limit: number) => (received: number) => void>();
/** 单个地图 JSON 的解码后上限，包括无长度或压缩传输。 */
const responseLimit = 2 * 1024 * 1024;

/** 每个真实出站动作单独预留，未获得完整响应时保留待核对状态。 */
export async function getJson(url: URL, signal?: AbortSignal): Promise<Record<string, unknown>> {
  signal?.throwIfAborted();
  const settle = mapTransfer.getStore()?.(Buffer.byteLength(url.href), responseLimit);
  const timeout = AbortSignal.timeout(8200);
  const response = await fetch(url, {
    cache: "no-store",
    redirect: "error",
    signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
    headers: {
      Accept: "application/json",
      "User-Agent": "NFC-Agent-Plaza-B1/1.0 (merchant map investigation)",
    },
  });
  if (!settle) {
    if (!response.ok) throw new Error("地图服务暂时未能响应");
    return object(await response.json());
  }
  if (!response.body) {
    settle(0);
    throw new Error("地图服务没有返回内容");
  }
  try {
    const body = await boundedBody(response, responseLimit);
    settle(body.length);
    if (!response.ok) throw new Error("地图服务暂时未能响应");
    return object(JSON.parse(body.toString("utf8")));
  } finally {
    if (!response.bodyUsed) await response.body?.cancel();
  }
}
export function buildUrl(base: string, args: Record<string, string>): URL {
  const url = new URL(base);
  for (const [name, value] of Object.entries(args)) if (value) url.searchParams.set(name, value);
  return url;
}
export function distance(a: Coordinates, b: Coordinates): number {
  return Math.round(haversine(a.lat, a.lng, b.lat, b.lng));
}
export function place(
  source: string,
  id: string,
  name: string,
  at: Coordinates,
  address: string,
  center: Coordinates,
  floor?: string,
): B1MapPlace {
  return {
    ...at,
    id: source + ":" + id,
    name,
    address,
    source,
    distanceMeters: distance(center, at),
    references: [{ source, id }],
    ...(floor ? { floor } : {}),
  };
}
export function route(
  origin: B1MapPoint,
  destination: B1MapPoint,
  source: string,
  meters: unknown,
  seconds: unknown,
  path: [number, number][],
): B1MapRoute | undefined {
  const distanceMeters = number(meters),
    durationSeconds = number(seconds);
  if (
    distanceMeters === undefined ||
    durationSeconds === undefined ||
    distanceMeters < 0 ||
    durationSeconds < 0
  )
    return;
  return {
    origin,
    destination,
    source,
    distanceMeters: Math.round(distanceMeters),
    durationSeconds: Math.round(durationSeconds),
    path,
  };
}
