/**
 * 工作台顶栏用户菜单。显示安全身份摘要，跨标签切换登录态时整页清理旧会话。
 */
"use client";

import Link from "next/link";
import { useEffect, useLayoutEffect, useId, useRef, useState, type JSX } from "react";
import { ChevronDown, CircleUserRound, KeyRound, LogOut, MonitorSmartphone } from "lucide-react";
import { accountHome, systemHref, type AccountSummary } from "@/components/merchant-shell/navigation-items";
import { federationReturn } from "@/domain/workspace-access";
import { accountRequest, notice, signedOut } from "./client";
import { activateWorkspace, clearWorkspaceStorage } from "./workspace-storage";
import styles from "./menu.module.css";

/** 前台定时复核不续登。隐藏页暂停，恢复时重新确认，撤权或换号后清除原页面。 */
function useSessionCheck(sessionId: string): void {
  useLayoutEffect(
    /** 离开工作台期间切换登录时，刷新并销毁本标签页上次登录留下的内存状态。 */
    (): void => {
      if (activateWorkspace(sessionId)) window.location.reload();
    }, [sessionId],
  );
  useEffect(
    /** 只比较当前登录终端编号，不依赖其他标签上报的权限。 */
    () => {
      const events = typeof BroadcastChannel === "function" ? new BroadcastChannel("plaza-account") : null;
      let pending: AbortController | undefined;
      /** 更晚发起的检查优先，不复用返回缓存。 */
      async function verify(): Promise<void> {
        pending?.abort();
        const request = new AbortController();
        pending = request;
        try {
          const { account } = await accountRequest("status", undefined, request.signal);
          if (request.signal.aborted || account?.sessionId === sessionId) return;
          clearWorkspaceStorage();
          const path = location.pathname + location.search;
          const next = encodeURIComponent(federationReturn(path) ?? path);
          window.location.replace(account ? accountHome(account) : "/login?next=" + next);
        } catch { /* 网络异常时保留当前草稿，各业务 API 独立核验权限。 */ }
      }
      /** 网页可见时检查浏览器当前身份。 */
      function foreground(): void {
        if (!document.hidden) void verify();
      }
      /** 登出、换号消息在后台也要及时处理。 */
      function changed(): void { void verify(); }
      events?.addEventListener("message", changed);
      document.addEventListener("visibilitychange", foreground);
      window.addEventListener("pageshow", foreground);
      foreground();
      const interval = window.setInterval(foreground, 60000);
      /** 关闭本页面的定时器、请求和跨标签事件。 */
      return (): void => {
        window.clearInterval(interval);
        pending?.abort();
        document.removeEventListener("visibilitychange", foreground);
        window.removeEventListener("pageshow", foreground);
        events?.close();
      };
    },
    [sessionId],
  );
}

/** 各入口都从当前账户进入个人中心。管理员可在侧栏单独管理其他用户。 */
export function AccountMenu({ account }: { account: AccountSummary }): JSX.Element {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const container = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const id = useId();
  useSessionCheck(account.sessionId);

  useEffect(
    /** 点击外部、焦点移出或 Escape 关闭，不与视频墙的快捷键冲突。 */
    () => {
      if (!open) return;
      /** 鼠标及键盘分别从容器外移出时关闭。 */
      function outside(event: Event): void {
        if (event.target instanceof Node && !container.current?.contains(event.target)) setOpen(false);
      }
      /** Escape 后焦点回到菜单按钮。 */
      function escape(event: KeyboardEvent): void {
        if (event.key !== "Escape") return;
        event.stopPropagation();
        setOpen(false);
        trigger.current?.focus();
      }
      document.addEventListener("pointerdown", outside);
      document.addEventListener("focusin", outside);
      document.addEventListener("keydown", escape, true);
      /** 收起时立即回收全局监听。 */
      return (): void => {
        document.removeEventListener("pointerdown", outside);
        document.removeEventListener("focusin", outside);
        document.removeEventListener("keydown", escape, true);
      };
    }, [open],
  );

  /** 服务端成功注销后才通知其他标签，失败时允许重试。 */
  async function logout(): Promise<void> {
    setBusy(true);
    setError("");
    try {
      await accountRequest("logout", {});
      signedOut();
    } catch (err) {
      setError(notice(err));
      setBusy(false);
      setOpen(true);
    }
  }

  /** 链接导航后收起浮层。 */
  function close(): void { setOpen(false); }
  const profile = systemHref("profile");
  const role = account.role === "admin" ? "管理员" : "店员";
  return <div className={styles.wrap} ref={container}>
    <button ref={trigger} type="button" className={styles.trigger} aria-expanded={open} aria-controls={id}
      aria-label={"账户菜单 " + account.username} onClick={/** 打开个人操作菜单。 */ (): void => setOpen(!open)}>
      <span className={styles.avatar}>{Array.from(account.username)[0]}</span>
      <strong>{account.username}</strong>
      <span className={styles.role}>{role}</span>
      <ChevronDown size={15} />
    </button>
    {open && <div id={id} className={styles.popover} role="group" aria-label="账户操作">
      <p><b>{account.username}</b><span>{role}</span></p>
      <Link href={profile} onClick={close}><CircleUserRound size={16} />个人中心</Link>
      <Link href={profile + "#password"} onClick={close}><KeyRound size={16} />修改密码</Link>
      <Link href={profile + "#devices"} onClick={close}><MonitorSmartphone size={16} />登录设备</Link>
      <button type="button" disabled={busy} onClick={/** 用户明确退出当前浏览器。 */ (): void => { void logout(); }}>
        <LogOut size={16} />{busy ? "正在退出…" : "退出登录"}
      </button>
      {error && <div role="alert">{error}</div>}
    </div>}
  </div>;
}
