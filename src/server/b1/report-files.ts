import { shopDatasourceId } from "./host-datasource";
/** 原生文件清单与门店归属。按当前会话取文件，报告还需核对产生它的原生轮次。 */
import { basename, extname } from "node:path/posix";
import { z } from "zod";
import { hostRequest } from "@/server/b1/host-chat";
import { ShopError } from "@/server/shops/http";
import { requireOwnedShop, withShopDb } from "@/server/shops/store";

const manifest = z.object({ artifacts: z.array(z.object({
  path: z.string(), chat_id: z.string().nullable().optional(),
  id: z.string().optional(), updated_at: z.string().optional(),
})) });
type NativeFile = z.infer<typeof manifest>["artifacts"][number];

export function safeArtifactPath(path: string | null): path is string {
  return Boolean(path && path.length <= 1024 && !/[\\:\p{Cc}]/u.test(path) &&
    path.split("/").every(part => part && part !== "." && part !== ".."));
}

/** 所有权限判断在访问 Host 前完成，不从请求采用数据源或上游会话地址。 */
export function ownedArtifactPrefix(owner: string, shop: string, sessionId: string | null): string {
  requireOwnedShop(owner, shop);
  if (!z.uuid().safeParse(sessionId).success) throw new ShopError(400, "分析会话链接格式无效。");
  const datasource = shopDatasourceId(shop);
  if (!datasource) throw new ShopError(404, "找不到本店的分析文件。");
  const session = withShopDb(db => {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='b1_host_sessions'").get()) return;
    return db.prepare("SELECT upstream FROM b1_host_sessions WHERE id=? AND owner=? AND shop=? AND datasource=?")
      .get(sessionId!, owner, shop, datasource);
  });
  if (!session) throw new ShopError(404, "找不到本店的分析文件。");
  return "/sessions/" + encodeURIComponent(String(session.upstream));
}

export async function listReportFiles(prefix: string, signal: AbortSignal) {
  const response = await hostRequest(prefix + "/artifacts", undefined,
    AbortSignal.any([signal, AbortSignal.timeout(15000)]));
  const result = manifest.safeParse(await response.json());
  if (!result.success) throw new ShopError(502, "分析服务返回的文件目录无效。");
  return result.data.artifacts.filter(f => safeArtifactPath(f.path));
}

export function fetchReportFile(prefix: string, path: string, signal: AbortSignal) {
  return hostRequest(prefix + "/files/access?" + new URLSearchParams({ path, purpose: "download" }),
    undefined, AbortSignal.any([signal, AbortSignal.timeout(60000)]));
}

export function downloadName(name: string) {
  return "attachment; filename*=UTF-8''" + encodeURIComponent(name).replace(/['()*]/g,
    ch => "%" + ch.charCodeAt(0).toString(16).toUpperCase());
}

/** Host 的会话清单为每条路径只返回最后一次登记，后续轮次覆盖的文件自动退出旧报告。 */
export function selectReport(files: NativeFile[], turn: string, references: string[] = []) {
  const own = files.filter(f => f.chat_id === turn && safeArtifactPath(f.path))
    .sort((a,b) => (b.updated_at || "").localeCompare(a.updated_at || "") || a.path.localeCompare(b.path));
  const delivery = (p: string) => !p.includes("/") || /^reports?\//i.test(p) || /^runs\/[^/]+\/report\.html$/i.test(p);
  const mentioned = references.flatMap(path => own.filter(f => f.path === path));
  const deliverable = (p:string) => !/^(uploads|data\/(?:raw|processed)|report_data)\//i.test(p);
  const html = mentioned.find(f => deliverable(f.path) && /\.html?$/i.test(f.path)) || own.find(f => delivery(f.path) && /\.html?$/i.test(f.path));
  const nativeWorkbook = mentioned.find(f => deliverable(f.path) && /\.xlsx$/i.test(f.path)) || own.find(f => delivery(f.path) && /\.xlsx$/i.test(f.path));
  if (!html && !nativeWorkbook) return null;
  const csv = own.filter(f => /\.csv$/i.test(f.path));
  const linkedCsv = [...new Set(mentioned.filter(f => /\.csv$/i.test(f.path)))];
  const published = linkedCsv.length ? linkedCsv : csv.filter(f => delivery(f.path) || /^report_data\//i.test(f.path));
  const data = (published.length ? published : csv.filter(f => /^data\/processed\//i.test(f.path)))
    .sort((a,b) => a.path.localeCompare(b.path, "zh-CN"));
  const path = (html || nativeWorkbook)!.path;
  return { title: basename(path, extname(path)), html, nativeWorkbook, data };
}

/** 转换需要整份内容。对无长度响应同样计数，超过限制直接反馈，绝不截断经营明细。 */
export async function boundedReportFile(prefix: string, file: NativeFile, signal: AbortSignal, limit = 16 * 1024 * 1024) {
  const response = await fetchReportFile(prefix, file.path, signal);
  if (Number(response.headers.get("content-length")) > limit) {
    await response.body?.cancel();
    throw new ShopError(413, "报告文件过大，请下载原始资料。");
  }
  if (!response.body) throw new ShopError(502, "分析文件内容为空。");
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      size += next.value.length;
      if (size > limit) throw new ShopError(413, "报告文件过大，请下载原始资料。");
      chunks.push(next.value);
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  if (!size) throw new ShopError(502, "分析文件内容为空。");
  return Buffer.concat(chunks, size);
}
