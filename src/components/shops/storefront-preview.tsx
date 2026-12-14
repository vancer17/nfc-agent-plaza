/** 经营者用当前表单和真实点位查看顾客视图；预览中不装载到访记录组件。 */
"use client";

import { useState } from "react";
import { Monitor, Smartphone, X } from "lucide-react";
import type { ShopConfig } from "@/domain/shops";
import { Storefront } from "./storefront";
import { useStorefrontDialog } from "./storefront-dialog";
import layout from "./directory-editor.module.css";

interface PreviewProps {
  shop: ShopConfig;
  statusNote: string;
  onClose: () => void;
}

/** 已保存状态决定顾客入口；未保存的选择只体现在当前预览中。 */
export function storefrontStatusNote(saved: ShopConfig, dirty: boolean): string {
  const current = dirty ? "预览含未保存的修改。" : "";
  if (saved.status === "draft") return current + "门店为草稿，发布后顾客可访问已开通的服务。";
  if (saved.status === "paused") return current + "门店已暂停，顾客入口已关闭。";
  if (!saved.enabledApps.length) return current + "顾客可浏览门店公开资料，暂未开放服务。";
  return current + (dirty ? "顾客仍看到已保存的版本。" : "顾客可通过专属主页或已开放的点位访问。");
}

/** 通过稳定的点位 ID 切换预览，也支持尚未获分配短码的新点位。 */
export function StorefrontPreview({ shop, statusNote, onClose }: PreviewProps) {
  const { dialogProps, dismiss } = useStorefrontDialog(onClose);
  const [pointId, setPointId] = useState("");
  const [narrow, setNarrow] = useState(false);
  const point = shop.cards.find(card => card.pointId === pointId) ?? null;

  return <dialog {...dialogProps} aria-labelledby="storefront-preview-title" className={layout.previewDialog}>
    <div className={layout.previewShell}>
      <header className={layout.previewHead}>
        <div><h2 id="storefront-preview-title">门店首页预览</h2><p>{statusNote}</p></div>
        <button className={layout.closePreview} type="button" aria-label="关闭预览" onClick={dismiss}><X size={19} aria-hidden="true" /></button>
      </header>
      <div className={layout.previewTools}>
        <label>预览入口
          <select value={point?.pointId ?? ""} onChange={e => setPointId(e.target.value)}>
            <option value="">门店主页（分享入口）</option>
            {shop.cards.map(card => <option key={card.pointId} value={card.pointId}>{card.pointLabel.trim() || "未命名点位"}</option>)}
          </select>
        </label>
        <div role="group" aria-label="预览宽度" className={layout.previewModes}>
          <button type="button" aria-pressed={!narrow} onClick={() => setNarrow(false)}><Monitor size={15} aria-hidden="true" />宽屏</button>
          <button type="button" aria-pressed={narrow} onClick={() => setNarrow(true)}><Smartphone size={15} aria-hidden="true" />手机</button>
        </div>
      </div>
      <div className={layout.previewBody} data-store-preview="" onClick={event => {
        // 预览锚点只在弹窗内滚动，避免写入门店编辑页地址和浏览历史。
        const link = event.target instanceof Element && event.target.closest<HTMLAnchorElement>('a[href^="#preview-store-"]');
        if (!link) return;
        event.preventDefault();
        const section = event.currentTarget.querySelector<HTMLElement>(link.hash);
        if (section) event.currentTarget.scrollTop += section.getBoundingClientRect().top
          - event.currentTarget.getBoundingClientRect().top - parseFloat(getComputedStyle(section).scrollMarginTop);
      }}>
        <div className={layout.previewViewport} data-narrow={narrow || undefined}>
          <Storefront shop={shop} card={point} preview />
        </div>
      </div>
    </div>
  </dialog>;
}
