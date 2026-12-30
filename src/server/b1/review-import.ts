/** 评价表的列映射、门店筛选及按渠道编号去重。原文主题交由经营诊断技能处理。 */
import "server-only";
import { createHash } from "node:crypto";
import { businessTimestamp } from "@/domain/b1/evidence";
import type { ReviewEvidence, ReviewRecord } from "@/domain/b1/reviews";
import type { SheetCell } from "@/domain/b1/workbook";
import { ShopError } from "@/server/shops/http";

type Row = Record<string, SheetCell>;
const columns = {
  text: ["评价内容","评论内容","评价正文","评价原文","顾客评价","评价","评论","内容","正文","rate_text","review_text","review","content","text"],
  source: ["评价来源","来源平台","平台名称","平台","渠道","来源","source","platform","channel"],
  url: ["原评价链接","评价链接","原评链接","笔记链接","review_url","url"],
  id: ["平台评价id","评价id","评论id","评价编号","评论编号","评价单号","rate_id","review_id","comment_id"],
  date: ["评价日期","评价时间","评论日期","评论时间","发表时间","发布时间","日期","时间","date","review_date","create_time","time"],
  stars: ["评价星级","评价评分","评价分数","评分","星级","打分","stars","rate_score","rating","score"],
  shop: ["门店名称","店铺名称","商户名称","商家名称","店名","门店","店铺","shop_name","store_name"],
  shopId: ["平台门店id","门店id","店铺id","门店编号","店铺编号","shop_id","poi_id","store_id"],
  b1Shop: ["b1门店id","b1店铺id","b1_shop_id"],
  type: ["记录类型","评价类型","反馈类型","状态","发布状态","type","status"],
} as const;
const normalized = (value: string) => value.normalize("NFKC").trim().toLowerCase().replace(/\s+/g,"");
const fieldKey = (value: string) => normalized(value).replace(/[_-]/g,"");
const hash = (v: string) => createHash("sha256").update(v).digest("hex").slice(0,18);

function identify(headers: string[]) {
  const keys: Partial<Record<keyof typeof columns,string>> = {};
  for (const [field,aliases] of Object.entries(columns)) {
    const matches = aliases.map(alias => headers.find(h=>fieldKey(h)===fieldKey(alias))).filter(Boolean);
    if (matches.length) keys[field as keyof typeof columns] = matches[0];
  }
  if (!keys.text && !keys.stars) throw new ShopError(422,"找不到逐条评价。请将原文列命名为「评价内容」，只有逐条星级的表格可使用「评分」列。");
  const aggregateHeaders = ["评价人数","评价数","评价总数","评价数量","评论数","评论总数","条数","好评率","好评数","差评数","rating_count","review_count","total_reviews","business_rating"];
  if (!keys.text && !keys.id && aggregateHeaders.some(alias=>headers.some(h=>fieldKey(h)===fieldKey(alias)))) {
    throw new ShopError(422,"该表包含门店评价汇总指标。请导入一行一条的顾客评价，逐条星级应与平台汇总评分分开。");
  }
  return keys;
}
function boundedId(value: SheetCell | undefined, line: number): string {
  if (typeof value === "number" && !Number.isSafeInteger(value)) {
    throw new ShopError(422,"第 "+line+" 行的编号可能已被 Excel 舍入。请将编号按文本重新导出。");
  }
  const text=String(value ?? "").trim();
  if (text.length>180) throw new ShopError(422,"第 "+line+" 行的编号过长，请检查列名。");
  return text;
}
function rating(value: SheetCell | undefined): number | null {
  const raw = String(value ?? "").normalize("NFKC").trim();
  const match = raw.match(/^([1-5](?:\.\d+)?)(?:\s*(?:星|分|\/\s*5))?$/);
  return match && Number(match[1])<=5 ? Number(match[1]) : null;
}
/** 带时区的评价按实际时刻归入经营日期，纯日期保留原日历日。 */
function day(value: SheetCell | undefined): string | null {
  const raw = String(value ?? "").trim();
  if (!raw) return null;
  let timestamp: number | undefined;
  if (/^\d{10}(\d{3})?$/.test(raw)) timestamp = Number(raw) * (raw.length===10 ? 1000 : 1);
  else if (/^\d{4}-\d\d-\d\dT.*(Z|[+-]\d\d:\d\d)$/i.test(raw)) timestamp = Date.parse(raw);
  if (timestamp !== undefined) return Number.isFinite(timestamp) ? businessTimestamp(timestamp).slice(0, 10) : null;
  const parts=raw.match(/^(\d{4})[-/.年](\d{1,2})[-/.月](\d{1,2})(?:日)?(?:$|[ T]\d{1,2}:\d{2}(?::\d{2})?$)/);
  if (!parts) return null;
  const date=[parts[1],parts[2].padStart(2,"0"),parts[3].padStart(2,"0")].join("-");
  const check=new Date(date+"T00:00:00Z");
  return Number.isFinite(+check) && check.toISOString().slice(0,10)===date ? date : null;
}

function channel(source: string,type: string): ReviewRecord["channel"] {
  if (/店内|店主反馈|内部反馈|自有反馈|线下反馈|回访问卷/.test(source+" "+type)) return "店内反馈";
  return /大众点评|美团|抖音|小红书|高德|腾讯地图|百度地图|饿了么|携程|口碑平台|Google|Yelp/i.test(source) ? "平台评价" : "商家导入";
}
function mergeRecord(previous: ReviewRecord, record: ReviewRecord, line: number) {
  if ((previous.text && record.text && previous.text!==record.text) ||
    (previous.date && record.date && previous.date!==record.date) ||
    (previous.stars!==null && record.stars!==null && previous.stars!==record.stars) ||
    previous.channel!==record.channel) {
    throw new ShopError(422,"第 "+line+" 行与本表同一来源、同一评价编号的资料冲突。请保留该评价的一条最终记录。");
  }
  previous.text ||= record.text;
  previous.date ??= record.date;
  previous.stars ??= record.stars;
}

