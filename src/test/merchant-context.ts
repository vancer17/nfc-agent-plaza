/** 业务单测的已登录用户。真实登录、过期、撤销和跨账号隔离由 merchant-context.test.ts 验证。 */
export function resolveMerchantContext() {
  const owner = process.env.DEMO_MERCHANT_OWNER || "demo-merchant";
  return {
    owner, contentOwner: process.env.DEMO_CONTENT_OWNER || owner, mode: "user" as const,
    username: "test", userId: "test-user", displayName: "测试商户", sessionId: "test-session",
    expiresAt: Date.now() + 86400000,
  };
}
export const isMerchantSessionActive = () => true;
