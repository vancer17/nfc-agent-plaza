/** 覆盖平台落点、旧预设、剪贴板无关的浏览器选择与地址篡改。 */
import { expect, it } from "vitest";
import type { ReviewTarget } from "@/domain/a1/schema";
import { reviewTargetIssue } from "@/domain/shops";
import { reviewPlatformLinks, reviewPlatformWebUrl } from "./review-platforms";
import { reviewLaunch, reviewLaunchLabel } from "./review-target";

const pageUrl = "https://store.example/t/ABCDEF/experience";
const android = "Mozilla/5.0 (Linux; Android 16) Chrome/150.0.0 Mobile";
const iphone = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1) Mobile/21A Safari/604.1";
const targets = [
  ["dianping", "大众点评", "ExampleABC", "com.dianping.v1"],
  ["meituan", "美团", "12345", "com.sankuai.meituan"],
  ["douyin", "抖音", "7123456789123456789", "com.ss.android.ugc.aweme"],
  ["xiaohongshu", "小红书", "42304B30524C4C593247", "com.xingin.xhs"],
].map(([platform, displayName, poiId, app]) => {
  const target: ReviewTarget = { id: "test-" + platform, platform, displayName, poiId,
    webUrl: reviewPlatformWebUrl(platform, poiId, "example"), ...reviewPlatformLinks(platform, poiId, "example") };
  return { app, target };
});

it.each(targets)("Android 指定 $app，iOS 和其他移动浏览器优先使用 App 直链", ({ app, target }) => {
  expect(reviewTargetIssue(target)).toBeNull();
  const href = target.reviewAppUrl ?? target.appUrl;
  expect(reviewLaunch(target, iphone, pageUrl)).toEqual({ kind: "app", href });
  expect(reviewLaunch(target, "Android Firefox", pageUrl)).toEqual({ kind: "app", href });
  expect(reviewLaunch(target, iphone, pageUrl, true)).toEqual({ kind: "app", href: target.appUrl });
  expect(reviewLaunch(target, android, pageUrl)).toEqual({ kind: "app",
    href: href!.replace(/^[^:]+:/u, "intent:") + "#Intent;scheme=" + href!.split(":")[0] +
      ";package=" + app + ";S.browser_fallback_url=" + encodeURIComponent(pageUrl + "#review-app-unavailable") + ";end" });
  expect(reviewLaunch(target, android + " MicroMessenger/8", pageUrl)).toEqual({ kind: "browser" });
  expect(reviewLaunch(target, "Linux Chrome", pageUrl)).toEqual({ kind: "desktop", href });
  expect(reviewLaunchLabel(target)).toBe(target.platform === "douyin" ? "打开抖音门店" :
    target.platform === "xiaohongshu" ? "打开小红书地点" : "去" + target.displayName + "写评价");
});

it("旧版无门店号的协议头仅使用原 HTTPS 入口，自定义平台保留指定地址", () => {
  const webUrl = "https://example.org/shop";
  const old = { id: "old", platform: "meituan", displayName: "美团", webUrl, appUrl: "imeituan://" };
  expect(reviewLaunch(old, android, pageUrl)).toEqual({ kind: "web", href: webUrl });
  expect(reviewLaunchLabel(old)).toBe("打开美团");
  const custom = { ...old, platform: "brand", appUrl: "brand://my-shop" };
  expect(reviewLaunch(custom, android, pageUrl)).toEqual({ kind: "app", href: custom.appUrl });
  expect(reviewLaunch({ ...custom, appUrl: "brand:shop/102" }, android, pageUrl)).toEqual({ kind: "app", href: "brand:shop/102" });
  for (const appUrl of ["javascript://bad", "file:///data", "intent://a#Intent;end", "data:text/plain,123", "tel:123"]) {
    expect(reviewLaunch({ ...custom, appUrl }, android, pageUrl)).toEqual({ kind: "invalid" });
  }
});

it("已解析的原生、网页及写评价地址必须始终对应一个平台和同一门店", () => {
  const { target } = targets[0];
  for (const change of [{ poiId: "another" }, { webUrl: "https://example.org" }, { reviewAppUrl: "dianping://addreview?shopuuid=other" },
    { appUrl: target.appUrl + "&extra=1" }, { platform: "douyin" }, { targetType: "store" as const }]) {
    expect(reviewTargetIssue({ ...target, ...change })).toBeTruthy();
  }
});
