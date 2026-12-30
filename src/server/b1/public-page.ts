/** B1 公开网页的独立读取通道。只按检索结果回查静态正文，不携带用户身份、搜索凭证或跨站状态。 */
import "server-only";
import { lookup } from "node:dns/promises";
import type { IncomingMessage } from "node:http";
import { get } from "node:https";
import { isIP } from "node:net";
import ipaddr from "ipaddr.js";
import { parse, type DefaultTreeAdapterTypes } from "parse5";
import { z } from "zod";
import { boundedBody } from "@/server/request";
import { ShopError } from "@/server/shops/http";
import { mapTransfer } from "./maps/providers";

/** 未压缩的页面包上限，拒绝要求脚本执行或下载大文件的站点。 */
const pageLimit = 1024 * 1024;

/** 每跳都重做语法和敏感参数检查。数字 IP 还包括 WHATWG 归一化后的十六进制地址。 */
export function pageUrl(raw: string, base?: URL): URL | undefined {
  if (raw.length > 1024 || /[\s\\]/u.test(raw)) return;
  const url = URL.parse(raw, base);
  if (!url || url.protocol !== "https:" || url.port || url.username || url.password || isIP(url.hostname)
    || !/^[a-z\d.-]+\.[a-z]{2,}$/u.test(url.hostname)
    || /\.(?:localhost|local|internal|lan|home|test|invalid|onion)$/u.test(url.hostname)) return;
  for (const name of url.searchParams.keys()) {
    if (/token|secret|auth|password|session|signature|api[_-]?key|^sid$|^cookie$/iu.test(name)) return;
  }
  url.hash = "";
  return url.href.length <= 1024 ? url : undefined;
}

/** 仅使用可路由公网 IPv4。另排除基准测试网段和云平台保留的虚拟服务地址。 */
export function isPublicAddress(address: string): boolean {
  return isIP(address) === 4 && ipaddr.parse(address).range() === "unicast"
    && !/^198\.1[89]\./u.test(address) && address !== "168.63.129.16";
}

/** 当代理 DNS 仅返回基准网段的虚拟占位地址时，用固定的公开解析器取得真实 A 记录。
 * 两种路径共用公网校验和固定连接，私网应答绝不回退，解析器仅收到域名。 */
async function pageAddresses(host: string, signal: AbortSignal): Promise<string[]> {
  const local = await lookup(host, { family: 4, all: true });
  const addresses = [];
  for (const row of local) addresses.push(row.address);
  for (const address of addresses) if (!/^198\.1[89]\./u.test(address)) return addresses;
  if (!addresses.length) return [];
  const endpoint = "https://dns.alidns.com/resolve?type=A&name=" + encodeURIComponent(host);
  const limit = 16384;
  const settle = mapTransfer.getStore()?.(Buffer.byteLength(endpoint), limit);
  const response = await fetch(endpoint, { redirect: "error", cache: "no-store", signal });
  const data = await boundedBody(response, limit);
  settle?.(data.length);
  if (!response.ok) return [];
  const parsed = z.object({
    Status: z.literal(0), Answer: z.array(z.object({ type: z.number(), data: z.string() })),
  }).parse(JSON.parse(data.toString("utf8")));
  const resolved = [];
  for (const record of parsed.Answer) if (record.type === 1) resolved.push(record.data);
  return resolved;
}

/** 固定连接到刚验证过的地址，域名仅用于 TLS 验证、SNI 与 Host。每跳单独建连，不复用连接池。 */
function getPage(url: URL, address: string, signal: AbortSignal): Promise<IncomingMessage> {
  return new Promise(
    /** 请求不传入浏览器、业务服务或上游模型提供方的任何请求头。 */
    (resolve: (message: IncomingMessage) => void, reject: (error: Error) => void): void => {
      get({
        hostname: address, servername: url.hostname, port: 443, agent: false, signal,
        path: url.pathname + url.search, headers: {
          Host: url.hostname, Accept: "text/html, text/plain", "Accept-Encoding": "identity",
          "User-Agent": "NFC-Agent-Plaza-B1/1.0 (public information lookup)",
        },
      }, resolve).once("error", reject);
    },
  );
}

/** 只提取静态可读文字。排除可执行部分和表单，不解析脚本、资源、子页面或正文给出的链接。 */
export function pageText(html: string): string {
  const stack: DefaultTreeAdapterTypes.Node[] = [parse(html)];
  const parts: string[] = [];
  while (stack.length) {
    const node = stack.pop()!;
    if ("value" in node) parts.push(node.value);
    if ("tagName" in node && /^(script|style|noscript|template|iframe|form|svg|nav|footer|aside)$/u.test(node.tagName)) continue;
    if ("childNodes" in node) for (let i = node.childNodes.length - 1; i >= 0; i--) stack.push(node.childNodes[i]);
  }
  return parts.join(" ").replace(/\s+/gu, " ").trim();
}

/** 完整收到允许类型的包后才结算。页面不可信，超时、跨网段跳转及非文本下载均只返回通用提示。 */
export async function readPublicPage(raw: string, parent: AbortSignal): Promise<{ url: string; text: string }> {
  const signal = AbortSignal.any([parent, AbortSignal.timeout(9000)]);
  let url = pageUrl(raw);
  const blocked = new ShopError(422, "该来源无法作为公开网页读取，请换用本轮其他公开来源。");
  for (let hop = 0; url && hop <= 3; hop++) {
    signal.throwIfAborted();
    const addresses = await pageAddresses(url.hostname, signal);
    for (const address of addresses) if (!isPublicAddress(address)) throw blocked;
    if (!addresses.length) throw blocked;
    signal.throwIfAborted();
    const settle = mapTransfer.getStore()?.(Buffer.byteLength(url.href), pageLimit);
    const response = await getPage(url, addresses[0], signal);
    try {
      const { headers, statusCode } = response;
      if (statusCode && [301, 302, 303, 307, 308].includes(statusCode) && headers.location) {
        url = pageUrl(headers.location, url);
        continue;
      }
      const type = headers["content-type"] ?? "";
      if (statusCode !== 200 || !/^text\/(?:html|plain)(?:\s*;|$)/iu.test(type)
        || (headers["content-encoding"] ?? "identity") !== "identity"
        || Number(headers["content-length"]) > pageLimit) throw blocked;
      let size = 0;
      const chunks: Buffer[] = [];
      for await (const chunk of response) {
        size += chunk.length;
        if (size > pageLimit) throw blocked;
        chunks.push(chunk);
      }
      settle?.(size);
      const bytes = Buffer.concat(chunks);
      const encoding = /charset=["']?(?:gbk|gb2312|gb18030)/iu.test(type + bytes.subarray(0, 512).toString("latin1")) ? "gb18030" : "utf-8";
      const source = new TextDecoder(encoding).decode(bytes);
      const text = /^text\/html/iu.test(type) ? pageText(source) : source.trim();
      if (!text) throw blocked;
      return { url: url.href, text };
    } finally {
      response.destroy();
    }
  }
  throw blocked;
}
