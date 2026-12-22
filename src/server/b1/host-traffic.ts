/** B1 单店数据源的本机客流客户端。仅由已鉴权的诊断请求触发，解析固定投影。 */
import "server-only";
import { lstat } from "node:fs/promises";
import { createConnection } from "node:net";
import { dirname, isAbsolute } from "node:path";
import { z } from "zod";
import type { diagnosisWindows } from "@/domain/b1/evidence";

const BUCKET_SECONDS = 300;
const MAX_BYTES = 2_000_000;
const count = z.int().nonnegative();
const seconds = z.number().nonnegative().max(Number.MAX_SAFE_INTEGER);
const key = z.string().regex(/^[a-z][a-z0-9_-]{0,47}$/);
const observation = z.strictObject({
  period: z.enum(["previous", "current"]),
  kind: z.enum(["view", "zone", "door"]),
  key: z.string().regex(/^(?:view-)?[a-z][a-z0-9_-]{0,47}$/),
  version: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/),
  start: count, end: count, revisions: z.array(count).min(1).max(2016),
  valid_seconds: seconds, person_seconds: seconds.nullable(), average: seconds.nullable(),
  peak: count.nullable(), in: count.nullable(), out: count.nullable(),
  dwell_count: count.nullable(), dwell_seconds: seconds.nullable(),
});
// 单一脚点统计契约；额外口径字段会被严格对象校验拒绝。
const rowSchema = observation.extend({
  histogram: z.array(count).length(18).nullable(), estimated_seconds: seconds.nullable(),
  uncertain: count.nullable(), enter: count.nullable(),
  left: count.nullable(), right: count.nullable(), both: count.nullable(),
  visible_count: count.nullable(), visible_seconds: seconds.nullable(),
  p50_upper: count.nullable(), p90_upper: count.nullable(),
});
const responseSchema = z.strictObject({
  shop: z.string(), start: count, end: count, rows: z.array(rowSchema).max(256),
});

/** 本机端点的可核验观测。可比标志仅由工作台比对两期后计算。 */
type Observation = z.infer<typeof rowSchema>;

/** 经两期同项、同口径、同规则和有效秒核查的工作台观测。 */
type VerifiedObservation = Observation & { comparable: boolean };

/** 本轮经营诊断的归属、授权时窗及聚合行。读源不可用时 rows 为 null。 */
export interface TrafficSnapshot {
  owner: string;
  shop: string;
  windows: ReturnType<typeof diagnosisWindows>;
  rows: readonly VerifiedObservation[] | null;
}

