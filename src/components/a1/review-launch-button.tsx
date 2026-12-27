/** 门店试打开与顾客评价共用的主动跳转按钮。保留当前反馈及显式网页入口。 */
"use client";

import { createContext, useContext, useId, useState, type ReactNode } from "react";
import { ArrowUpRight } from "lucide-react";
import type { ReviewTarget } from "@/domain/a1/schema";
import { reviewLaunch, type ReviewLaunch } from "@/lib/review-target";
import { qrGeometry } from "@/lib/qr-geometry";
import styles from "./review-launch-button.module.css";

interface LaunchProps {
  target: ReviewTarget;
  label: string;
  className?: string;
  /** 只由顾客页传入，试打开不会进入门店统计。 */
  onLaunch?: () => void;
}

const ActiveLaunch = createContext<{ id: string; select: (id: string) => void } | null>(null);

/** 多平台之间切换时只保留最近一次操作的备用入口。 */
export function ReviewLaunchGroup({ children }: { children: ReactNode }) {
  const [id, select] = useState("");
  return <ActiveLaunch.Provider value={{ id, select }}>{children}</ActiveLaunch.Provider>;
}

/** 桌面端可用支持 App 协议的手机扫码，也可以在当前设备查看网页。 */
function AppCode({ href, name }: { href: string; name: string }) {
  const { size, path } = qrGeometry(href);
  return <svg viewBox={`0 0 ${size} ${size}`} shapeRendering="crispEdges" role="img" aria-label={name + " App 直链二维码"}>
    <rect width="100%" height="100%" fill="white" /><path d={path} />
  </svg>;
}

/** 点击时同步唤起，避免延时弹窗或从 App 返回后意外跳转。 */
export function ReviewLaunchButton({ target, label, className, onLaunch }: LaunchProps) {
  const group = useContext(ActiveLaunch);
  const id = useId();
  const [attempt, setAttempt] = useState<{ url: string; result: ReviewLaunch }>();
  const result = (!group || group.id === id) && attempt?.url === target.webUrl ? attempt.result : undefined;

  /** 桌面端再次点击收起二维码。App 唤起与网页打开只在本次手势内执行。 */
  function launch(storeOnly: boolean): void {
    if (result?.kind === "desktop" && !storeOnly) {
      setAttempt(undefined);
      return;
    }
    const next = reviewLaunch(target, navigator.userAgent, window.location.href, storeOnly);
    group?.select(id);
    setAttempt({ url: target.webUrl, result: next });
    if (next.kind === "invalid") return;
    onLaunch?.();
    if (next.kind === "app") window.location.assign(next.href);
    if (next.kind === "web") window.open(next.href, "_blank", "noopener,noreferrer");
  }

  return <>
    <button type="button" className={className} onClick={() => launch(false)}
      aria-expanded={!!result}>{label}<ArrowUpRight size={16} aria-hidden="true" /></button>
    {result && <div role="status" className={styles.help}>
      {result.kind === "invalid" ? "链接无效，请联系门店更新。" : <>
        {result.kind === "desktop" && <>
          <AppCode href={result.href} name={target.displayName} />
          <p>用手机扫码打开{target.displayName} App</p>
        </>}
        {result.kind === "browser" && <p>请从右上角菜单选择在浏览器中打开，再试一次。</p>}
        {result.kind === "app" && <p>未打开？请确认已安装{target.displayName}。</p>}
        {result.kind === "web" && <p>浏览器拦截了新窗口？请使用下方链接。</p>}
        <div className={styles.links}>
          {target.reviewAppUrl && target.appUrl && result.kind === "app" &&
            <button type="button" onClick={() => launch(true)}>打开门店主页</button>}
          <a href={target.webUrl} target="_blank" rel="noopener noreferrer">打开网页版</a>
        </div>
      </>}
    </div>}
  </>;
}
