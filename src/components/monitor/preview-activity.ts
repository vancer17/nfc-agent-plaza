/**
 * 商家监控的页面生命周期。按门店统一调度可见性、短时后台和恢复前的目录校验。
 * 不保存媒体或授权凭据，切换门店时随本次会话一起释放。
 */
"use client";

import { createContext } from "react";

/** 可见、短时隐藏、已释放、等待服务端复核。 */
type Phase = "visible" | "grace" | "suspended" | "checking";
/** 订阅端同步遮盖画面，避免冻结时 React 尚未提交清屏。 */
type Observer = (phase: Phase) => void;

/** 与视频墙采用同一手机断点，兼顾小屏横置。 */
export const compactQuery = "(max-width: 760px), (max-height: 520px) and (pointer: coarse)";

/** 桌面容许短暂切换窗口，窄屏及横置手机缩短后台占用时间。 */
function gracePeriod(): number {
  return window.matchMedia?.(compactQuery).matches ? 5000 : 15000;
}

/** 只由当前门店下已授权的商家预览使用；现场取景沿用独立的立即释放策略。 */
export class PreviewActivity {
  readonly headers: Record<string, string>;

  /** 标记发起预览的登录终端，切换账户后旧标签的请求不能借用新 Cookie。 */
  constructor(sessionId?: string) {
    this.headers = sessionId ? { "X-Preview-Session": sessionId } : {};
  }

  private phase: Phase = "visible";
  private readonly listeners = new Set<Observer>();
  private deadline = 0;
  private checkedAt = 0;
  private timer?: number;
  private verify?: () => void;
  private stopCheck?: () => void;
  private away = false;
  private frozen = false;

  /** 新订阅立即遵守页面当前状态，返回独立解绑函数。 */
  subscribe(listener: Observer): () => void {
    this.listeners.add(listener);
    listener(this.phase);
    return /** 停止接收后续页面事件。 */ (): void => { this.listeners.delete(listener); };
  }

  /** 仅在状态改变时通知所有窗口。 */
  private set(value: Phase): void {
    if (this.phase === value) return;
    this.phase = value;
    for (const listener of this.listeners) listener(value);
  }

  /** 页面离开或宽限耗尽后停止本页全部连接及目录续约。 */
  private suspend(): void {
    window.clearTimeout(this.timer);
    this.deadline = 0;
    this.set("suspended");
    this.stopCheck?.();
  }

  /** 浏览器冻结会延迟计时器，定时检查与返回前均要复核实际截止时间。 */
  canRenew(): boolean {
    if (this.phase === "grace" && Date.now() >= this.deadline) this.suspend();
    return this.phase === "visible" || this.phase === "grace";
  }

  /** 新订阅需要通过复核且页面可见。 */
  canPlay(): boolean {
    return this.phase === "visible" && !document.hidden;
  }

  /** 连接的播放租约失效时先终止旧代次，仅前台允许复核当前门店。 */
  recheck(): void {
    if (this.phase === "checking") return;
    this.suspend();
    if (!this.away && !this.frozen && !document.hidden) {
      this.set("checking");
      this.verify?.();
    }
  }

  /** 新目录提交后方可按新权限、版本和当前手动排布重新播放。 */
  verified(startedAt = Date.now()): void {
    this.checkedAt = startedAt;
    if (this.phase === "checking" && !this.away && !this.frozen && !document.hidden) this.set("visible");
  }

  /** 合并重复事件。失焦不影响播放，已释放的页面必须重新通过目录检查。 */
  private visibility(): void {
    if (this.away || this.frozen) return;
    if (document.hidden) {
      if (this.phase === "checking") this.suspend();
      if (this.phase !== "visible") return;
      const delay = gracePeriod();
      this.deadline = Date.now() + delay;
      this.timer = window.setTimeout(
        /** 停止占用播放额度，保留 React 中的分屏与选择。 */
        (): void => this.suspend(), delay,
      );
      this.set("grace");
      return;
    }
    window.clearTimeout(this.timer);
    if (this.phase === "checking") return;
    // 网关播放租约为 25 秒。后台定时器可能被浏览器推迟，预留 5 秒重新校验。
    if (this.phase === "grace" && Date.now() - this.checkedAt >= 20000) this.recheck();
    else if (this.canRenew()) this.set("visible");
    else this.recheck();
  }

  /** 仅已配对的商家会话注册一组监听。离页和冻结无需等待宽限期。 */
  attach(verify: () => void, stopCheck: () => void): () => void {
    this.verify = verify;
    this.stopCheck = stopCheck;
    this.away = this.frozen = false;
    this.checkedAt = Date.now();
    this.phase = document.hidden ? "suspended" : "visible";
    /** 判断标签是否被隐藏。 */
    const visibility = (): void => this.visibility();
    /** 浏览器离开页面，包括放入前进后退缓存。 */
    const leave = (): void => { this.away = true; this.suspend(); };
    /** 回到页面时等待浏览器重新可见。 */
    const show = (): void => { this.away = false; this.visibility(); };
    /** 冻结前不能依赖计时器回收。 */
    const freeze = (): void => { this.frozen = true; this.suspend(); };
    /** 已解冻的页面也可能仍在后台。 */
    const resume = (): void => { this.frozen = false; this.visibility(); };
    document.addEventListener("visibilitychange", visibility);
    document.addEventListener("freeze", freeze);
    document.addEventListener("resume", resume);
    window.addEventListener("pagehide", leave);
    window.addEventListener("pageshow", show);
    return /** 卸载只撤销预览，不取消单独提交的注销。 */ (): void => {
      document.removeEventListener("visibilitychange", visibility);
      document.removeEventListener("freeze", freeze);
      document.removeEventListener("resume", resume);
      window.removeEventListener("pagehide", leave);
      window.removeEventListener("pageshow", show);
      window.clearTimeout(this.timer);
      this.verify = this.stopCheck = undefined;
      this.set("suspended");
    };
  }
}

/** 视频墙的所有通道共享同一门店的可见性和复核结果。 */
export const PreviewContext = createContext<PreviewActivity | null>(null);
