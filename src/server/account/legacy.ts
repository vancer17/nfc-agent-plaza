/**
 * 商家首次初始化与演示环境复用旧业务归属键。
 * 仅从本机配置读取原部署值，不从浏览器接受归属信息。
 */
import "server-only";

/** 沿用现有门店、经营诊断及评价回复的归属键。 */
export function legacyOwner(): string {
  return process.env.DEMO_MERCHANT_OWNER?.trim() || "demo-merchant";
}

/** 旧内容库允许单独指定归属，未配置时随经营主体。 */
export function legacyContentOwner(): string {
  return process.env.DEMO_CONTENT_OWNER?.trim() || legacyOwner();
}
