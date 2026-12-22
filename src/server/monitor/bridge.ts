/** 工作台与受限本机适配进程的短连接。只解析白名单响应，视频及游标均不进日志。 */
import "server-only";
import { createConnection } from "node:net";
import { z } from "zod";
import { analysisJpegHeader, jpegHeader as frame, heatResponse, monitorChannel, overlayResponse, trackingResponse,
  type DeviceAction, type HeatMetric, type HeatPeriod } from "@/domain/monitor";
import { RequestError } from "@/server/request";
import type { MonitorSession } from "./access";

/** 浏览器无法指定目标地址、上游命令和设备范围。 */
type Operation =
  | { op: "list"; proof?: string; store?: string }
  | { op: "ticket"; proof: string; store: string }
  | { op: "device"; proof: string; store: string; channel: string; version: string; revision: string; action: DeviceAction; code?: string }
  | { op: "frame" | "analysis"; channel: string; version: string; after: string }
  | { op: "overlay"; channel: string; version: string }
  | { op: "tracks"; channel: string; version: string; control: string; stream: string; proof: string }
  | { op: "heat"; channel: string; version: string; metric: HeatMetric; period: HeatPeriod };
const directory = z
  .object({ ok: z.literal(true), channels: z.array(monitorChannel.omit({ group: true })).max(64) })
  .strict();
const matrix = z.object({ ok: z.literal(true), heat: heatResponse }).strict();
const credential = z.object({ ok: z.literal(true), ticket: z.string().regex(/^[A-Za-z0-9_-]{43}$/) }).strict();
export { frameCursor } from "@/domain/monitor";
const failed = z.object({
  ok: z.literal(false),
  reason: z.enum(["unchanged", "unavailable", "denied", "changed", "invalid", "maintenance"]),
});
const unavailable = "暂时无法连接门店预览，请检查边缘服务。";

/** 一个请求只发一条命令，超时、客户端断开或超出上限即销毁套接字。 */
async function exchange(scope: MonitorSession, operation: Operation, signal: AbortSignal): Promise<Buffer> {
  const socket = createConnection({
    path: scope.socket,
    signal: AbortSignal.any([signal, AbortSignal.timeout(1800)]),
  });
  const chunks: Buffer[] = [];
  let bytes = 0;
  try {
    const op = (scope.install ? "install-" : "") + operation.op;
    socket.write(JSON.stringify({ shop: scope.edgeShop, gateway: scope.gateway, ...operation, op }) + "\n");
    for await (const data of socket) {
      if (!Buffer.isBuffer(data) || (bytes += data.length) > 600_000) throw new Error("响应超限");
      chunks.push(data);
    }
    return Buffer.concat(chunks);
  } finally {
    socket.destroy();
  }
}

/** 仅接收指定操作的白名单结果，协议故障不得误报为空场。 */
export async function readBridge(scope: MonitorSession, operation: Operation, signal: AbortSignal) {
  if (
    (operation.op === "overlay" && (scope.install || !scope.account)) ||
    ((operation.op === "analysis" || operation.op === "tracks") && (scope.install || !scope.account?.analyze)) ||
    (operation.op === "tracks" && operation.proof !== scope.account?.proof) ||
    (operation.op === "device" && (!scope.operate || scope.install || operation.store !== scope.shop ||
      (scope.account ? !scope.account.actions.includes(operation.action) : !scope.manage))) ||
    (operation.op === "ticket" && (scope.install || operation.store !== scope.shop)) ||
    ("channel" in operation &&
      (!scope.channels.includes(operation.channel) ||
        (operation.op === "heat" && (!scope.heat || scope.install))))
  ) {
    throw new RequestError(403, "当前授权不允许该操作。");
  }
  try {
    const wire = await exchange(scope, operation, signal);
    const end = wire.indexOf(10);
    if (end <= 0 || end > 128 * 1024) throw new Error("响应头无效");
    const raw: unknown = JSON.parse(wire.toString("utf8", 0, end));
    const error = failed.safeParse(raw);
    if (error.success) {
      if (error.data.reason === "unchanged" && ["frame", "analysis", "tracks"].includes(operation.op))
        return { kind: "unchanged" } as const;
      if (error.data.reason === "changed") throw new RequestError(409, "机位版本已更新。");
      if (error.data.reason === "maintenance") throw new RequestError(423, "机位维护中，普通预览暂停。");
      if (error.data.reason === "denied") throw new RequestError(403, "预览授权已变更。");
      throw new RequestError(503, unavailable);
    }
    if (operation.op === "frame" || operation.op === "analysis") {
      const info = operation.op === "frame" ? frame.parse(raw) : analysisJpegHeader.parse(raw);
      const image = wire.subarray(end + 1);
      if (
        info.length !== image.length ||
        image.readUInt16BE() !== 0xffd8 ||
        image.readUInt16BE(image.length - 2) !== 0xffd9
      ) {
        throw new Error("图像不完整");
      }
      return { kind: "frame", info, image } as const;
    }
    if (end + 1 !== wire.length) throw new Error("多余的响应");
    if (operation.op === "overlay") {
      const { overlay } = z.strictObject({ ok: z.literal(true), overlay: overlayResponse }).parse(raw);
      if (overlay.version !== operation.version) throw new RequestError(409, "机位版本已更新。");
      return { kind: "overlay", overlay } as const;
    }
    if (operation.op === "tracks") {
      const { ok: _ok, ...tracks } = trackingResponse.safeExtend({ ok: z.literal(true) }).parse(raw);
      void _ok;
      return { kind: "tracks", tracks } as const;
    }
    if (operation.op === "device") {
      z.object({ ok: z.literal(true) }).strict().parse(raw);
      return { kind: "device" } as const;
    }
    if (operation.op === "ticket") return { kind: "ticket", ticket: credential.parse(raw).ticket } as const;
    if (operation.op === "heat") return { kind: "heat", heat: matrix.parse(raw).heat } as const;
    const { channels } = directory.parse(raw);
    return {
      kind: "list",
      channels: channels.filter(
        /** 只有当前授权的通道可进入当前浏览器。 */
        (channel) => scope.channels.includes(channel.id),
      ),
    } as const;
  } catch (error) {
    if (error instanceof RequestError) throw error;
    throw new RequestError(503, unavailable);
  }
}
