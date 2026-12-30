/**
 * B1 经营记录查询。快照仅提供按小时的点位访问、按日的反馈与入会及评价任务、
 * 按原始区间的填报。只统计完整落入查询窗口的资料，不按时长分摊或补零。
 */
import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import { beijingOffsetMs, businessWindow, formatDiagnosisWindow, type B1Window, type diagnosisWindows } from "@/domain/b1/evidence";
import { metricChanges } from "./dataset-schema";
import { result, shopQuery } from "./store-snapshot";

/** 用标准 UTC 端点和原值判断有效记录，零值有效。目录和取数共用同一约束。 */
const validMeasure = "starts_at_utc<ends_at_utc AND ends_at_utc<=? AND amount IS NOT NULL";

/** 与金额无关的经营者填报口径，按原始范围和单位区分同名指标。 */
const measureFields = "business_scope,measure,unit,data_quality,starts_at_utc,ends_at_utc";

/** 对比实际填报和工具默认时段，不把一笔整周填报按天折算。 */
function relation(start: string, end: string, window: B1Window): "完整落入" | "部分重叠" | "无重叠" {
  if (window.start >= window.end || end <= window.start || start >= window.end) return "无重叠";
  return start >= window.start && end <= window.end ? "完整落入" : "部分重叠";
}

/** 单笔记录可被发现的口径及区间，不包含金额和内部快照标识。 */
interface MeasureInterval {
  范围: string;
  指标: string;
  单位: string;
  来源: string;
  开始: string;
  结束: string;
  统计时段: string;
}

/** 同时提供可原样查询的端点和经营者实际统计时段，避免把排他终点误作计入的最后一天。 */
function measureInterval(row: Record<string, SQLOutputValue>): MeasureInterval {
  const range = { start: String(row.starts_at_utc), end: String(row.ends_at_utc) };
  return {
    范围: String(row.business_scope), 指标: String(row.measure), 单位: String(row.unit), 来源: String(row.data_quality),
    统计时段: formatDiagnosisWindow(range), ...businessWindow(range),
  };
}

/** 只在指定门店和统计截止内按最近结束时间翻页，使用只读快照行号打破同一时刻的排序并列。 */
export function* measureIntervals(
  db: DatabaseSync, id: string, asOf: string, windows: ReturnType<typeof diagnosisWindows>, offset: number, limit: number,
): Iterable<MeasureInterval & { 本期: ReturnType<typeof relation>; 对比期: ReturnType<typeof relation> }> {
  for (const row of shopQuery(db, "merchant_measures", id, measureFields,
    validMeasure + " ORDER BY ends_at_utc DESC,starts_at_utc DESC,rowid LIMIT ? OFFSET ?", [asOf, limit, offset])) {
    const start = String(row.starts_at_utc), end = String(row.ends_at_utc);
    yield { ...measureInterval(row), 本期: relation(start, end, windows.current), 对比期: relation(start, end, windows.previous) };
  }
}

/** 将查询端点向内收拢到北京时间整小时或零点，排除两端不完整的汇总。 */
export function completeBounds(window: B1Window, hours: 1 | 24): Pick<B1Window, "start" | "end"> | null {
  const step = hours * 3600_000;
  const start = Math.ceil((Date.parse(window.start) + beijingOffsetMs) / step) * step - beijingOffsetMs;
  const end = Math.floor((Date.parse(window.end) + beijingOffsetMs) / step) * step - beijingOffsetMs;
  return start < end ? { start: new Date(start).toISOString(), end: new Date(end).toISOString() } : null;
}

/** 把已对齐的 UTC 端点转换为快照使用的北京时间日期与小时联合键。 */
function localKey(value: string): [string, number] {
  const local = new Date(Date.parse(value) + beijingOffsetMs);
  return [local.toISOString().slice(0, 10), local.getUTCHours()];
}

/** 同一次读事务的单期结果。比较仅用可归属的数值，沿用原有单期回执结构。 */
interface PeriodRecords {
  status: Parameters<typeof result>[0];
  summary: string;
  limitations: string[];
  coverage: {
    查询时段: ReturnType<typeof businessWindow>;
    点位访问: ReturnType<typeof businessWindow> | null;
    按日汇总: ReturnType<typeof businessWindow> | null;
    门店: { 门店: string; 有记录: string[]; 经营者填报: string }[];
  };
  data: {
    经营者填报: (MeasureInterval & { 门店: string; 数值: number })[];
    点位访问: { 门店: string; 点位: string; 访问次数: number }[] | null;
    顾客反馈: { 门店: string; 类型: string; 数量: number }[] | null;
    会员: { 门店: string; 点位: string; 新会员卡: number; 选择每周: number }[] | null;
    评价任务: { 门店: string; 点位: string; 已开始: number; 已提交评价: number }[] | null;
  };
}

