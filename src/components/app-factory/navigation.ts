/**
 * 工厂页面的稳定深链。保留既有 #app 路径，新项目独立使用 #project。
 * 通知只携带变化信号，侧栏自行向同源接口核对当前店可见的入口。
 */
import { useSyncExternalStore } from "react";
import type { SqlSummary } from "@/domain/app-factory/sql-model";
import { factoryPath } from "@/domain/agent-catalog";

/** 发布和停用后让桌面、抽屉及时更新。 */
export function refreshAppLinks(): void {
  window.dispatchEvent(new Event("factory:catalog"));
}

/** 明确带上所属门店。跨店时目标页面只使用服务端重新验证后的范围。 */
export function factoryHref(shop?: string, hash = ""): string {
  return factoryPath + "?" + new URLSearchParams(shop ? {shop} : {scope:"all"}) + hash;
}

/** 生成与部署版本无关的入口。 */
export function appHash(id: string, engine: SqlSummary["engine"], live: boolean): string {
  return (engine === "sqlpage" ? "#project/" : "#app/") + encodeURIComponent(id) + (live ? "/live" : "/draft");
}

/** 仅将当前页面的应用选择存入浏览器地址。 */
export function switchHash(hash: string): void {
  const url = new URL(window.location.href);
  url.hash = hash;
  window.history.replaceState(window.history.state, "", url);
  window.dispatchEvent(new Event("factory:route"));
}

/** 订阅地址栏前进、后退、原生链接以及工作台内部跳转。 */
function listen(change: () => void): () => void {
  window.addEventListener("hashchange", change);
  window.addEventListener("popstate", change);
  window.addEventListener("factory:route", change);
  return /** 释放当前导航实例。 */ (): void => {
    window.removeEventListener("hashchange", change);
    window.removeEventListener("popstate", change);
    window.removeEventListener("factory:route", change);
  };
}

/** 只读取页面选择，调用方负责限定工厂路由。 */
function read(): string { return window.location.hash; }
/** 请求传输不包含锚点，等待浏览器完成首次定位。 */
function unavailable(): null { return null; }
/** 让同一门店的菜单点击与页面内导航共用同一状态。 */
export function useFactoryHash(): string | null { return useSyncExternalStore(listen, read, unavailable); }
