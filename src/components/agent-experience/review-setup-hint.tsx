/** 仅供已授权的门店经营者从工作台体验页进入平台配置。 */
"use client";

import { ArrowUpRight, Link2, Unlink } from "lucide-react";
import { useRouter } from "next/navigation";
import { useEffect, useRef, type ReactElement } from "react";
import { MERCHANT_ROUTES } from "@/components/merchant-shell/navigation-items";

/** 同一门店保存的入口数量和通过公开校验的数量。 */
interface ReviewSetupHintProps {
  shopId: string;
  savedCount?: number;
  visibleCount: number;
}

/** 有效链接正常展示，未绑定和失效时提供对应操作，保留当前店内反馈。 */
export function ReviewSetupHint({ shopId, savedCount, visibleCount }: ReviewSetupHintProps): ReactElement | null {
  const router = useRouter();
  const opened = useRef(false);
  const missing = savedCount === 0;
  const needsSetup = savedCount !== undefined && (missing || savedCount > visibleCount);

  useEffect(/** 只在经营者从配置窗口返回时刷新已发布内容，保留此页正在编辑的反馈。 */ () => {
    if (!needsSetup) return;
    /** 切回标签页和独立窗口可能同时触发，只读取一次。 */
    function refresh(): void {
      if (document.hidden || !opened.current) return;
      opened.current = false;
      router.refresh();
    }
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refresh);
    return /** 切换点位时不沿用其他门店的刷新请求。 */ () => {
      opened.current = false;
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [needsSetup, router, shopId]);

  if (!needsSetup) return null;
  const Icon = missing ? Link2 : Unlink;
  const message = missing ? "尚未绑定评价平台" : visibleCount ? "部分平台链接无效" : "评价平台链接无效";
  return (
    <aside aria-label="评价平台设置" className="mx-auto flex w-full max-w-lg items-center justify-between gap-2 rounded-xl border border-slate-200 bg-white px-3 py-1 text-sm sm:px-4">
      <span className="flex items-center gap-2 text-slate-700">
        <Icon size={17} aria-hidden="true" className={missing ? "text-slate-500" : "text-amber-700"} />
        {message}
      </span>
      <a href={MERCHANT_ROUTES.STORES + "/" + encodeURIComponent(shopId) + "#store-entries"}
        target="_blank" rel="noopener noreferrer" title="在新窗口打开门店应用设置"
        className="inline-flex min-h-11 shrink-0 items-center gap-1 font-semibold text-[var(--accent-deep)] hover:underline"
        onClick={/** 在新窗口配置，避免离开尚未提交的反馈。 */ (): void => { opened.current = true; }}>
        {missing ? "去绑定" : "去修复"} <ArrowUpRight size={16} aria-hidden="true" />
      </a>
    </aside>
  );
}
