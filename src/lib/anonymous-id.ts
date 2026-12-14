/**
 * A1 匿名事件、反馈和草稿请求的 UUID。
 * 局域网 HTTP 演示页可使用同样的随机来源生成符合规范的 v4 标识。
 */

/** 生成带有版本位和变体位的随机 UUID。 */
export function createAnonymousId(): string {
  if (typeof crypto.randomUUID === "function") return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join("-");
}
