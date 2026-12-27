/** 评价平台验链的网络边界。只检查响应头，跳转目的地交回平台解析逻辑判断，绝不自动跟随。 */
import { lookup } from "node:dns";
import { get } from "node:https";
import { BlockList, isIPv4, type LookupFunction } from "node:net";
import { ShopError } from "./http";

/** 服务端允许访问的确切主机，不使用上级域名或子域通配。 */
export const REVIEW_HOST = {
  /** 点评移动端门店。 */
  DIANPING: "m.dianping.com",
  /** 美团分享短链。 */
  MEITUAN_SHORT: "dpurl.cn",
  /** 美团门店唤起页。 */
  MEITUAN: "w.dianping.com",
  /** 抖音分享短链。 */
  DOUYIN_SHORT: "v.douyin.com",
  /** 抖音地点详情。 */
  DOUYIN: "aweme.snssdk.com",
  /** 小红书分享短链。 */
  XHS_SHORT: "xhslink.com",
  /** 小红书国内短链。 */
  XHS_SHORT_CN: "xhslink.cn",
  /** 小红书地点详情。 */
  XHS: "www.xiaohongshu.com",
} as const;
const hosts = new Set<string>(Object.values(REVIEW_HOST));

// 仅连接固定平台域名的 IPv4，由 TLS 校验平台身份。保留本机透明代理使用的 198.18/15 虚拟地址。
const blocked = new BlockList();
blocked.addSubnet("0.0.0.0", 8);
blocked.addSubnet("10.0.0.0", 8);
blocked.addSubnet("100.64.0.0", 10);
blocked.addSubnet("127.0.0.0", 8);
blocked.addSubnet("169.254.0.0", 16);
blocked.addSubnet("172.16.0.0", 12);
blocked.addSubnet("192.0.0.0", 24);
blocked.addSubnet("192.0.2.0", 24);
blocked.addSubnet("192.168.0.0", 16);
blocked.addSubnet("198.51.100.0", 24);
blocked.addSubnet("203.0.113.0", 24);
blocked.addSubnet("224.0.0.0", 3);

/** 在 TLS 建连时校验实际使用的地址，避免先校验再由客户端二次解析域名。 */
const platformLookup: LookupFunction = (host, _options, connect): void => {
  lookup(host, { family: 4 }, /** 将通过检查的同一个地址交给连接。 */ (error, address): void => {
    if (error || !isIPv4(address) || blocked.check(address)) {
      connect(error ?? new Error("平台地址不可用"), "");
      return;
    }
    connect(null, address, 4);
  });
};

/** 读取解析器重建的短链或门店页，仅返回重定向位置，正常页面不下载正文。 */
export function inspectReviewLink(url: URL, signal: AbortSignal): Promise<string | undefined> {
  if (url.protocol !== "https:" || url.port || url.username || url.password || !hosts.has(url.hostname)) {
    throw new ShopError(422, "门店分享链接不受支持。");
  }
  return new Promise(/** 每次请求使用独立连接，共用整条解析流程的时限。 */ (resolve, reject): void => {
    get(url, {
      agent: false, family: 4, lookup: platformLookup, signal, maxHeaderSize: 16 * 1024,
      headers: { "User-Agent": "Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Mobile Safari/537.36" },
    }, /** 仅允许正常的页面或带位置的标准重定向。 */ (response): void => {
      const { statusCode, headers } = response;
      response.destroy();
      if (statusCode === 200) resolve(undefined);
      else if (headers.location && statusCode && [301, 302, 303, 307, 308].includes(statusCode)) resolve(headers.location);
      else if (statusCode === 404 || statusCode === 410) reject(new ShopError(422, "门店链接已失效，请重新分享。"));
      else if (statusCode === 429) reject(new ShopError(429, "平台请求过于频繁，请稍后重试。"));
      else if (statusCode === 401 || statusCode === 403) reject(new ShopError(502, "平台限制了访问，请在 App 内重新分享门店。"));
      else reject(new ShopError(502, "平台暂时无法访问，请稍后重试。"));
    }).once("error", /** 不暴露网络错误中的原始链接及请求细节。 */ (): void => {
      reject(signal.aborted
        ? new ShopError(504, "解析门店链接超时，请稍后重试。")
        : new ShopError(502, "暂时无法访问评价平台，请稍后重试。"));
    });
  });
}
