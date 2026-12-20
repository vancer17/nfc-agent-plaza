/** 管理员工作台共用本机服务状态。只有节点回执能改变菜单、设置及门店快捷操作。 */
"use client";

import { createContext, useCallback, useContext, useEffect, useRef, useState, type JSX, type ReactNode } from "react";
import { serviceStatus, type ServiceStatus } from "@/domain/federation";
import { message, send } from "./client";

/** 未能核实时一律隐藏业务入口，已加载的设置页仍能手动重试。 */
interface ServiceState {
  status: ServiceStatus | null;
  error: string;
  refresh: () => Promise<void>;
  commit: (data: ServiceStatus) => void;
}

const LocalService = createContext<ServiceState | null>(null);

/** 演示及非管理员没有互联上下文，不发起任何状态请求。 */
export function useLocalService(): ServiceState | null {
  return useContext(LocalService);
}

/** 轮询不刷新工作台路由，不延长账户期限。同源通知只触发本端复核。 */
export function ServiceProvider({ children }: { children: ReactNode }): JSX.Element {
  const [status, setStatus] = useState<ServiceStatus | null>(null);
  const [error, setError] = useState("");
  const pending = useRef<AbortController | null>(null);
  const channel = useRef<BroadcastChannel | null>(null);

  const refresh = useCallback(/** 本机响应可能乱序，始终以最后一次请求为准。 */ async (): Promise<void> => {
    pending.current?.abort();
    const request = new AbortController();
    pending.current = request;
    try {
      const { data } = await send({ op: "status" }, serviceStatus, request.signal);
      if (request.signal.aborted) return;
      setStatus(data);
      setError("");
    } catch (err) {
      if (request.signal.aborted) return;
      setStatus(null);
      setError(message(err));
    }
  }, []);

  /** 确认启停后取消旧轮询，避免迟到的结果覆盖操作回执。 */
  function commit(data: ServiceStatus): void {
    pending.current?.abort();
    setStatus(data);
    setError("");
    channel.current?.postMessage("changed");
  }

  useEffect(/** 同一工作台只保留一个本地轮询任务，不访问外部服务。 */ () => {
    const events = typeof BroadcastChannel === "function" ? new BroadcastChannel("plaza-federation") : null;
    const accounts = typeof BroadcastChannel === "function" ? new BroadcastChannel("plaza-account") : null;
    channel.current = events;
    /** 撤权通知立即收起入口，通知本身无权启用服务。 */
    function changed(): void {
      setStatus(null);
      void refresh();
    }
    /** 其他管理员可能在不同终端操作，恢复前台时也核实。 */
    function visible(): void {
      if (!document.hidden) void refresh();
    }
    events?.addEventListener("message", changed);
    accounts?.addEventListener("message", changed);
    window.addEventListener("pageshow", visible);
    document.addEventListener("visibilitychange", visible);
    const timer = window.setInterval(visible, 30000);
    visible();
    /** 释放旧身份下的在途状态、订阅和定时器。 */
    return (): void => {
      pending.current?.abort();
      window.clearInterval(timer);
      channel.current = null;
      events?.close();
      accounts?.close();
      window.removeEventListener("pageshow", visible);
      document.removeEventListener("visibilitychange", visible);
    };
  }, [refresh]);

  return <LocalService.Provider value={{ status, error, refresh, commit }}>{children}</LocalService.Provider>;
}
