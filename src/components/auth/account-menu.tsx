"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { ChevronDown, CircleUserRound, LogOut, Settings } from "lucide-react";
import { accountChannel, authRequest, clearWorkspaceData, notifyAccountChange, redirectToLogin, type AccountUser } from "./session";
import styles from "./account-menu.module.css";

/** 服务端完成鉴权。其他标签页切换账号或设备被撤销时，在当前页清理旧数据并重新载入。 */
function useSessionCheck(userId: string | undefined, loggingOut: boolean) {
  useEffect(() => {
    // 主动退出时停掉监听，避免本页收到跨标签页通知后与返回广场的跳转竞争。
    if (loggingOut) return;
    // 旧顾客入口可与经营端在同一浏览器使用，另一标签页登录不应中断顾客创作。
    if (!userId && window.location.pathname !== "/") return;
    const controller = new AbortController();
    let checking = false;
    async function check() {
      if (checking || controller.signal.aborted) return;
      checking = true;
      try {
        const { user } = await authRequest<{ user: AccountUser | null }>("session", undefined, controller.signal);
        if (controller.signal.aborted || user?.id === userId) return;
        if (!user && window.location.pathname !== "/") return redirectToLogin();
        if (userId) clearWorkspaceData();
        if (window.location.pathname === "/") window.location.reload();
        else window.location.replace("/merchant");
      } catch { /* 网络中断不能视为账号失效，下次恢复前台时重试。 */ }
      finally { checking = false; }
    }
    function visible() {
      if (!document.hidden) void check();
    }
    function restored(event: PageTransitionEvent) {
      if (event.persisted) void check();
    }
    const channel = typeof BroadcastChannel === "undefined" ? null : new BroadcastChannel(accountChannel);
    channel?.addEventListener("message", check);
    document.addEventListener("visibilitychange", visible);
    window.addEventListener("pageshow", restored);
    const timer = userId ? window.setInterval(visible, 30000) : undefined;
    return () => {
      controller.abort();
      channel?.close();
      document.removeEventListener("visibilitychange", visible);
      window.removeEventListener("pageshow", restored);
      window.clearInterval(timer);
    };
  }, [userId, loggingOut]);
}

export function AccountMenu({ user }: { user?: AccountUser | null }) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const menu = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  useSessionCheck(user?.id, busy);

  useEffect(() => {
    if (!open) return;
    function outside(event: Event) {
      if (event.target instanceof Node && !menu.current?.contains(event.target)) setOpen(false);
    }
    function escape(event: KeyboardEvent) {
      if (event.key === "Escape") {
        setOpen(false);
        trigger.current?.focus();
      }
    }
    document.addEventListener("pointerdown", outside);
    document.addEventListener("focusin", outside);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("focusin", outside);
      document.removeEventListener("keydown", escape);
    };
  }, [open]);

  async function logout() {
    setBusy(true);
    setError("");
    try {
      await authRequest("logout", {});
      clearWorkspaceData();
      notifyAccountChange();
      window.location.replace("/");
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  }

  if (!user) return <Link href="/login" className={styles.login}>登录</Link>;

  return <div className={styles.menu} ref={menu}>
    <button ref={trigger} className={styles.trigger} type="button" aria-label={"账号菜单，" + user.displayName}
      aria-expanded={open} onClick={() => setOpen(!open)}>
      <CircleUserRound size={22} aria-hidden />
      <span>{user.displayName}</span>
      <ChevronDown size={15} aria-hidden />
    </button>
    {open && <div className={styles.popover}>
      <div><strong>{user.displayName}</strong><p>@{user.username}</p></div>
      <Link href="/account" onNavigate={() => setOpen(false)}><Settings size={17} aria-hidden />账号与安全</Link>
      <button type="button" disabled={busy} onClick={logout}>
        <LogOut size={17} aria-hidden />{busy ? "正在退出…" : "退出登录"}
      </button>
      {error && <p role="alert">{error}</p>}
    </div>}
  </div>;
}
