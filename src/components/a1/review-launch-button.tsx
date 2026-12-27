/** 门店试打开与顾客评价共用的主动跳转按钮。文字只写入本机剪贴板，不进入地址或上报。 */
"use client";

import { createContext, useContext, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { ArrowUpRight } from "lucide-react";
import type { ReviewTarget } from "@/domain/a1/schema";
import { copyText } from "@/lib/clipboard";
import { reviewLaunch, type ReviewLaunch } from "@/lib/review-target";
import { qrGeometry } from "@/lib/qr-geometry";
import styles from "./review-launch-button.module.css";

interface LaunchProps {
  target: ReviewTarget;
  label: string;
  className?: string;
  /** 仅在顾客明确选择复制并跳转时提供编辑器当前值。 */
  draft?: string;
  disabled?: boolean;
  /** 只由顾客页传入，试打开不会进入门店统计。 */
  onLaunch?: () => void;
}

const ActiveLaunch = createContext<{ id: string; select: (id: string) => void; current: () => string } | null>(null);

/** 多平台之间切换时只保留最近一次操作的备用入口。 */
export function ReviewLaunchGroup({ children }: { children: ReactNode }) {
  const [id, setId] = useState("");
  const last = useRef("");
  function select(value: string) {
    last.current = value;
    setId(value);
  }
  return <ActiveLaunch.Provider value={{ id, select, current: () => last.current }}>{children}</ActiveLaunch.Provider>;
}

/** 桌面端二维码只包含门店 App 地址。 */
function AppCode({ href, name }: { href: string; name: string }) {
  const { size, path } = qrGeometry(href);
  return <svg viewBox={`0 0 ${size} ${size}`} shapeRendering="crispEdges" role="img" aria-label={name + " App 直链二维码"}>
    <rect width="100%" height="100%" fill="white" /><path d={path} />
  </svg>;
}

interface Attempt {
  url: string;
  draft?: string;
  copied?: boolean;
  result: ReviewLaunch | { kind: "manual" | "continue" };
}

/** 剪贴板被拒绝时保留文字和单独打开入口，不将失败提示成复制成功。 */
export function ReviewLaunchButton({ target, label, className, draft, disabled, onLaunch }: LaunchProps) {
  const group = useContext(ActiveLaunch);
  const id = useId();
  const revision = useRef(0);
  useLayoutEffect(() => () => { revision.current++; }, [draft, target.webUrl, disabled]);
  const [copying, setCopying] = useState(false);
  const [attempt, setAttempt] = useState<Attempt>();
  const active = (!group || group.id === id) && attempt?.url === target.webUrl && attempt.draft === draft ? attempt : undefined;
  const result = disabled ? undefined : active?.result;

  /** 等待剪贴板完成后再次检查当前按钮，关闭弹窗或切换目标后不得迟到唤起。 */
  async function launch(mode: "primary" | "direct" | "store"): Promise<void> {
    if (result?.kind === "desktop" && mode === "primary") {
      setAttempt(undefined);
      return;
    }
    const next = reviewLaunch(target, navigator.userAgent, window.location.href, mode === "store");
    group?.select(id);
    const context = { url: target.webUrl, draft };
    if (next.kind === "invalid") {
      setAttempt({ ...context, result: next });
      return;
    }
    let copied = active?.copied;
    if (mode === "primary" && draft !== undefined) {
      const started = revision.current;
      setCopying(true);
      copied = await copyText(draft, true);
      setCopying(false);
      if (started !== revision.current || (group && group.current() !== id)) return;
      if (!copied || (next.kind !== "desktop" && next.kind !== "browser" && navigator.userActivation?.isActive === false)) {
        setAttempt({ ...context, copied, result: { kind: copied ? "continue" : "manual" } });
        return;
      }
    }
    setAttempt({ ...context, copied, result: next });
    onLaunch?.();
    if (next.kind === "app") window.location.assign(next.href);
    if (next.kind === "web") window.open(next.href, "_blank", "noopener,noreferrer");
  }

  return <>
    <button type="button" className={className} onClick={() => void launch("primary")}
      disabled={disabled || copying || (draft !== undefined && !draft.trim())} aria-expanded={!!result}>
      {copying ? "正在复制…" : label}<ArrowUpRight size={16} aria-hidden="true" />
    </button>
    {result && <div role="status" className={styles.help}>
      {result.kind === "invalid" ? "链接无效，请联系门店更新。" : <>
        {active?.copied && <p>{result.kind === "desktop" ? "评价已复制到本机，扫码仅打开门店。" : "评价已复制，请在平台粘贴并确认。"}</p>}
        {result.kind === "manual" && <>
          <p>未能复制，请长按或选中文字手动复制。</p>
          <textarea aria-label="手动复制评价" readOnly value={draft} rows={3} className="field mt-2"
            onFocus={event => event.currentTarget.select()} />
        </>}
        {result.kind === "desktop" && <>
          <AppCode href={result.href} name={target.displayName} />
          <p>用手机扫码打开{target.displayName} App</p>
        </>}
        {result.kind === "browser" && <p>请从右上角菜单选择在浏览器中打开，再试一次。</p>}
        {result.kind === "app" && <p>未打开？请确认已安装{target.displayName}。</p>}
        {result.kind === "web" && <p>浏览器拦截了新窗口？请使用下方链接。</p>}
        <div className={styles.links}>
          {(result.kind === "manual" || result.kind === "continue") &&
            <button type="button" onClick={() => void launch("direct")}>直接打开{target.displayName}</button>}
          {target.reviewAppUrl && target.appUrl && result.kind === "app" &&
            <button type="button" onClick={() => void launch("store")}>打开门店主页</button>}
          <a href={target.webUrl} target="_blank" rel="noopener noreferrer">打开网页版</a>
        </div>
      </>}
    </div>}
  </>;
}
