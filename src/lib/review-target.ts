/**
 * 评价平台跳转工具域。
 *
 * 只尝试打开商户配置的 App Scheme，并在两秒后降级到 HTTPS 页面。
 * 不调用平台发布接口，也无法确认顾客是否最终提交评价。
 */
import type { ReviewTarget } from "@/domain/a1/schema";

/** 尝试打开评价平台；App 不可用时自动降级到网页地址。 */
export function openReviewTarget(target: ReviewTarget): void {
  const isMobileDevice = /Android|iPhone|iPad|iPod/i.test(
    navigator.userAgent,
  );
  if (!target.appUrl || !isMobileDevice) {
    window.open(target.webUrl, "_blank", "noopener,noreferrer");
    return;
  }

  const startedAt = Date.now();
  window.location.href = target.appUrl;

  /** 等待两秒，若页面仍在前台则降级到网页地址。 */
  window.setTimeout(() => {
    const stillForeground = document.visibilityState === "visible";
    if (stillForeground || Date.now() - startedAt < 1_800) {
      window.open(target.webUrl, "_blank", "noopener,noreferrer");
    }
  }, 2_000);
}
