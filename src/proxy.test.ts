// @vitest-environment node
/** 双入口部署的登录导航。顾客旧书签继续匿名访问，只有工作台页面才转到受信站点。 */
import { NextRequest } from "next/server";
import { afterEach, expect, it, vi } from "vitest";
import { proxy } from "./proxy";

const origin = "https://plaza.test:8443";

/** 构造代理保留 Host 的双端口请求，确认不会从请求中拼接目标域名。 */
function location(path: string, host = "plaza.test:3000", method = "GET"): string | null {
  const request = new NextRequest("http://localhost:3000" + path, { headers: { host }, method });
  return proxy(request).headers.get("location");
}

afterEach(/** 不影响其他测试的站点配置。 */ (): void => { vi.unstubAllEnvs(); });

it("标定任务登录只保留门店与任务定位，独立取景仍走原配对路径", /** 防止附加凭据跨入口传播。 */ (): void => {
  vi.stubEnv("MERCHANT_ORIGIN", origin);
  const preview = "/ops/camera-tasks/shop-1";
  const task = preview + "/calibration/" + "a".repeat(32);
  expect(location(preview)).toBeNull();
  expect(location(task + "?card=private")).toBe(origin + task);
  expect(location("/login?" + new URLSearchParams({ next: task + "?code=private" })))
    .toBe(origin + "/login?" + new URLSearchParams({ next: task }));
  const get = new NextRequest(origin + task + "?shop=other", { headers: { host: "plaza.test:8443" } });
  expect(proxy(get).headers.get("x-middleware-request-x-plaza-return")).toBe(task);
});

it("工作台转到 HTTPS 并保留门店参数，登录页无重定向循环", /** 站点由部署方明确指定。 */ (): void => {
  vi.stubEnv("MERCHANT_ORIGIN", origin);
  const path = "/merchant/monitor?shop=s1";
  expect(location(path)).toBe(origin + path);
  expect(location("/login", "another.test")).toBe(origin + "/login");
  expect(location(path, "plaza.test:8443")).toBeNull();
  expect(location("/login", "plaza.test:3000", "POST")).toBeNull();
  expect(location("/agents/experience-assistant?from=workspace")).toContain(origin);
  expect(location("/agents/experience-assistant?card=OLD")).toBeNull();
});

it("回环开发和共享演示保持原入口", /** 不给演示站点附加固定站点。 */ (): void => {
  vi.stubEnv("MERCHANT_ORIGIN", undefined);
  expect(location("/merchant")).toBeNull();
  vi.stubEnv("MERCHANT_ORIGIN", "http://127.0.0.1:3000");
  expect(location("/merchant")).toBeNull();
});

it.each([
  ["/merchant/federation?token=private&tab=services", "/merchant/stores?tab=federation"],
  ["/merchant/system?tab=services&code=private", "/merchant/stores?tab=federation"],
  ["/merchant/stores?tab=federation&invite=private", "/merchant/stores?tab=federation"],
  ["/merchant/federation?tab=services&tab=federation", "/merchant/stores"],
  ["/merchant/system?tab=services&tab=services", "/merchant/system"],
  ["/merchant/stores?tab=federation&tab=other", "/merchant/stores"],
])("互联入口 %s 不向 HTTPS 站点或重新登录流程传递邀请",
  /** 既检查跨站点重定向，又检查统一布局和独立页面使用的回跳标头。 */
  (path: string, expected: string): void => {
    vi.stubEnv("MERCHANT_ORIGIN", origin);
    const original = path + "&shop=private&card=private&from=private";
    expect(location(original)).toBe(origin + expected);
    const login = "/login?" + new URLSearchParams({ next: original });
    expect(location(login)).toBe(origin + "/login?" + new URLSearchParams({ next: expected }));
    const request = new NextRequest(origin + original, {
      headers: { host: "plaza.test:8443", "x-plaza-return": "/merchant/federation?invite=private" },
    });
    expect(proxy(request).headers.get("x-middleware-request-x-plaza-return")).toBe(expected);
  },
);

it("重复回跳参数不向受信登录入口携带旧书签或其他邀请内容",
  /** 浏览器需要重新登录，不恢复任何有歧义的操作。 */
  (): void => {
    vi.stubEnv("MERCHANT_ORIGIN", origin);
    expect(location("/login?next=/merchant/federation&next=/merchant/stores&invite=private")).toBe(origin + "/login");
  },
);
