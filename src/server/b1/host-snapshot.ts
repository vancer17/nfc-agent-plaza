/** QwenPaw 单店数据源，只导出经营口径、按时段聚合的事件和经营者确认的补数。 */
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { chmodSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { resolveShopLocation } from "../../domain/b1/shop-location";
import { pinToWgs84 } from "../../domain/shop-map";
import type { ShopConfig } from "../../domain/shops";

const APPLICATION_ID = 0x42315348;

const metricGuide: readonly [string, string][] = [
  ["store_profile", "当前登记的门店名称、业态、公开地址和营业时间。registered_address 始终保留登记地址。merchant_confirmed_location 记录经营者确认的入口或位置描述，其中经纬度采用 WGS84。本表不含商圈 POI、竞品、路网或经过人数。当前会话另行取得的地图调查可核对周边和步行可达性；地图数据不能计量实际进店客流。"],
  ["entry_activity", "北京时间按日、小时、入口点位汇总的匿名入口访问记录数。同一访问号去重；一次入口打开可来自碰卡、扫码或链接。不能据此确定独立人数、物理客流或成交。"],
  ["feedback_activity", "按反馈提交的北京时间日期及点位汇总已提交记录。低分是店内反馈，高分是确认评价草稿。没有平台发表、平台评分或顾客总体满意度观测。"],
  ["member_activity", "按首次入会的北京时间日期和点位汇总匿名会员卡张数；reported_weekly_cards 是选择过“每周”这一频次选项的会员卡张数，单位为张；0 张表示没有人选择该选项。所有会员每周的到访次数及实际复访次数均未知。"],
  ["task_activity", "按任务开始日、入口和来源汇总主动启动的评价任务及其中已提交的任务。任务开始前的访问和开始记录缺失的历史反馈不计入此漏斗。"],
  ["merchant_measures", "经营者按范围填报的同期数值，日期为 UTC 的左闭右开窗口。区分商家估算与按记录填报。不同比较批次可能覆盖同一日期，不得跨批次累加。没有记录代表未提供。没有自动接入 POS、真实客流、完整营业额或毛利。"],
  ["photo_inventory", "本表只登记门店相册分类、张数与拍摄日期。经营者在会话中另行提交的现场照片及其图像核对结果仅属于该会话；相册张数不能说明装修或布局。"],
  ["coverage", "来源表是否存在及本店记录数。无法核实任何一天的全时段采集或营业状态。出现事件只能记为“有记录的日期”；无事件日期的门店客流、营业额及营业状态均未知。"],
];

const tables = {
  store_profile: "shop_id TEXT PRIMARY KEY, shop_name TEXT, category TEXT, registered_address TEXT, merchant_confirmed_location TEXT, confirmed_latitude REAL, confirmed_longitude REAL, business_hours TEXT, refreshed_at_utc TEXT",
  entry_activity: "local_date TEXT, local_hour INTEGER, point_label TEXT, entry_visits INTEGER",
  feedback_activity: "local_date TEXT, point_label TEXT, score INTEGER, feedback_type TEXT, submissions INTEGER",
  member_activity: "local_date TEXT, point_label TEXT, new_member_cards INTEGER, reported_weekly_cards INTEGER",
  task_activity: "local_start_date TEXT, point_label TEXT, entry_origin TEXT, tasks_started INTEGER, tasks_submitted INTEGER",
  merchant_measures: "comparison_window TEXT, period TEXT, starts_at_utc TEXT, ends_at_utc TEXT, business_scope TEXT, measure TEXT, amount REAL, unit TEXT, data_quality TEXT",
  photo_inventory: "category TEXT, taken_on TEXT, photos INTEGER",
  coverage: "source_name TEXT, available INTEGER, observation_count INTEGER, observation_note TEXT",
  metric_definitions: "table_name TEXT, business_definition TEXT",
} as const;

type Table = keyof typeof tables;
type Row = Record<string, SQLInputValue>;

function insertRows(db: DatabaseSync, table: Table, columns: readonly string[], rows: readonly Row[]): void {
  const sql = db.prepare(`INSERT INTO ${table} (${columns.join(",")}) VALUES (${columns.map(() => "?").join(",")})`);
  for (const row of rows) sql.run(...columns.map(column => row[column] ?? null));
}

/** 整个导出读取同一业务库快照，并用一个事务刷新专用库，正在读取的会话看不到半成品。 */
export function refreshShopSnapshot(sourceFile: string, targetFile: string, shopId: string): void {
  if (resolve(sourceFile) === resolve(targetFile)) throw new Error("分析数据源必须与业务库分开。");
  mkdirSync(dirname(targetFile), { recursive: true, mode: 0o700 });
  const source = new DatabaseSync(sourceFile, { readOnly: true });
  let target: DatabaseSync | undefined;
  try {
    target = new DatabaseSync(targetFile);
    target.exec("PRAGMA busy_timeout=5000; BEGIN IMMEDIATE");
    source.exec("PRAGMA query_only=ON; PRAGMA busy_timeout=5000; BEGIN");
    const row = source.prepare("SELECT config FROM shops WHERE id=? AND owner IS NOT NULL").get(shopId);
    if (!row) throw new Error("单店分析数据源没有对应的门店。");
    const shop = JSON.parse(String(row.config)) as ShopConfig;
    const names = new Set(source.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(t => String(t.name)));
    const marker = Number(target.prepare("PRAGMA application_id").get()?.application_id);
    const populated = target.prepare("SELECT 1 FROM sqlite_master WHERE type='table' LIMIT 1").get();
    if (populated && marker !== APPLICATION_ID) throw new Error("目标路径包含其他数据库。");
    chmodSync(targetFile, 0o600);
    target.exec(`PRAGMA application_id=${APPLICATION_ID}`);
    for (const [table, fields] of Object.entries(tables)) target.exec(`CREATE TABLE IF NOT EXISTS ${table} (${fields})`);
    const previous = target.prepare("SELECT shop_id FROM store_profile LIMIT 1").get();
    if (previous && previous.shop_id !== shopId) throw new Error("分析数据文件已绑定其他门店。");
    for (const table of Object.keys(tables)) target.exec(`DELETE FROM ${table}`);
    const addCoverage = target.prepare("INSERT INTO coverage VALUES (?,?,?,?)");
    function aggregate(table: Table, required: string[], columns: string[], sql: string, countColumn: string, note: string): void {
      const available = required.every(name => names.has(name));
      const rows = available ? source.prepare(sql).all(shopId) : [];
      insertRows(target!, table, columns, rows);
      addCoverage.run(table, Number(available), rows.reduce((n,x) => n + Number(x[countColumn]), 0), note);
    }
    aggregate("entry_activity", ["store_visits"], ["local_date","local_hour","point_label","entry_visits"], `
      SELECT date(opened,'+8 hours') local_date, CAST(strftime('%H',opened,'+8 hours') AS INTEGER) local_hour,
             point point_label, COUNT(*) entry_visits FROM store_visits WHERE shop=? GROUP BY 1,2,3`, "entry_visits", "开始持续采集的时间未登记，观测单位为访问次。");
    aggregate("feedback_activity", ["store_feedback","store_visits"], ["local_date","point_label","score","feedback_type","submissions"], `
      SELECT date(json_extract(f.payload,'$.submitted'),'+8 hours') local_date, v.point point_label,
        CAST(json_extract(f.payload,'$.score') AS INTEGER) score,
        CASE WHEN json_extract(f.payload,'$.score')<3 THEN '低分内部反馈' ELSE '已确认的评价草稿' END feedback_type,
        COUNT(*) submissions FROM store_feedback f JOIN store_visits v ON f.visit=v.id AND f.shop=v.shop
        WHERE f.shop=? GROUP BY 1,2,3,4`, "submissions", "不包含反馈正文和访问身份。");
    aggregate("member_activity", ["a3_members"], ["local_date","point_label","new_member_cards","reported_weekly_cards"], `
      SELECT date(joined_at,'+8 hours') local_date, first_point_label point_label, COUNT(*) new_member_cards,
        SUM(CASE WHEN json_extract(first_answers,'$.frequency.id')='weekly' THEN 1 ELSE 0 END) reported_weekly_cards
        FROM a3_members WHERE shop_id=? GROUP BY 1,2`, "new_member_cards", "只统计首次入会。reported_weekly_cards 的单位是卡张数，个人到访次数未知。");
    const since = names.has("a1_task_coverage") ? source.prepare("SELECT since FROM a1_task_coverage WHERE version=1").get()?.since : null;
    aggregate("task_activity", ["a1_task_starts","store_visits","store_feedback"], ["local_start_date","point_label","entry_origin","tasks_started","tasks_submitted"], `
      SELECT date(t.started,'+8 hours') local_start_date,v.point point_label,t.origin entry_origin,COUNT(*) tasks_started,
        COUNT(f.visit) tasks_submitted FROM a1_task_starts t JOIN store_visits v ON v.id=t.visit AND v.shop=t.shop
        LEFT JOIN store_feedback f ON f.visit=t.visit AND f.shop=t.shop WHERE t.shop=? GROUP BY 1,2,3`,
      "tasks_started", since ? "任务覆盖自 "+String(since)+" 起（UTC）。" : "覆盖起点未登记。");
    const measures = target.prepare("INSERT INTO merchant_measures VALUES (?,?,?,?,?,?,?,?,?)");
    const sourceRows = names.has("b1_inputs") ? source.prepare("SELECT kind,window,payload FROM b1_inputs WHERE shop=? AND payload!='null'").all(shopId) : [];
    let location: {label: string; latitude?: number; longitude?: number} | null = null;
    let count = 0;
    const labels = { cash: [["销售收款（退款前）","元"],["已支付退款","元"],["其他现金流入","元"],["其他付款（不含退款）","元"]],
      staffing: [["已完成订单","单"],["前厅实际投入工时","小时"]] };
    for (const item of sourceRows) {
      if (item.kind === "location") { location = JSON.parse(String(item.payload)); continue; }
      if (item.kind !== "cash" && item.kind !== "staffing") continue;
      const data = JSON.parse(String(item.payload)) as {previous:number[];current:number[];scope:string;estimated:boolean};
      const bounds = String(item.window).split("/");
      for (const [index,period] of (["previous","current"] as const).entries()) {
        for (const [i,[label,unit]] of labels[item.kind].entries()) {
          measures.run(item.window, period, bounds[index*2], bounds[index*2+1], data.scope, label, data[period][i], unit, data.estimated?"商家估算":"按记录填报");
          count++;
        }
      }
    }
    if (names.has("b1_chat_measures")) {
      const superseded = target.prepare("DELETE FROM merchant_measures WHERE comparison_window=? AND period=? AND business_scope=? AND measure=?");
      const entries = source.prepare("SELECT * FROM b1_chat_measures WHERE shop=?").all(shopId);
      for (const row of entries) {
        count -= Number(superseded.run(row.window,row.period,row.scope,row.label).changes);
        measures.run(row.window,row.period,row.start,row.end,row.scope,row.label,row.amount,row.unit,row.quality);
        count++;
      }
    }
    addCoverage.run("merchant_measures", Number(names.has("b1_inputs") || names.has("b1_chat_measures")), count, "统计本库已保存的经营补数项。空表表示未上传或确认。");
    const profile = shop.merchant;
    const resolved = resolveShopLocation(shop, undefined, location ?? undefined);
    const center = resolved.source === "shop" && profile.mapPin ? pinToWgs84(profile.mapPin) : resolved.center;
    target.prepare("INSERT INTO store_profile VALUES (?,?,?,?,?,?,?,?,?)").run(shopId,profile.name,profile.categoryLabel,profile.address||null,
      resolved.source === 'shop' || resolved.source === 'private' ? resolved.label : null,center?.lat??null,center?.lng??null,profile.businessHours||null,new Date().toISOString());
    const photos = target.prepare("INSERT INTO photo_inventory SELECT json_extract(value,'$.category'),NULLIF(json_extract(value,'$.takenOn'),''),COUNT(*) FROM json_each(?) GROUP BY 1,2");
    photos.run(JSON.stringify(shop.photos.map(({category,takenOn}) => ({category,takenOn}))));
    const guide = target.prepare("INSERT INTO metric_definitions VALUES (?,?)");
    for (const [name,definition] of metricGuide) guide.run(name,definition);
    target.exec("COMMIT");
  } finally {
    target?.close();
    source.close();
  }
}
