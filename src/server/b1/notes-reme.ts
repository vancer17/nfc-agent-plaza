/** 按服务端已绑定的门店访问 ReMe。只接受由其实际生成、可读取的 Markdown。 */
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import type { NoteSource } from "@/domain/b1/operating-note";
import { shopDataRoot } from "@/server/shops/store";
import { ShopError } from "@/server/shops/http";
import { getServerRuntimeConfig } from "@/config/runtime";

const responseSchema=z.object({success:z.boolean(),answer:z.unknown(),metadata:z.record(z.string(),z.unknown()).optional()});
/** 只允许当前配置绑定的门店使用本地整理服务。 */
export function remeShopEnabled(shop: string): boolean {
  return shop===getServerRuntimeConfig().b1.remeShopId;
}

/** 读取本机凭据后再检查来源与租约。首次提炼、同键重试和取回候选都必须持有当前授权。 */
async function job(
  shop: string, action: string, body: Record<string, unknown>, canRetry: boolean, signal?: AbortSignal, beforeSend?: () => void,
): Promise<z.infer<typeof responseSchema>> {
  const workspace=join(shopDataRoot(),"reme",createHash("sha256").update(shop).digest("hex"));
  const port=getServerRuntimeConfig().b1.remePort;
  if (!remeShopEnabled(shop)) throw new ShopError(503,"这家门店尚未接入经营笔记服务。");
  let res:Response;
  try {
    const timeout=AbortSignal.timeout(action==="auto_memory"?95000:8000);
    const token=(await readFile(join(workspace,".access"),{encoding:"utf8",signal})).trim();
    signal?.throwIfAborted();
    beforeSend?.();
    res=await fetch("http://127.0.0.1:"+port+"/"+action,{method:"POST",redirect:"error",cache:"no-store",
      headers:{"Content-Type":"application/json","X-ReMe-API-Token":token},
      body:JSON.stringify(body),signal:signal?AbortSignal.any([signal,timeout]):timeout});
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof ShopError) throw error;
    throw new ShopError(503,"经营笔记服务暂时不可用或整理超时，请重试。");
  }
  if (!res.ok) throw new ShopError(502,"经营笔记服务未完成此次请求，请重试。");
  const parsed=responseSchema.safeParse(await res.json());
  // 模型偶发生成非法工具参数。ReMe 对已完成的相同键可重放，失败的请求可以同键重试。
  if (canRetry && action==="auto_memory" && parsed.success && !parsed.data.success &&
    typeof parsed.data.answer==="string" && /function\.arguments.{0,90}JSON format/i.test(parsed.data.answer)) {
    return job(shop,action,body,false,signal,beforeSend);
  }
  if (!parsed.success || !parsed.data.success) throw new ShopError(502,"经营笔记整理失败，尚未保存为门店资料。");
  return parsed.data;
}

