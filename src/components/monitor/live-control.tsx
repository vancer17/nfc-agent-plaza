/**
 * 商家页面的同源实时控制通道。短时票据仅在握手首包使用，同一页面的可见窗口共用
 * 一个连接，视频分片不经过控制通道。撤权和维护会撤销所有子订阅及其解码缓冲。
 */
"use client";

import { createContext, useContext, useEffect, useState, type JSX, type ReactNode } from "react";
import { z } from "zod";
import { heatResponse, trackingResponse, type HeatMetric, type HeatPeriod } from "@/domain/monitor";
import { PreviewContext } from "./preview-activity";

const subscriptionId = z.string().regex(/^[a-zA-Z0-9_-]{1,48}$/);
const ticketResponse = z.object({ ticket: z.string().min(1).max(2048) });
const eventSchema = z.discriminatedUnion("op", [
  z.object({ op: z.literal("ready"), id: subscriptionId.min(24).max(40) }),
  z.object({ op: z.literal("refresh") }),
  z.object({ op: z.literal("answer"), id: subscriptionId, sdp: z.string().min(1).max(65536) }),
  z.object({ op: z.literal("heat"), id: subscriptionId, heat: heatResponse }),
  z.object({ op: z.literal("tracks"), id: subscriptionId, tracks: trackingResponse.nullable() }),
  z.object({
    op: z.literal("error"),
    id: subscriptionId,
    reason: z.enum(["denied", "changed", "unavailable", "overload"]),
  }),
]);

/** 摄像头及机位版本由服务端核准，每次媒体、行人框和热度订阅分别生成生命周期内唯一标识。 */
export type LiveTarget = { id: string; channel: string; version: string };
/** 同一控制连接中的行人框、热度、信令及浏览器窗口焦点。 */
type LiveRequest =
  | (LiveTarget & { op: "offer"; sdp: string; active: boolean })
  | (LiveTarget & { op: "tracks"; stream: string })
  | (LiveTarget & { op: "heat"; metric: HeatMetric; period: HeatPeriod });
/** 回调只收到仍在订阅的当前编号的结果，过期和维护由父级统一处理。 */
type Update = Exclude<z.infer<typeof eventSchema>, { op: "ready" | "refresh" }>;

/** 仅在本次已认证连接内使用，重连时旧对象的 signal 即时失效。 */
export interface LiveControl {
  id: string;
  signal: AbortSignal;
  subscribe: (request: LiveRequest, next: (data: Update) => void) => () => void;
  media: (target: LiveTarget, active: boolean, jpegAnalysis?: boolean) => WebSocket;
  focus: (id: string, active: boolean) => void;
  reject: (code: number) => void;
}

/** 网关明确拒绝新增会话时提供页面级重试，禁止绕过并发限制请求兼容帧。 */
type ControlState = LiveControl | "connecting" | "blocked" | "fallback" | { retry: () => void };
export const LiveContext = createContext<ControlState | null>(null);

/** 网关或订阅额度耗尽的专用关闭码，区别于传输层暂不可用。 */
export const OVERLOAD_CODE = 4429;

/** 只在本机调试时允许明文控制连接。 */
function trusted(): boolean {
  const { protocol, hostname } = window.location;
  return (
    protocol === "https:" || (protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(hostname))
  );
}

/** 控制及媒体都只连接当前页面所属的受信站点。 */
function connect(path: "live" | "media"): WebSocket {
  const url = new URL("/api/monitor/" + path, window.location.origin);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  return new WebSocket(url);
}

/** 区分会话过期与需要重新确认的目录权限，其他传输异常允许在授权接口重新核验后降级。 */
export function isAccessError(code: number): boolean {
  return code === 4401 || code === 4403 || code === 4409 || code === 4423 || code === 1008;
}

/** 仅在商家视频墙有可见窗口时挂载。 */
interface ControlProps {
  shopId: string;
  onExpired: () => void;
  onRefresh: () => void;
  children: ReactNode;
}