/** 校验窗口、唯一统计项、主门线和观测时长，拒绝半桶、错窗或缺测被误填的数字。 */
function validateRows(
  rows: Observation[], windows: TrafficSnapshot["windows"], doors: readonly string[],
): TrafficSnapshot["rows"] {
  const seen = new Set<string>();
  const full = new Map<string, Observation>();
  const paired = new Set<string>();
  for (const row of rows) {
    const window = windows[row.period];
    const identity = row.period + "/" + row.key;
    const valid = row.valid_seconds > 0;
    const door = row.kind === "door";
    const presence = !door && valid;
    const dwell = row.kind === "zone" && valid;
    const visible = row.kind === "view" && valid;
    let delivered = 0;
    for (const revision of row.revisions) if (revision) delivered += BUCKET_SECONDS;
    if (seen.has(identity) || (door && !doors.includes(row.key)) || row.start % BUCKET_SECONDS ||
        row.start * 1000 < Date.parse(window.start) || row.end * 1000 > Date.parse(window.end) ||
        row.end - row.start !== row.revisions.length * BUCKET_SECONDS || row.valid_seconds > delivered) {
      throw new Error("客流范围或时长不符");
    }
    seen.add(identity);
    if ((row.in !== null) !== (door && valid) || (row.out !== null) !== (door && valid) ||
        (row.person_seconds !== null) !== presence || (row.average !== null) !== presence ||
        (row.peak !== null) !== presence ||
        (row.person_seconds !== null && row.average !== row.person_seconds / row.valid_seconds)) {
      throw new Error("客流观测或均值不符");
    }
    // 只比较两个同期内全部完整五分钟的实际观测。截断的计划、授权或缺测均单列。
    if (row.valid_seconds === row.end - row.start && row.start * 1000 === Date.parse(window.start) &&
        Date.parse(window.end) - row.end * 1000 < BUCKET_SECONDS * 1000) {
      const other = full.get(row.key);
      if (other && other.kind === row.kind && other.version === row.version &&
          other.revisions.length === row.revisions.length) {
        paired.add(row.key);
      }
      full.set(row.key, row);
    }
    for (const [enabled, values] of [
      [door && valid, [row.uncertain]],
      [presence, [row.histogram, row.left, row.right, row.both]],
      [visible, [row.visible_count, row.visible_seconds]],
      [dwell, [row.enter, row.dwell_count, row.dwell_seconds, row.estimated_seconds]],
    ] as const) {
      for (const value of values) if (enabled !== (value !== null)) throw new Error("客流口径不符");
    }
    let samples = 0;
    for (const value of row.histogram ?? []) samples += value;
    if (samples !== (row.dwell_count ?? row.visible_count ?? 0) ||
        (!presence && (row.p50_upper !== null || row.p90_upper !== null))) {
      throw new Error("客流分布不符");
    }
  }
  return rows.map(
    /** 为同一个统计项的两期同时标记可比性，单期永远不参与趋势。 */
    (row: Observation): VerifiedObservation => ({ ...row, comparable: paired.has(row.key) })
  );
}

/** 由本机专用套接字取一次本周或上周及其同期，失败时让其他经营证据继续可用。 */
export async function readTraffic(
  scope: Omit<TrafficSnapshot, "rows">, path: string | undefined, primaryDoors: string | undefined, signal: AbortSignal,
): Promise<TrafficSnapshot> {
  const unavailable = { ...scope, rows: null };
  if (!path || !isAbsolute(path) || !process.getuid) return unavailable;
  try {
    const uid = process.getuid();
    const [dir, endpoint] = await Promise.all([lstat(dirname(path)), lstat(path)]);
    if (!dir.isDirectory() || !endpoint.isSocket() || dir.uid !== uid || endpoint.uid !== uid ||
        (dir.mode & 0o077) || (endpoint.mode & 0o077)) return unavailable;
    const doors = primaryDoors ? z.array(key).max(64).parse(primaryDoors.split(",")) : [];
    if (new Set(doors).size !== doors.length) return unavailable;
    const start = Math.floor(Date.parse(scope.windows.current.start) / 1000);
    const end = Math.floor(Date.parse(scope.windows.current.end) / 1000);
    const request = JSON.stringify({ op: "diagnosis", owner: scope.owner, shop: scope.shop, start, end, doors }) + "\n";
    if (Buffer.byteLength(request) > 2048) return unavailable;
    signal.throwIfAborted();
    const socket = createConnection({ path, signal: AbortSignal.any([signal, AbortSignal.timeout(4000)]) });
    const chunks: Buffer[] = [];
    let size = 0;
    try {
      socket.write(request);
      for await (const part of socket) {
        if (!Buffer.isBuffer(part) || (size += part.length) > MAX_BYTES) return unavailable;
        chunks.push(part);
      }
    } finally {
      socket.destroy();
    }
    const payload: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (typeof payload === "object" && payload && "error" in payload && payload.error === "source_invalid") {
      return unavailable;
    }
    const reply = responseSchema.parse(payload);
    if (reply.shop !== scope.shop || reply.start !== start || reply.end !== end) return unavailable;
    return { ...scope, rows: validateRows(reply.rows, scope.windows, doors) };
  } catch (error) {
    signal.throwIfAborted();
    console.warn("[经营诊断] 本轮客流数据不可用", error instanceof Error ? error.name : "unavailable");
    return unavailable;
  }
}