/** 每次请求使用独立草稿，写入当前版本前由本地事务处理更正竞争和相同请求的重试。 */
export async function distillOperatingNote(
  shop: string, requestId: string, created: string, sources: NoteSource[], explicit: boolean,
  beforeSend: () => void, signal?: AbortSignal, review: boolean = false,
): Promise<{title:string;body:string;path:string}|null> {
  signal?.throwIfAborted();
  const generationKey=requestId+(review?"-dates":"");
  const messages = sources.map(
    /** 为同一批原话生成稳定的外部请求编号，便于候选落库前中断后对账。 */
    (s: NoteSource, index: number): { id: string; role: string; name: string; content: string; created_at: string } => ({
      id: createHash("sha256").update(requestId + ":" + index).digest("hex").slice(0, 32),
      role: "user", name: "经营者", content: s.text, created_at: s.at || created,
    }),
  );
  const result=await job(shop,"auto_memory",{session_id:"note-"+generationKey,request_id:generationKey,messages,
    date:new Intl.DateTimeFormat("en-CA",{timeZone:"Asia/Shanghai",year:"numeric",month:"2-digit",day:"2-digit"}).format(new Date(created)),
    memory_hint:(explicit?"经营者要求归档此笔记。":"仅当原话里有值得长期保留的经营事实、事件或口径时整理；纯提问或请求跳过。")+
      "请用简体中文把经营者原话提炼成简短经营笔记。保留时间、来源、估算、假设等限定；后来的更正覆盖先前冲突部分，不推断因果。只有明确给出的日期可作事件时间。把「本周三」「上周末」等相对时间原样保留，禁止自行换算成公历日期或添加星期，即使知道消息时间。首行用 # 标题写具体事件名；正文用商家能看懂的简体中文，省略记录时间、内部链接、执行或格式说明。文件名 name 以 -"+generationKey.slice(0,10)+(review?"-review":"")+" 结尾，区分同店同名话题。"},true,signal,beforeSend);
  const path=result.metadata?.path;
  if (!path) {
    if (!explicit) return null;
    throw new ShopError(422,"未提炼出可保存的经营信息，请补充要记录的内容后重试。");
  }
  if (typeof path!=="string" || !/^daily\/\d{4}-\d{2}-\d{2}\/[^/\\]+\.md$/u.test(path)) throw new ShopError(502,"笔记返回的文件引用无效。");
  const [file, meta] = await Promise.all([
    job(shop, "load", { path, max_bytes: 90000 }, false, signal, beforeSend),
    job(shop, "frontmatter_read", { path }, false, signal, beforeSend),
  ]);
  const fm=z.object({session_id:z.string(),description:z.string().optional(),name:z.string().optional()}).safeParse(meta.metadata?.frontmatter);
  if (!fm.success || fm.data.session_id!=="note-"+generationKey || typeof file.answer!=="string") throw new ShopError(502,"无法确认笔记与本次来源的对应关系。");
  const body=file.answer.replace(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/u,"").trim();
  if (!body || body.length>30000) throw new ShopError(502,"经营笔记内容不可用。");
  const heading=body.match(/^#\s+(.+)/mu)?.[1];
  const title=(heading || fm.data.description || fm.data.name || "经营笔记").trim().slice(0,85);
  // 原话无依据的具体日期会污染下轮诊断。重试后仍有新增日期时，以可校对的原话保底。
  if (containsInventedDate(title+" "+body,sources)) {
    if (!review) return distillOperatingNote(shop,requestId,created,sources,explicit,beforeSend,signal,true);
    return {title:"经营笔记 · "+sources.at(-1)!.text.slice(0,35),path,
      body:"日期按经营者原话摘录。\n\n"+sources.map(
        /** 日期不能核实时只展示原话，保留更正顺序。 */
        (source: NoteSource, i: number): string => (i ? "补充或更正" : "初次记录") + "：" + source.text,
      ).join("\n\n")};
  }
  return {title,body,path};
}


/** 记录日期可以作为元数据独立展示，正文内的数值日期必须在商家来源里出现过。 */
export function containsInventedDate(body:string,sources:NoteSource[]) {
  const pattern=/\b(\d{4})[-/年](\d{1,2})[-/月](\d{1,2})(?:日)?|(?<![\d年-])(\d{1,2})月(\d{1,2})[日号]/gu;
  const dates=(text:string)=>Array.from(text.matchAll(pattern),m=>m[1]?Number(m[1])+"-"+Number(m[2])+"-"+Number(m[3]):Number(m[4])+"-"+Number(m[5]));
  const allowed=new Set(sources.flatMap(source=>dates(source.text)));
  return dates(body).some(date=>!allowed.has(date));
}

/** 返回检索到的上游引用，发布版本和门店归属由应用账本重新核对。 */
export async function searchReMe(shop:string,question:string,signal?:AbortSignal):Promise<string[]> {
  const value=await job(shop,"search",{query:question,limit:8},false,signal);
  return z.array(z.object({path:z.string()})).max(8).parse(value.metadata?.results || []).map(
    /** 只保留待核验的索引路径。 */
    (hit:{path:string}):string=>hit.path,
  );
}
