/** QwenPaw 单店数据源，只导出经营口径、按时段聚合的事件和经营者确认的补数。 */
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { chmodSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { scanTraffic, trafficSnapshotWindow, type TrafficBucket, type TrafficScope } from "./traffic";
import { beijingOffsetMs } from "../../domain/b1/evidence";
import { trafficNote } from "../../domain/b1/traffic";
import { resolveShopLocation } from "../../domain/b1/shop-location";
import { pinToWgs84 } from "../../domain/shop-map";
import type { ShopConfig } from "../../domain/shops";

const APPLICATION_ID = 0x42315348;

const metricGuide: readonly [string, string][] = [
  ["store_profile", "当前登记的门店名称、业态、公开地址和营业时间。registered_address 始终保留登记地址。merchant_confirmed_location 记录经营者确认的入口或位置描述，其中经纬度采用 WGS84。本表不含商圈 POI、竞品、路网或经过人数。当前会话另行取得的地图调查可核对周边和步行可达性；地图数据不能计量实际进店客流。"],
  ["entry_activity", "北京时间按日、小时、点位汇总的匿名点位访问次数。同一访问号去重；一次入口打开可来自碰卡、扫码或链接。不能据此确定独立人数、物理客流或成交。"],
  ["zone_occupancy_5m", trafficNote+"按 camera_id、revision 和 zone_id 区分区域。面向经营者使用 camera_name 和 zone_label。累计人分钟为人秒和除以 60，平均人数为人秒和除以有效秒和，有人率为有人秒和除以有效秒和。valid_seconds 为零时人数未知。已过期的区间缺行代表未采集。"],
  ["entrance_flow_5m", "以 camera_name 显示机位。每个机位每五分钟双向过线人次。uncertain 是方向未确认的事件数，不作客流人次。若有未确认事件且没有已确认进出，不得判断进出人数。存在未确认事件时不作趋势比较。仅可比较同机位同修订、两期同时段都有完整有效观测的区间。"+trafficNote],
  ["feedback_activity", "按反馈提交的北京时间日期及点位汇总已提交记录。按顾客原文和已确认的整理稿区分店内反馈。没有平台发表、平台评分或顾客总体满意度观测。"],
  ["member_activity", "按首次入会的北京时间日期和点位汇总匿名会员卡张数；reported_weekly_cards 是选择过“每周”这一频次选项的会员卡张数，单位为张；0 张表示没有人选择该选项。所有会员每周的到访次数及实际复访次数均未知。"],
  ["task_activity", "按北京时间任务开始日、入口、来源和提交日汇总。已开始按 local_start_date 筛选，已提交只计其中 local_submit_date 在统计截止日之前的任务。未提交的任务没有提交日。"],
  ["merchant_measures", "经营者按范围填报的同期数值，日期为 UTC 的左闭右开窗口。区分商家估算与按记录填报。不同比较批次可能覆盖同一日期，不得跨批次累加。没有记录代表未提供。没有自动接入 POS、真实客流、完整营业额或毛利。"],
  ["photo_inventory", "本表只登记门店相册分类、张数与拍摄日期。经营者在会话中另行提交的现场照片及其图像核对结果仅属于该会话；相册张数不能说明装修或布局。"],
  ["coverage", "来源表是否存在及本店记录数。无法核实任何一天的全时段采集或营业状态。出现事件只能记为“有记录的日期”；无事件日期的门店客流、营业额及营业状态均未知。"],
];

export const tables = {
  store_profile: "shop_id TEXT PRIMARY KEY, shop_name TEXT, category TEXT, registered_address TEXT, merchant_confirmed_location TEXT, confirmed_latitude REAL, confirmed_longitude REAL, business_hours TEXT, refreshed_at_utc TEXT",
  entry_activity: "local_date TEXT, local_hour INTEGER, point_label TEXT, entry_visits INTEGER",
  zone_occupancy_5m: "start_utc TEXT, local_date TEXT, local_hour INTEGER, camera_id TEXT, revision INTEGER, quality TEXT, valid_seconds REAL, zone_id TEXT, zone_label TEXT, person_seconds REAL, occupied_seconds REAL, empty_seconds REAL, unknown_seconds REAL, camera_name TEXT",
  entrance_flow_5m: "start_utc TEXT, local_date TEXT, local_hour INTEGER, camera_id TEXT, revision INTEGER, quality TEXT, valid_seconds REAL, entries INTEGER, exits INTEGER, uncertain INTEGER, camera_name TEXT",
  feedback_activity: "local_date TEXT, point_label TEXT, score INTEGER, feedback_type TEXT, submissions INTEGER",
  member_activity: "local_date TEXT, point_label TEXT, new_member_cards INTEGER, reported_weekly_cards INTEGER",
  /** 保留匿名的提交日，用于排除历史统计截止之后才完成的评价。 */
  task_activity: "local_start_date TEXT, point_label TEXT, entry_origin TEXT, tasks_started INTEGER, tasks_submitted INTEGER, local_submit_date TEXT",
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

/** 按生成时刻和本店标定导出快照范围内的观测。读取失败时撤回部分记录并保留不可用原因。 */
function exportTraffic(source: DatabaseSync, target: DatabaseSync, root: string, shopId: string, now: Date): void {
  const zones = target.prepare("INSERT INTO zone_occupancy_5m VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)");
  const doors = target.prepare("INSERT INTO entrance_flow_5m VALUES (?,?,?,?,?,?,?,?,?,?,?)");
  const { start, end } = trafficSnapshotWindow(now);
  /** 两个监控来源各自导出的观测数量，供快照标注覆盖。 */
  const counts = {zone_occupancy_5m:0,entrance_flow_5m:0};
  target.exec("SAVEPOINT traffic");
  const status = scanTraffic(source, root, shopId, start, end,
    /** 将校验后的匿名记录按区域或门线写入快照，不导出视频源和人数分布。 */
    (scope: TrafficScope, records: Iterable<TrafficBucket>): void => {
      for (const row of records) {
        const local = new Date(row.start * 1000 + beijingOffsetMs);
        const fields = [new Date(row.start*1000).toISOString(),local.toISOString().slice(0,10),local.getUTCHours(),
          scope.camera,scope.revision,scope.quality,row.valid_seconds];
        if ("person_seconds" in row) {
          zones.run(...fields,scope.area,scope.label,row.person_seconds,row.occupied_seconds,row.empty_seconds,row.unknown_seconds,scope.cameraName);
          counts.zone_occupancy_5m++;
        } else {
          doors.run(...fields,row.entries,row.exits,row.uncertain,scope.cameraName);
          counts.entrance_flow_5m++;
        }
      }
    },
  );
  if (status !== "ready") target.exec("ROLLBACK TO traffic");
  target.exec("RELEASE traffic");
  const coverage = target.prepare("INSERT INTO coverage VALUES (?,?,?,?)");
  for (const [name,count] of Object.entries(counts)) {
    const ready = status === "ready";
    coverage.run(name, Number(ready),ready?count:0, ready
      ? "本周及前两个自然周已结束的五分钟区间。start_utc 为 UTC 起点，local_date 和 local_hour 为北京时间。记录数仅指汇总行数，须核对有效秒数。"
      : status === "unconfigured" ? "未配置门线或区域统计。" : "监控汇总暂不可用。");
  }
}

/** 整个导出读取同一业务库快照，并用一个事务刷新专用库，正在读取的会话看不到半成品。 */
export function writeSnapshot(sourceFile: string, targetFile: string, applicationId: number,
  populate: (source: DatabaseSync, target: DatabaseSync, now: Date) => void): void {
  if (resolve(sourceFile) === resolve(targetFile)) throw new Error("分析数据源必须与业务库分开。");
  mkdirSync(dirname(targetFile), { recursive: true, mode: 0o700 });
  const source = new DatabaseSync(sourceFile, { readOnly: true });
  let target: DatabaseSync | undefined;
  try {
    target = new DatabaseSync(targetFile);
    target.exec("PRAGMA busy_timeout=5000; BEGIN IMMEDIATE");
    source.exec("PRAGMA query_only=ON; PRAGMA busy_timeout=5000; BEGIN");
    const marker = Number(target.prepare("PRAGMA application_id").get()?.application_id);
    const populated = target.prepare("SELECT 1 FROM sqlite_master WHERE type='table' LIMIT 1").get();
    if (populated && marker !== applicationId) throw new Error("目标路径包含其他数据库。");
    chmodSync(targetFile, 0o600);
    target.exec(`PRAGMA application_id=${applicationId}`);
    populate(source, target, new Date());
    target.exec("COMMIT");
  } finally {
    target?.close();
    source.close();
  }
}

/** 旧版单店和跨店专用库在重填前补齐提交日。存量分析库全部刷新后可移除此升级。 */
export function upgradeTaskActivity(target: DatabaseSync): void {
  if (!target.prepare("SELECT 1 FROM pragma_table_info('task_activity','main') WHERE name='local_submit_date'").get()) {
    target.exec("ALTER TABLE main.task_activity ADD COLUMN local_submit_date TEXT");
  }
}

/** 校验单店数据源归属后，在写事务中升级已有结构并重新导出当前门店的匿名汇总。 */
export function refreshShopSnapshot(sourceFile: string, targetFile: string, shopId: string): void {
  writeSnapshot(sourceFile, targetFile, APPLICATION_ID,
    /** 复用当前读写事务，保持已登记的文件、门店及列顺序。 */
    (source: DatabaseSync, target: DatabaseSync, now: Date): void => {
      for (const [table, fields] of Object.entries(tables)) target.exec(`CREATE TABLE IF NOT EXISTS ${table} (${fields})`);
      const previous = target.prepare("SELECT shop_id FROM store_profile LIMIT 1").get();
      if (previous && previous.shop_id !== shopId) throw new Error("分析数据文件已绑定其他门店。");
      // 升级已登记的专用分析库，保留原表、字段顺序和数据源身份。
      for (const table of ["zone_occupancy_5m", "entrance_flow_5m"]) {
        if (!target.prepare("SELECT 1 FROM pragma_table_info(?) WHERE name='camera_name'").get(table)) {
          target.exec(`ALTER TABLE ${table} ADD COLUMN camera_name TEXT`);
        }
      }
      upgradeTaskActivity(target);
      for (const table of Object.keys(tables)) target.exec(`DELETE FROM ${table}`);
      fillShopSnapshot(source, target, dirname(sourceFile), shopId, now);
    },
  );
}

/** 单店直接写入分析库，跨店先逐店写入连接私有的同结构临时表。 */
export function fillShopSnapshot(source: DatabaseSync, target: DatabaseSync, root: string, shopId: string, now: Date): void {
  const row = source.prepare("SELECT config FROM shops WHERE id=? AND owner IS NOT NULL").get(shopId);
  if (!row) throw new Error("单店分析数据源没有对应的门店。");
  const shop = JSON.parse(String(row.config)) as ShopConfig;
  const names = new Set(source.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(t => String(t.name)));
  exportTraffic(source,target,root,shopId,now);
  const addCoverage = target.prepare("INSERT INTO coverage VALUES (?,?,?,?)");
  function aggregate(table: Table, required: string[], columns: string[], sql: string, countColumn: string, note: string): void {
    const available = required.every(name => names.has(name));
    const rows = available ? source.prepare(sql).all(shopId) : [];
    insertRows(target, table, columns, rows);
    addCoverage.run(table, Number(available), rows.reduce((n,x) => n + Number(x[countColumn]), 0), note);
  }
  aggregate("entry_activity", ["store_visits"], ["local_date","local_hour","point_label","entry_visits"], `
    SELECT date(opened,'+8 hours') local_date, CAST(strftime('%H',opened,'+8 hours') AS INTEGER) local_hour,
           point point_label, COUNT(*) entry_visits FROM store_visits WHERE shop=? GROUP BY 1,2,3`, "entry_visits", "开始持续采集的时间未登记，观测单位为访问次。");
  aggregate("feedback_activity", ["store_feedback","store_visits"], ["local_date","point_label","score","feedback_type","submissions"], `
    SELECT date(json_extract(f.payload,'$.submitted'),'+8 hours') local_date, v.point point_label,
      CAST(json_extract(f.payload,'$.score') AS INTEGER) score,
      CASE COALESCE(json_extract(f.payload,'$.contentKind'),
        CASE WHEN json_extract(f.payload,'$.score')<3 THEN 'original' ELSE 'assisted' END)
        WHEN 'original' THEN '顾客原文' ELSE '已确认的评价草稿' END feedback_type,
      COUNT(*) submissions FROM store_feedback f JOIN store_visits v ON f.visit=v.id AND f.shop=v.shop
      WHERE f.shop=? GROUP BY 1,2,3,4`, "submissions", "不包含反馈正文和访问身份。");
  aggregate("member_activity", ["a3_members"], ["local_date","point_label","new_member_cards","reported_weekly_cards"], `
    SELECT date(joined_at,'+8 hours') local_date, first_point_label point_label, COUNT(*) new_member_cards,
      SUM(CASE WHEN json_extract(first_answers,'$.frequency.id')='weekly' THEN 1 ELSE 0 END) reported_weekly_cards
      FROM a3_members WHERE shop_id=? GROUP BY 1,2`, "new_member_cards", "只统计首次入会。reported_weekly_cards 的单位是卡张数，个人到访次数未知。");
  const since = names.has("a1_task_coverage") ? source.prepare("SELECT since FROM a1_task_coverage WHERE version=1").get()?.since : null;
  aggregate("task_activity", ["a1_task_starts","store_visits","store_feedback"],
    ["local_start_date","point_label","entry_origin","tasks_started","tasks_submitted","local_submit_date"], `
    SELECT date(t.started,'+8 hours') local_start_date,v.point point_label,t.origin entry_origin,COUNT(*) tasks_started,
      COUNT(f.visit) tasks_submitted, date(json_extract(f.payload,'$.submitted'),'+8 hours') local_submit_date
      FROM a1_task_starts t JOIN store_visits v ON v.id=t.visit AND v.shop=t.shop
      LEFT JOIN store_feedback f ON f.visit=t.visit AND f.shop=t.shop WHERE t.shop=? GROUP BY 1,2,3,6`,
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
    resolved.source === 'shop' || resolved.source === 'private' ? resolved.label : null,center?.lat??null,center?.lng??null,profile.businessHours||null,now.toISOString());
  const photos = target.prepare("INSERT INTO photo_inventory SELECT json_extract(value,'$.category'),NULLIF(json_extract(value,'$.takenOn'),''),COUNT(*) FROM json_each(?) GROUP BY 1,2");
  photos.run(JSON.stringify(shop.photos.map(({category,takenOn}) => ({category,takenOn}))));
  const guide = target.prepare("INSERT INTO metric_definitions VALUES (?,?)");
  for (const [name,definition] of metricGuide) guide.run(name,definition);
}
