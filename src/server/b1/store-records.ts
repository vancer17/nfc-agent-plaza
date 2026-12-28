/**
 * B1 经营记录查询。快照仅提供按小时的点位访问、按日的反馈与入会及评价任务、
 * 按原始区间的填报。只统计完整落入查询窗口的资料，不按时长分摊或补零。
 */
import type { DatabaseSync } from "node:sqlite";
import { beijingOffsetMs, formatDiagnosisWindow, type B1Window } from "@/domain/b1/evidence";
import { result, shopQuery } from "./store-snapshot";

/** 对外回执用 UTC 精确标明可统计的左闭右开区间，空值表示没有完整的汇总单位。 */
interface Bounds {
  开始: string;
  结束: string;
}

/** 将查询端点向内收拢到北京时间整小时或零点，排除两端不完整的汇总。 */
function completeBounds(window: B1Window, hours: 1 | 24): Bounds | null {
  const step = hours * 3600_000;
  const start = Math.ceil((Date.parse(window.start) + beijingOffsetMs) / step) * step - beijingOffsetMs;
  const end = Math.floor((Date.parse(window.end) + beijingOffsetMs) / step) * step - beijingOffsetMs;
  return start < end ? { 开始: new Date(start).toISOString(), 结束: new Date(end).toISOString() } : null;
}

/** 把已对齐的 UTC 端点转换为快照使用的北京时间日期与小时联合键。 */
function localKey(value: string): [string, number] {
  const local = new Date(Date.parse(value) + beijingOffsetMs);
  return [local.toISOString().slice(0, 10), local.getUTCHours()];
}

/** 逐店汇总能精确归属的记录，分别保留可查询区间和有记录的来源。 */
export function readBusinessRecords(
  db: DatabaseSync, shops: ReadonlyMap<string, string>, window: B1Window,
): string {
  const hourly = completeBounds(window, 1), daily = completeBounds(window, 24);
  const measures = [], visits = [], feedback = [], members = [], tasks = [], stores = [];
  const limitations = [
    "点位访问次数不是独立顾客人数。顾客反馈和评价草稿不等于平台公开评价。",
    "仅列出完整落入查询时段的填报，重叠填报不可累加。未记录不代表零。",
  ];
  const clippedHour = !hourly || hourly.开始 !== window.start || hourly.结束 !== window.end;
  const clippedDay = !daily || daily.开始 !== window.start || daily.结束 !== window.end;
  // 存量快照首次刷新之前缺少提交日，不能把后续提交计入历史窗口。全部完成升级后可移除此判断。
  const datedTasks = db.prepare("SELECT 1 FROM pragma_table_info('task_activity') WHERE name='local_submit_date'").get();
  if (clippedHour) limitations.push("点位访问只能按北京时间完整小时统计，不足一小时的边界未计入。");
  if (clippedDay) limitations.push("反馈、会员和评价任务只有按日汇总，未计入不完整的北京时间自然日。");
  const visitSummary: string[] = [];
  let observed = 0;
  for (const [id, name] of shops) {
    const sources = new Set<string>();
    for (const row of shopQuery(db, "merchant_measures", id,
      "business_scope,measure,amount,unit,data_quality,starts_at_utc,ends_at_utc",
      "starts_at_utc>=? AND ends_at_utc<=? AND starts_at_utc<ends_at_utc ORDER BY starts_at_utc,ends_at_utc",
      [window.start, window.end])) {
      sources.add("经营者填报");
      measures.push({
        门店: name, 范围: row.business_scope, 指标: row.measure, 数值: row.amount, 单位: row.unit,
        来源: row.data_quality, 开始: row.starts_at_utc, 结束: row.ends_at_utc,
      });
    }
    if (hourly) {
      let count = 0;
      for (const row of shopQuery(db, "entry_activity", id, "point_label,SUM(entry_visits) total",
        "(local_date,local_hour)>=(?,?) AND (local_date,local_hour)<(?,?) GROUP BY point_label",
        [...localKey(hourly.开始), ...localKey(hourly.结束)])) {
        sources.add("点位访问");
        count += Number(row.total);
        visits.push({ 门店: name, 点位: row.point_label, 访问次数: row.total });
      }
      if (sources.has("点位访问")) visitSummary.push(name + " " + count + " 次");
    }
    if (daily) {
      const dates = [localKey(daily.开始)[0], localKey(daily.结束)[0]];
      for (const row of shopQuery(db, "feedback_activity", id, "feedback_type,SUM(submissions) total",
        "local_date>=? AND local_date<? GROUP BY feedback_type", dates)) {
        sources.add("顾客反馈");
        feedback.push({ 门店: name, 类型: row.feedback_type, 数量: row.total });
      }
      for (const row of shopQuery(db, "member_activity", id,
        "point_label,SUM(new_member_cards) cards,SUM(reported_weekly_cards) weekly",
        "local_date>=? AND local_date<? GROUP BY point_label", dates)) {
        sources.add("会员");
        members.push({ 门店: name, 点位: row.point_label, 新会员卡: row.cards, 选择每周: row.weekly });
      }
      const submitted = datedTasks
        ? "SUM(CASE WHEN local_submit_date>=local_start_date AND local_submit_date<? THEN tasks_submitted ELSE 0 END)"
        : "NULL";
      for (const row of shopQuery(db, "task_activity", id,
        "point_label,SUM(tasks_started) started," + submitted + " submitted",
        "local_start_date>=? AND local_start_date<? GROUP BY point_label", datedTasks ? [dates[1], ...dates] : dates)) {
        sources.add("评价任务");
        tasks.push({ 门店: name, 点位: row.point_label, 已开始: row.started, 已提交评价: row.submitted });
      }
    }
    stores.push({ 门店: name, 有记录: [...sources] });
    if (sources.size) observed++;
  }
  const undated = !datedTasks && tasks.length > 0;
  if (undated) limitations.push("旧快照缺少评价提交日期，仅可核对启动数，请刷新快照后再查提交数。");
  const partial = undated || observed < shops.size || (clippedHour && visits.length > 0)
    || (clippedDay && feedback.length + members.length + tasks.length > 0);
  let summary = !observed ? "该时段没有可核实的经营记录。" : partial ? "仅部分时段或门店有可统计的记录。" : "已读取该时段的经营记录。";
  if (hourly && visitSummary.length) {
    const range = formatDiagnosisWindow({ start: hourly.开始, end: hourly.结束 });
    const more = visitSummary.length > 4 ? "等 " + visitSummary.length + " 家门店" : "";
    summary += range + "，点位访问为" + visitSummary.slice(0, 4).join("、") + more + "。";
    if (clippedHour) summary += "不足一小时的边界未计入。";
  }
  return result(!observed ? "unavailable" : partial ? "partial" : "ready", summary,
    { 经营者填报: measures, 点位访问: visits, 顾客反馈: feedback, 会员: members, 评价任务: tasks }, limitations,
    { 查询时段: { 开始: window.start, 结束: window.end }, 点位访问: hourly, 按日汇总: daily, 门店: stores },
  );
}