/** 逐店汇总能精确归属的记录，分别保留可查询区间和有记录的来源。 */
function periodRecords(
  db: DatabaseSync, shops: ReadonlyMap<string, string>, window: B1Window, asOf: string,
): PeriodRecords {
  const hourly = completeBounds(window, 1), daily = completeBounds(window, 24);
  const measures = [], visits = [], feedback = [], members = [], tasks = [], stores = [];
  const limitations = [
    "点位访问次数不是独立顾客人数。顾客反馈和评价草稿不等于平台公开评价。",
    "仅列出完整落入查询时段的填报，重叠填报不可累加。未记录不代表零。",
  ];
  const clippedHour = !hourly || hourly.start !== window.start || hourly.end !== window.end;
  const clippedDay = !daily || daily.start !== window.start || daily.end !== window.end;
  if (!hourly) limitations.push("查询区间未覆盖完整小时，无法判断有无点位访问。");
  else if (clippedHour) limitations.push("点位访问只计北京时间完整小时，不足一小时的边界未计入。");
  if (!daily) limitations.push("查询区间未覆盖完整的北京时间自然日，无法判断有无反馈、入会或评价任务。");
  else if (clippedDay) limitations.push("反馈、入会和评价任务按日汇总，未计入不完整的北京时间自然日。");
  const visitSummary: string[] = [];
  let observed = 0, otherPeriods = false;
  for (const [id, name] of shops) {
    const sources = new Set<string>();
    for (const row of shopQuery(db, "merchant_measures", id, measureFields + ",amount",
      validMeasure + " AND starts_at_utc>=? ORDER BY starts_at_utc,ends_at_utc", [window.end, window.start])) {
      sources.add("经营者填报");
      measures.push({ 门店: name, ...measureInterval(row), 数值: Number(row.amount) });
    }
    if (hourly) {
      let count = 0;
      for (const row of shopQuery(db, "entry_activity", id, "point_label,SUM(entry_visits) total",
        "(local_date,local_hour)>=(?,?) AND (local_date,local_hour)<(?,?) GROUP BY point_label",
        [...localKey(hourly.start), ...localKey(hourly.end)])) {
        sources.add("点位访问");
        count += Number(row.total);
        visits.push({ 门店: name, 点位: String(row.point_label), 访问次数: Number(row.total) });
      }
      if (sources.has("点位访问")) visitSummary.push(name + " " + count + " 次");
    }
    if (daily) {
      const dates = [localKey(daily.start)[0], localKey(daily.end)[0]];
      for (const row of shopQuery(db, "feedback_activity", id, "feedback_type,SUM(submissions) total",
        "local_date>=? AND local_date<? GROUP BY feedback_type", dates)) {
        sources.add("顾客反馈");
        feedback.push({ 门店: name, 类型: String(row.feedback_type), 数量: Number(row.total) });
      }
      for (const row of shopQuery(db, "member_activity", id,
        "point_label,SUM(new_member_cards) cards,SUM(reported_weekly_cards) weekly",
        "local_date>=? AND local_date<? GROUP BY point_label", dates)) {
        sources.add("会员");
        members.push({ 门店: name, 点位: String(row.point_label), 新会员卡: Number(row.cards), 选择每周: Number(row.weekly) });
      }
      for (const row of shopQuery(db, "task_activity", id,
        `point_label,SUM(tasks_started) started,
          SUM(CASE WHEN local_submit_date>=local_start_date AND local_submit_date<? THEN tasks_submitted ELSE 0 END) submitted`,
        "local_start_date>=? AND local_start_date<? GROUP BY point_label", [dates[1], ...dates])) {
        sources.add("评价任务");
        tasks.push({ 门店: name, 点位: String(row.point_label), 已开始: Number(row.started), 已提交评价: Number(row.submitted) });
      }
    }
    let coverage = "有完整落入的填报";
    if (!sources.has("经营者填报")) {
      coverage = "截止前未见有效填报";
      // 只核对其他记录是否存在及是否跨界，不读取窗口之外的金额。
      for (const row of shopQuery(db, "merchant_measures", id,
        "MAX(starts_at_utc<? AND ends_at_utc>?) overlap", validMeasure, [window.end, window.start, asOf])) {
        if (row.overlap === null) continue;
        otherPeriods = true;
        coverage = row.overlap && window.start < window.end ? "仅部分重叠" : "仅其他时段有填报";
      }
    }
    stores.push({ 门店: name, 有记录: [...sources], 经营者填报: coverage });
    if (sources.size) observed++;
  }
  const partial = observed < shops.size || (clippedHour && visits.length > 0)
    || (clippedDay && feedback.length + members.length + tasks.length > 0);
  let summary = !observed ? "该时段没有可核实的经营记录。" : partial ? "仅部分时段或门店有可统计的记录。" : "已读取该时段的经营记录。";
  if (hourly && visitSummary.length) {
    const range = clippedHour ? formatDiagnosisWindow(hourly) + "，" : "";
    const more = visitSummary.length > 4 ? "等 " + visitSummary.length + " 家门店" : "";
    summary += range + "点位访问为" + visitSummary.slice(0, 4).join("、") + more + "。";
    if (clippedHour) summary += "不足一小时的边界未计入。";
  }
  if (otherPeriods) limitations.push("门店概况可查实际填报区间，本次查询未扩大时段。");
  summary = "查询时段（北京时间）" + formatDiagnosisWindow(window) + "。" + summary;
  // 未覆盖一个完整统计单位时没有可查询的区间，与查询后得到空行集分开表示。
  return {
    status: !observed ? "unavailable" : partial ? "partial" : "ready", summary, limitations,
    data: { 经营者填报: measures, 点位访问: hourly && visits, 顾客反馈: daily && feedback, 会员: daily && members, 评价任务: daily && tasks },
    coverage: { 查询时段: businessWindow(window), 点位访问: hourly && businessWindow(hourly), 按日汇总: daily && businessWindow(daily), 门店: stores },
  };
}

