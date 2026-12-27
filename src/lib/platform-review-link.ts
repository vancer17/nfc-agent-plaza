/** 单条平台内容与门店地址分别校验。只允许重建的原评地址用于查看，不接受自定义协议。 */
import type { B2ImportRow } from "@/domain/b2/schema";

type Platform = B2ImportRow["platform"];
export interface OriginalLink {
  platform: Platform;
  originalUrl: string;
  platformReviewId?: string;
  label: "原评价" | "原笔记" | "原视频";
  app?: string;
}

const idPattern = /^[a-zA-Z0-9_-]{1,128}$/u;

/** 对分享文案只提取一条地址，不将分享者信息、账号或签名参数写入任务。 */
export function singleReviewUrl(text: string): URL | undefined {
  const parts = text.match(/https?:\/\/[^\s<>"'，。；、【】（）]+/giu);
  if (parts?.length !== 1 || parts[0].includes("\\")) return;
  const raw = parts[0].replace(/[.,;!！)]+$/u, "");
  if (!URL.canParse(raw)) return;
  const url = new URL(raw);
  if (url.username || url.password || url.port) return;
  if (url.protocol === "http:" && ["dpurl.cn", "xhslink.com", "xhslink.cn"].includes(url.hostname)) url.protocol = "https:";
  return url.protocol === "https:" ? url : undefined;
}

/** 只保留平台详情页中原本存在的编号。笔记或视频编号不等于其下的评论编号。 */
export function originalReviewLink(text: string): OriginalLink | undefined {
  const url = singleReviewUrl(text);
  if (!url) return;
  const { hostname, pathname, origin } = url;
  if (["m.dianping.com", "www.dianping.com", "i.meituan.com", "m.meituan.com", "www.meituan.com"].includes(hostname)) {
    const platform = hostname.endsWith(".dianping.com") ? "dianping" : "meituan";
    const match = /^\/(?:review|reviewshare|reviewdetail|comment|commentdetail)\/([a-zA-Z0-9_-]{1,128})\/?$/u.exec(pathname);
    if (match && !/^(?:detail|list|error|login)$/iu.test(match[1])) return { platform, originalUrl: origin + pathname, platformReviewId: match[1], label: "原评价" };
    if (!/^\/(?:review|comment)(?:\/detail|detail)?\/?$/iu.test(pathname)) return;
    const keys = ["reviewId", "commentId", "id"].filter(key => url.searchParams.has(key));
    const id = url.searchParams.get(keys[0]) ?? "";
    if (keys.length !== 1 || !idPattern.test(id) || url.searchParams.getAll(keys[0]).length !== 1) return;
    return { platform, originalUrl: origin + pathname + "?" + keys[0] + "=" + id, platformReviewId: id, label: "原评价" };
  }
  if (hostname === "www.xiaohongshu.com" || hostname === "xiaohongshu.com") {
    const id = /^\/(?:explore|discovery\/item)\/([0-9a-f]{24})\/?$/iu.exec(pathname)?.[1];
    if (id) return { platform: "xiaohongshu", originalUrl: "https://www.xiaohongshu.com/explore/" + id,
      label: "原笔记", app: "xhsdiscover://item/" + id };
  }
  if (["www.douyin.com", "www.iesdouyin.com"].includes(hostname)) {
    const id = /^\/(?:share\/)?video\/([1-9]\d{5,24})\/?$/u.exec(pathname)?.[1];
    if (id) return { platform: "douyin", originalUrl: "https://www.douyin.com/video/" + id, label: "原视频" };
  }
}
