/** 评价平台导航策略。链接在绑定时生成，点击期间无需等待网络响应或剪贴板。 */
import type { ReviewTarget } from "@/domain/a1/schema";
import { reviewTargetIssue } from "@/domain/shops";

const androidPackages = new Map([
  ["dianping", "com.dianping.v1"],
  ["meituan", "com.sankuai.meituan"],
  ["douyin", "com.ss.android.ugc.aweme"],
  ["xiaohongshu", "com.xingin.xhs"],
]);

/** Chrome 找不到应用时回到本页，不跳转商店或覆盖正在编辑的反馈。 */
export const REVIEW_FALLBACK_HASH = "#review-app-unavailable";

/** 旧预设只有协议头，不能当作指定门店地址。 */
function shopAppUrl(target: ReviewTarget): string | undefined {
  return target.appUrl && !target.appUrl.endsWith("://") ? target.appUrl : undefined;
}

/** 按实际落点命名，避免把商户主页标为写评价页。 */
export function reviewLaunchLabel(target: ReviewTarget): string {
  if (target.targetType === "review" && target.reviewAppUrl) return "去" + target.displayName + "写评价";
  if (target.platform === "xiaohongshu" && target.poiId) return "打开小红书地点";
  return "打开" + target.displayName + (target.poiId ? "门店" : "");
}

/** 内置浏览器及桌面端保持原页面，提供明确的后续操作。 */
export type ReviewLaunch =
  | { kind: "invalid" | "browser" }
  | { kind: "desktop" | "web" | "app"; href: string };

/** 只有模板生成的 Android 地址可以指定包名。未安装时回到当前页面，留给顾客选择备用入口。 */
export function reviewLaunch(
  target: ReviewTarget, userAgent: string, pageUrl: string, storeOnly = false,
): ReviewLaunch {
  if (reviewTargetIssue(target)) return { kind: "invalid" };
  const app = (!storeOnly && target.reviewAppUrl) || shopAppUrl(target);
  if (!app) return { kind: "web", href: target.webUrl };
  if (/MicroMessenger|Weibo|\bQQ\//iu.test(userAgent)) return { kind: "browser" };
  if (!/Android|iPhone|iPad|iPod|Mobile\//iu.test(userAgent)) {
    return target.poiId ? { kind: "desktop", href: app } : { kind: "web", href: target.webUrl };
  }

  const packageName = target.poiId && androidPackages.get(target.platform);
  if (packageName && /Android/iu.test(userAgent) && /Chrome\//iu.test(userAgent) && !/; wv\)/iu.test(userAgent)) {
    const split = app.indexOf(":");
    const fallback = new URL(pageUrl);
    fallback.hash = REVIEW_FALLBACK_HASH;
    return { kind: "app", href: "intent" + app.slice(split) + "#Intent;scheme=" + app.slice(0, split) +
      ";package=" + packageName + ";S.browser_fallback_url=" + encodeURIComponent(fallback.href) + ";end" };
  }
  return { kind: "app", href: app };
}