/** 原评标识只传给明确执行导入的工作台，不进入诊断上下文。 */
export interface ReviewRowSource {
  id: string; externalStore: string; url: string; line: number; rawScore: string;
}
type Summary = Pick<ReviewEvidence, "total" | "written" | "dated" | "start" | "end" | "duplicates" | "otherStore" |
  "omitted" | "draft" | "anonymousRows" | "sources" | "additionalSources" | "namedStore">;

/** 将逐条原始评价归一、排除草稿并按来源去重。仅附件模式不匹配门店资料，只在表内按门店标识区分记录。 */
export function normalizeReviewRows(rows: Row[], shop: string, shopName: string | null,
  onSource?: (record: ReviewRecord, source: ReviewRowSource) => void): { records: ReviewRecord[]; summary: Summary } {
  if (!rows.length) throw new ShopError(422, "工作表中没有逐条评价。");
  const keys=identify(Object.keys(rows[0]));
  const fingerprint=hash(JSON.stringify(rows));
  /** 按已识别列提取原始值，编号仍需做类型和精度校验。 */
  const value = (row: Row, field: keyof typeof columns): SheetCell | undefined => row[keys[field] ?? ""];
  /** 仅去除首尾空白，原话正文与平台编号不做分词。 */
  const text = (row: Row, field: keyof typeof columns): string => String(value(row, field) ?? "").trim();
  const records=new Map<string,ReviewRecord>();
  let duplicates=0,otherStore=0,omitted=0,draft=0;
  const namedStore = rows.some(
    /** 部分记录已有门店标记时，常规单店导入排除无法确认归属的行。 */
    (row: Row): boolean => Boolean(text(row, "shop") || text(row, "b1Shop")),
  );
  const platformStores=new Map<string,Set<string>>();
  for (const [index,row] of rows.entries()) {
    const rowShop=text(row,"shop"),b1Shop=text(row,"b1Shop");
    if (shopName !== null && ((b1Shop && b1Shop!==shop) || (rowShop && normalized(rowShop)!==normalized(shopName)) || (namedStore && !b1Shop && !rowShop))) {
      otherStore++;continue;
    }
    const source=text(row,"source") || "未注明来源";
    if (source.length>80) throw new ShopError(422,"第 "+(index+2)+" 行的来源过长，请检查列名。");
    const sourceKey=normalized(source);
    const externalStore=boundedId(value(row,"shopId"),index+2);
    if (externalStore) {
      const ids=platformStores.get(sourceKey) ?? new Set<string>();
      ids.add(externalStore);platformStores.set(sourceKey,ids);
      if (ids.size>1) throw new ShopError(422,"当前来源含多个平台门店编号，请按具体分店筛选后再导入。");
    }
    const type=text(row,"type");
    if (/草稿|待发表|未发表|待发布|未发布|draft|unpublished/i.test(type)) {draft++;continue;}
    const original=text(row,"text"),stars=rating(value(row,"stars"));
    if (!original && stars===null) {omitted++;continue;}
    const id=boundedId(value(row,"id"),index+2);
    const partition = shopName === null ? [fingerprint, b1Shop, normalized(rowShop)] : shop;
    const ref=id ? "P-"+hash(JSON.stringify([partition,sourceKey==="未注明来源"?fingerprint:sourceKey,id]))
      : "F-"+hash(JSON.stringify([partition,fingerprint,index]));
    const record: ReviewRecord={ref,source,channel:channel(source,type),date:day(value(row,"date")),stars,text:original,hasPlatformId:!!id};
    onSource?.(record, { id, externalStore, url: text(row,"url"), line: index + 2, rawScore: text(row,"stars") });
    const previous=records.get(ref);
    if (previous) {duplicates++; mergeRecord(previous,record,index+2);}
    else records.set(ref,record);
  }
  if (!records.size) throw new ShopError(422,otherStore ? "当前评价表没有可归属「"+shopName+"」的有效评价，请核对门店名称或导出本店记录。"
    : "表内没有可分析的逐条评价或星级。请提供已发表评价或店内实际反馈，并核对「评价内容」「评分」列。");
  const result=[...records.values()];
  const sourceCounts=new Map<string,number>();
  let written = 0, anonymousRows = 0;
  const dates: string[] = [];
  for (const row of result) {
    sourceCounts.set(row.source, (sourceCounts.get(row.source) ?? 0) + 1);
    if (row.date) dates.push(row.date);
    if (row.text) written++;
    if (!row.hasPlatformId) anonymousRows++;
  }
  dates.sort();
  const counts: Summary["sources"] = [];
  for (const [name, count] of sourceCounts) counts.push({ name, count });
  counts.sort(
    /** 高频来源优先，相同数量按名称稳定排序。 */
    (a: Summary["sources"][number], b: Summary["sources"][number]): number => b.count - a.count || a.name.localeCompare(b.name),
  );
  const summary: Summary = {
    total:result.length,written,dated:dates.length,start:dates[0]??null,end:dates.at(-1)??null,
    duplicates,otherStore,omitted,draft,anonymousRows,
    sources:counts.slice(0,16),additionalSources:Math.max(0,counts.length-16),namedStore,
  };
  return {records:result,summary};
}