/** 从单次票据建连。短时隐藏复用已认证的连接，超时或离页时同步释放。 */
export function LiveControlProvider({ shopId, onExpired, onRefresh, children }: ControlProps): JSX.Element {
  const [state, publish] = useState<ControlState>("connecting");
  const activity = useContext(PreviewContext);
  useEffect(
    /** 一个门店只持有当前连接和一个重试定时器。 */
    (): (() => void) => {
      let current: AbortController | undefined;
      let retry: number | undefined;
      let backoff = 1000;
      let denied = false;
      let expired = false;
      let overloaded = false;
      let visible = false;
      let connected = false;
      let nextTicket = 0;
      let lastRecheck = -Infinity;
      /** 撤销当前代次，之后到达的旧连接回调均无效。 */
      function cancel(): void {
        window.clearTimeout(retry);
        connected = false;
        current?.abort();
        current = undefined;
      }
      /** 按连接独立分配订阅表和授权代次，不在重试间复用票据。 */
      async function begin(): Promise<void> {
        if (expired || overloaded || !visible || document.hidden || current) return;
        if (!trusted()) {
          publish("blocked");
          return;
        }
        const task = new AbortController();
        const { signal } = task;
        current = task;
        let socket: WebSocket | undefined;
        let session = "";
        const listeners = new Map<string, (data: Update) => void>();
        /** 结束会话或退避重试。权限异常不得短暂切到其他取流方式。 */
        function reject(code: number): void {
          if (signal.aborted) return;
          cancel();
          if (isAccessError(code) && activity) {
            // 网关的播放租约与配对有效期不同。只有复核本店成功才允许申请下一张票据。
            denied = true;
            publish("blocked");
            const now = performance.now();
            nextTicket = now + (now - lastRecheck < 5000 ? 5000 : code === 4401 ? 0 : 1000);
            lastRecheck = now;
            activity.recheck();
            return;
          }
          if (code === OVERLOAD_CODE) {
            overloaded = true;
            publish({
              /** 任一可见窗口点击重试时仅重建一条共享控制连接。 */
              retry(): void {
                if (!overloaded || !visible || document.hidden) return;
                overloaded = false;
                publish("connecting");
                void begin();
              },
            });
            return;
          }
          if (!visible) {
            publish("connecting");
            return;
          }
          publish(denied ? "blocked" : "fallback");
          retry = window.setTimeout(begin, backoff);
          backoff = Math.min(15000, backoff * 2);
        }
        const deadline = window.setTimeout(
          /** 票据兑换加握手都必须在有限时间内完成。 */
          (): void => reject(1006),
          6500,
        );
        signal.addEventListener(
          "abort",
          /** 主动终止所有在途工作，先标记中止，再关闭套接字。 */
          (): void => {
            window.clearTimeout(deadline);
            listeners.clear();
            socket?.close();
          },
          { once: true },
        );
        /** 控制消息不含媒体片段，发送拥塞或套接字失效时整条连接重建。 */
        function send(message: object): void {
          if (signal.aborted || !socket || socket.readyState !== WebSocket.OPEN) return;
          if (socket.bufferedAmount > 256 * 1024) {
            reject(1006);
            return;
          }
          try {
            socket.send(JSON.stringify(message));
          } catch {
            reject(1006);
          }
        }
        /** 提交行人框、热度或信令，React 清理时释放对应的服务端订阅。 */
        function subscribe(request: LiveRequest, next: (data: Update) => void): () => void {
          listeners.set(request.id, next);
          send(request);
          /** 编号不会复用，迟到的结果在派发前已被过滤。 */
          return (): void => {
            listeners.delete(request.id);
            send({ op: "close", id: request.id });
          };
        }
        /** 兼容播放使用专用二进制连接，首条消息绑定已认证的控制会话。 */
        function media(target: LiveTarget, active: boolean, jpegAnalysis?: boolean): WebSocket {
          const channel = connect("media");
          channel.binaryType = "arraybuffer";
          channel.onopen =
            /** 连接建立之前若已撤权，则不发送任何订阅。 */
            (): void => {
              if (signal.aborted || !visible || document.hidden) channel.close();
              else channel.send(JSON.stringify({
                op: jpegAnalysis === undefined ? "media" : "jpeg",
                control: session, ...target, active, analysis: jpegAnalysis,
              }));
            };
          return channel;
        }
        /** 焦点更新不重新建立已有媒体订阅。 */
        function focus(id: string, active: boolean): void {
          send({ op: "focus", id, active });
        }
        try {
          const response = await fetch("/api/monitor/ticket", {
            method: "POST",
            cache: "no-store",
            signal,
            redirect: "error",
            headers: { ...activity?.headers, "Content-Type": "application/json" },
            body: JSON.stringify({ shop: shopId }),
          });
          if (signal.aborted) return;
          if (response.status === 401) {
            cancel();
            expired = true;
            publish("blocked");
            onExpired();
            return;
          }
          if (!response.ok) {
            reject(4000 + response.status);
            return;
          }
          const { ticket } = ticketResponse.parse(await response.json());
          if (signal.aborted || !visible) return;
          socket = connect("live");
          socket.onopen =
            /** 票据只在首条控制消息使用，握手 URL 没有凭据。 */
            (): void => {
              if (socket) socket.onopen = null;
              send({ op: "auth", ticket });
            };
          socket.onclose =
            /** 保留明确的关闭原因，不在 onerror 抢先绕过权限失败。 */
            (event): void => reject(event.code);
          socket.onmessage =
            /** 严格校验消息大小和类型，授权后按订阅编号派发。 */
            (event: MessageEvent<unknown>): void => {
              if (signal.aborted) return;
              try {
                if (typeof event.data !== "string" || event.data.length > 131072) throw new Error();
                const data = eventSchema.parse(JSON.parse(event.data));
                if (data.op === "ready" && !session) {
                  window.clearTimeout(deadline);
                  session = data.id;
                  connected = true;
                  backoff = 1000;
                  denied = false;
                  publish({ id: session, signal, subscribe, media, focus, reject });
                } else if (!session || data.op === "ready") reject(1008);
                else if (data.op === "refresh") onRefresh();
                else if (data.op === "error" && (data.reason === "denied" || data.reason === "changed"))
                  reject(data.reason === "denied" ? 4403 : 4409);
                else listeners.get(data.id)?.(data);
              } catch {
                reject(1008);
              }
            };
        } catch {
          reject(1006);
        }
      }
      const unsubscribe = activity?.subscribe(
        /** 后台只保留已建好的连接。在途取票、重试与半开握手立即取消。 */
        (phase): void => {
          visible = phase === "visible";
          if (visible) {
            if (!current && !expired && !overloaded) {
              publish("connecting");
              // 桥连续拒绝时限制重新取票的频率，不能延迟目录复核。
              const wait = nextTicket - performance.now();
              if (wait > 0) retry = window.setTimeout(begin, wait);
              else void begin();
            }
          } else if (phase !== "grace" || !connected) {
            cancel();
            if (!overloaded) publish(phase === "checking" ? "blocked" : "connecting");
          }
        },
      );
      /** 离开视频墙释放当前代次与全部事件监听。 */
      return (): void => {
        unsubscribe?.();
        cancel();
      };
    },
    [shopId, onExpired, onRefresh, activity],
  );
  return <LiveContext value={state}>{children}</LiveContext>;
}