/** 同口径一组观察，两期独立赋值；没有记录不折成零。 */
interface RecordPair {
  门店: string; 指标: string; 单位: string; 分组: string;
  上期: number | null; 本期: number | null;
  粒度: "点位访问" | "按日汇总" | "查询时段";
}

/** 对齐实际纳入的完整小时、自然日和整笔填报。只对可相加的匿名计数同时计算全店合计。 */
function collectPeriod(records: PeriodRecords, period: "上期" | "本期", pairs: Map<string, RecordPair>): void {
  const { data, coverage } = records;
  const filled = new Set<string>();
  /** 同一店、指标、单位和分组形成一个可比较的数值，重复的整笔填报无法确认应采用哪一笔。 */
  function add(shop: string, metric: string, unit: string, group: string, value: number, grain: RecordPair["粒度"] = "按日汇总"): void {
    const key = JSON.stringify([shop, metric, unit, group, grain]);
    const row = pairs.get(key) ?? { 门店: shop, 指标: metric, 单位: unit, 分组: group, 上期: null, 本期: null, 粒度: grain };
    if (grain === "查询时段") {
      row[period] = filled.has(key) ? null : value;
      filled.add(key);
    } else {
      row[period] = (row[period] ?? 0) + value;
      if (group !== "全店") add(shop, metric, unit, "全店", value, grain);
    }
    pairs.set(key, row);
  }
  for (const row of data.点位访问 ?? []) add(row.门店, "点位访问", "次", "点位 · " + row.点位, row.访问次数, "点位访问");
  for (const row of data.顾客反馈 ?? []) add(row.门店, "顾客反馈", "条", "类型 · " + row.类型, row.数量);
  for (const row of data.会员 ?? []) {
    add(row.门店, "新会员卡", "张", "点位 · " + row.点位, row.新会员卡);
    add(row.门店, "选择每周", "张", "点位 · " + row.点位, row.选择每周);
  }
  for (const row of data.评价任务 ?? []) {
    add(row.门店, "评价任务已开始", "次", "点位 · " + row.点位, row.已开始);
    add(row.门店, "已提交评价", "次", "点位 · " + row.点位, row.已提交评价);
  }
  for (const row of data.经营者填报) {
    if (row.开始 === coverage.查询时段.开始 && row.结束 === coverage.查询时段.结束) {
      add(row.门店, row.指标, row.单位, "填报 · " + row.范围 + " · " + row.来源, row.数值, "查询时段");
    }
  }
}

/** 单期保持原有结果，双期明确列出比较窗口、独立缺口和适用的变化率。 */
export function readBusinessRecords(
  db: DatabaseSync, shops: ReadonlyMap<string, string>, window: B1Window, asOf: string, previous?: B1Window,
): string {
  const now = periodRecords(db, shops, window, asOf);
  if (!previous) return result(now.status, now.summary, now.data, now.limitations, now.coverage);
  const prior = periodRecords(db, shops, previous, asOf);
  const pairs = new Map<string, RecordPair>();
  collectPeriod(prior, "上期", pairs);
  collectPeriod(now, "本期", pairs);
  const limits = new Set([...now.limitations, ...prior.limitations]);
  const changes = [];
  let matched = 0;
  const offset = Date.parse(window.start) - Date.parse(previous.start);
  for (const { 粒度, ...row } of pairs.values()) {
    const a = prior.coverage[粒度], b = now.coverage[粒度];
    const aligned = a && b && Date.parse(b.开始) - Date.parse(a.开始) === offset && Date.parse(b.结束) - Date.parse(a.结束) === offset;
    if (a && b && !aligned) limits.add("两期完整统计单位的边界未对齐，相关变化留空。");
    const { change, relativeChangePercent } = metricChanges(row.上期, aligned ? row.本期 : null);
    if (change !== null) matched++;
    changes.push({ ...row, 变化: change, 变化率百分数: relativeChangePercent });
  }
  limits.add("填报仅比较整笔覆盖相应窗口且范围、单位和来源一致的唯一值。各项按完整统计单位计算，缺期不补零，基数非正不计算变化率。");
  const complete = matched === pairs.size && matched > 0 && now.status === "ready" && prior.status === "ready";
  const status = now.status === "unavailable" && prior.status === "unavailable" ? "unavailable" : complete ? "ready" : "partial";
  const summary = "对比期（北京时间）" + formatDiagnosisWindow(previous) + "。" + now.summary + "可比较 " + matched + " 项。";
  return result(status, summary, { ...now.data, 同期变化: changes }, [...limits], { ...now.coverage, 对比期: prior.coverage });
}
