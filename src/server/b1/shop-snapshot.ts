/** B1 单轮经营快照。只导出当前工具查询的匿名汇总、公开门店资料与经营者明确保存的补录。 */
import { DatabaseSync, type SQLOutputValue } from "node:sqlite";
import { chmodSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { diagnosisTimeZone } from "../../domain/b1/evidence";
import { scanTraffic, trafficSnapshotWindow, type TrafficBucket, type TrafficScope } from "./traffic";
import type { B1MeasureInput } from "../../domain/b1/diagnosis";

const APPLICATION_ID = 0x42315348;

/** 为已经按内部标识区分的门店或观测分配本次回执内唯一的展示名，不用于统计关联。 */
export function displayLabel(name: string, used: Set<string>): string {
  let label = name;
  for (let i = 2; used.has(label); i++) label = name + "（同名 " + i + "）";
  used.add(label);
  return label;
}

/** 单店表结构。跨店导出为各项汇总追加门店键，工具只允许访问这里声明的来源。 */
export const tables = {
  /** 店名和经营信息。登记地址仅供单店概况使用。 */
  store_profile: "shop_id TEXT PRIMARY KEY, shop_name TEXT, category TEXT, registered_address TEXT, business_hours TEXT, refreshed_at_utc TEXT",
  /** 北京时间整小时的点位访问次数。 */
  entry_activity: "local_date TEXT, local_hour INTEGER, point_label TEXT, entry_visits INTEGER",
  /** 区域五分钟观测，使用原始 UTC 起点和完整标定键对齐。 */
  zone_occupancy_5m: "start_utc TEXT, camera_id TEXT, revision INTEGER, quality TEXT, valid_seconds REAL, zone_id TEXT, zone_label TEXT, person_seconds REAL, occupied_seconds REAL, empty_seconds REAL, unknown_seconds REAL, camera_name TEXT",
  /** 门线五分钟观测，未确认方向的过线单独记录。 */
  entrance_flow_5m: "start_utc TEXT, camera_id TEXT, revision INTEGER, quality TEXT, valid_seconds REAL, entries INTEGER, exits INTEGER, uncertain INTEGER, camera_name TEXT",
  /** 顾客反馈按提交日与类型计数，不携带正文和评分。 */
  feedback_activity: "local_date TEXT, feedback_type TEXT, submissions INTEGER",
  /** 会员卡按首次入会日、点位计数，选择每周的卡数单列。 */
  member_activity: "local_date TEXT, point_label TEXT, new_member_cards INTEGER, reported_weekly_cards INTEGER",
  /** 评价任务保留提交日，排除历史统计截止之后才完成的评价。 */
  task_activity: "local_start_date TEXT, point_label TEXT, tasks_started INTEGER, tasks_submitted INTEGER, local_submit_date TEXT",
  /** 同期填报按比较窗口和期次匹配更正，查询按完整起止时间过滤。 */
  merchant_measures: "comparison_window TEXT, period TEXT, starts_at_utc TEXT, ends_at_utc TEXT, business_scope TEXT, measure TEXT, amount REAL, unit TEXT, data_quality TEXT",
  /** 已接入的来源和缺失来源分别标注，不能用零记录替代未接入。 */
  coverage: "source_name TEXT, available INTEGER",
} as const;

/** 单店和跨店复用同一份结构，跨店主表逐行绑定范围或门店。 */
export function createSnapshotTables(target: DatabaseSync, grouped: boolean): void {
  for (const [table, fields] of Object.entries(tables)) {
    const prefix = !grouped ? "" : table === "store_profile" ? "scope_key TEXT NOT NULL, " : "shop_id TEXT NOT NULL, ";
    target.exec(`CREATE TABLE IF NOT EXISTS main.${table} (${prefix}${fields})`);
  }
  // 概况按授权门店和截止时间读取最近填报，翻页不对全店历史重复排序。
  target.exec(`CREATE INDEX IF NOT EXISTS main.measure_periods ON merchant_measures(
    ${grouped ? "shop_id," : ""}ends_at_utc DESC, starts_at_utc DESC)`);
}

/** 按本店标定导出完整区间的观测，来源不可用时回滚部分结果并标明缺测。 */
function exportTraffic(source: DatabaseSync, target: DatabaseSync, root: string, shopId: string, now: Date): void {
  const zones = target.prepare("INSERT INTO zone_occupancy_5m VALUES (?,?,?,?,?,?,?,?,?,?,?,?)");
  const doors = target.prepare("INSERT INTO entrance_flow_5m VALUES (?,?,?,?,?,?,?,?,?)");
  const { start, end } = trafficSnapshotWindow(now);
  target.exec("SAVEPOINT traffic");
  const status = scanTraffic(source, root, shopId, start, end,
    /** 逐条写入匿名观测，不导出视频源、轨迹和人数分布。 */
    (scope: TrafficScope, records: Iterable<TrafficBucket>): void => {
      for (const row of records) {
        const fields = [new Date(row.start * 1000).toISOString(), scope.camera, scope.revision, scope.quality, row.valid_seconds];
        if ("person_seconds" in row) {
          zones.run(...fields, scope.area, scope.label, row.person_seconds, row.occupied_seconds, row.empty_seconds, row.unknown_seconds, scope.cameraName);
        } else doors.run(...fields, row.entries, row.exits, row.uncertain, scope.cameraName);
      }
    },
  );
  if (status !== "ready") target.exec("ROLLBACK TO traffic");
  target.exec("RELEASE traffic");
  const coverage = target.prepare("INSERT INTO coverage VALUES (?,?)");
  for (const name of ["zone_occupancy_5m", "entrance_flow_5m"]) coverage.run(name, Number(status === "ready"));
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

/** 先核实本次经营者权限和文件原有归属，再写入单店快照。 */
export function refreshShopSnapshot(sourceFile: string, targetFile: string, shopId: string, owner: string): void {
  writeSnapshot(sourceFile, targetFile, APPLICATION_ID,
    /** 归属核对和后续导出读取同一份业务库快照。 */
    (source: DatabaseSync, target: DatabaseSync, now: Date): void => {
      if (!owner || !source.prepare("SELECT 1 FROM shops WHERE id=? AND owner=?").get(shopId, owner)) {
        throw new Error("门店不在当前经营范围内。");
      }
      createSnapshotTables(target, false);
      if (target.prepare("SELECT 1 FROM store_profile WHERE shop_id<>?").get(shopId)) {
        throw new Error("分析数据文件已绑定其他门店。");
      }
      for (const table of Object.keys(tables)) target.exec(`DELETE FROM ${table}`);
      fillShopSnapshot(source, target, dirname(sourceFile), shopId, now);
    },
  );
}

/** 单店直接写入快照，跨店在连接私有的临时表中逐店聚合。授权范围在同一读事务中已核实。 */
export function fillShopSnapshot(source: DatabaseSync, target: DatabaseSync, root: string, shopId: string, now: Date): void {
  const profile = source.prepare(`SELECT json_extract(config,'$.merchant.name') name,
    json_extract(config,'$.merchant.categoryLabel') category, json_extract(config,'$.merchant.address') address,
    json_extract(config,'$.merchant.businessHours') hours FROM shops WHERE id=?`).get(shopId);
  if (!profile) throw new Error("快照没有对应的门店。");
  target.prepare("INSERT INTO store_profile VALUES (?,?,?,?,?,?)")
    .run(shopId, profile.name, profile.category, profile.address || null, profile.hours || null, now.toISOString());

  exportTraffic(source, target, root, shopId, now);
  const names = new Set<string>();
  for (const row of source.prepare("SELECT name FROM sqlite_schema WHERE type='table'").iterate()) names.add(String(row.name));
  const coverage = target.prepare("INSERT INTO coverage VALUES (?,?)");

  // 先按卡号分组，再用当前登记名覆盖历史别名。同名的不同卡在本店所有来源中使用各自固定的展示名。
  const points = new Map<string, string>(), used = new Set<string>();
  for (const row of source.prepare(`SELECT json_extract(c.value,'$.cardId') card,
    json_extract(c.value,'$.pointLabel') label FROM shops s,json_each(s.config,'$.cards') c WHERE s.id=?`).iterate(shopId)) {
    if (row.card && row.label) points.set(String(row.card), displayLabel(String(row.label), used));
  }

  /** 只执行预定义的聚合语句，按查询列名流式复制结果，避免一次加载全部历史。 */
  function aggregate(table: keyof typeof tables, required: string[], sql: string): void {
    const available = required.every(
      /** 当前来源的所有基础表都必须存在。 */
      (name: string): boolean => names.has(name),
    );
    coverage.run(table, Number(available));
    if (!available) return;
    const read = source.prepare(sql);
    const columns: string[] = [];
    for (const column of read.columns()) {
      if (column.name === "historical_label" || column.name === "latest") continue;
      columns.push(column.name === "card_key" ? "point_label" : column.name);
    }
    const placeholders = Array<string>(columns.length).fill("?").join(",");
    const write = target.prepare(`INSERT INTO ${table} (${columns.join(",")}) VALUES (${placeholders})`);
    for (const row of read.iterate({ $offset: diagnosisTimeZone.offset }, shopId)) {
      if ("historical_label" in row) {
        const card = String(row.card_key);
        // 已移除的卡仍按卡号聚合，优先使用最近的访问名。导出时剔除卡号与历史别名。
        if (!points.has(card)) points.set(card, displayLabel(String(row.historical_label), used));
        row.point_label = points.get(card) ?? null;
      }
      write.run(...columns.map(
        /** 明确只复制快照声明的列，卡号和用于选取别名的原始时间不写入快照。 */
        (name: string): SQLOutputValue => row[name],
      ));
    }
  }

  aggregate("entry_activity", ["store_visits"], `
    SELECT date(opened,$offset) local_date, CAST(strftime('%H',opened,$offset) AS INTEGER) local_hour,
      card card_key, COUNT(*) entry_visits, point historical_label, MAX(opened) latest
      FROM store_visits WHERE shop=? GROUP BY 1,2,3 ORDER BY 1 DESC,2 DESC,3`);
  aggregate("feedback_activity", ["store_feedback", "store_visits"], `
    SELECT date(json_extract(f.payload,'$.submitted'),$offset) local_date,
      CASE COALESCE(json_extract(f.payload,'$.contentKind'),
        CASE WHEN json_extract(f.payload,'$.score')<3 THEN 'original' ELSE 'assisted' END)
        WHEN 'original' THEN '顾客原文' ELSE '已确认的评价草稿' END feedback_type,
      COUNT(*) submissions FROM store_feedback f JOIN store_visits v ON f.visit=v.id AND f.shop=v.shop
      WHERE f.shop=? GROUP BY 1,2`);
  aggregate("member_activity", ["a3_members"], `
    SELECT date(joined_at,$offset) local_date, first_card card_key, first_point_label historical_label, MAX(joined_at) latest, COUNT(*) new_member_cards,
      SUM(CASE WHEN json_extract(first_answers,'$.frequency.id')='weekly' THEN 1 ELSE 0 END) reported_weekly_cards
      FROM a3_members WHERE shop_id=? GROUP BY 1,2 ORDER BY 1 DESC,2`);
  aggregate("task_activity", ["a1_task_starts", "store_visits", "store_feedback"], `
    SELECT date(t.started,$offset) local_start_date, v.card card_key, COUNT(*) tasks_started,
      COUNT(f.visit) tasks_submitted, date(json_extract(f.payload,'$.submitted'),$offset) local_submit_date, v.point historical_label, MAX(t.started) latest
      FROM a1_task_starts t JOIN store_visits v ON v.id=t.visit AND v.shop=t.shop
      LEFT JOIN store_feedback f ON f.visit=t.visit AND f.shop=t.shop WHERE t.shop=? GROUP BY 1,2,5`);

  const measures = target.prepare("INSERT INTO merchant_measures VALUES (?,?,?,?,?,?,?,?,?)");
  const labels = {
    /** 工作台现金收付各列，顺序对应经营者保存的两期数组。 */
    cash: [["销售收款（退款前）", "元"], ["已支付退款", "元"], ["其他现金流入", "元"], ["其他付款（不含退款）", "元"]],
    /** 工作台人效填报，原始单数与工时分开保存。 */
    staffing: [["已完成订单", "单"], ["前厅实际投入工时", "小时"]],
  };
  if (names.has("b1_inputs")) {
    const saved = source.prepare(`SELECT kind,window,payload FROM b1_inputs
      WHERE shop=? AND kind IN ('cash','staffing') AND payload!='null'`);
    for (const item of saved.iterate(shopId)) {
      if (item.kind !== "cash" && item.kind !== "staffing") continue;
      const data: B1MeasureInput = JSON.parse(String(item.payload));
      const bounds = String(item.window).split("/");
      for (const [index, period] of (["previous", "current"] as const).entries()) {
        for (const [i, [label, unit]] of labels[item.kind].entries()) {
          measures.run(item.window, period, bounds[index * 2], bounds[index * 2 + 1], data.scope, label, data[period][i],
            unit, data.estimated ? "商家估算" : "按记录填报");
        }
      }
    }
  }
  if (names.has("b1_chat_measures")) {
    const superseded = target.prepare("DELETE FROM merchant_measures WHERE comparison_window=? AND period=? AND business_scope=? AND measure=?");
    const entries = source.prepare("SELECT window,period,scope,label,start,end,amount,unit,quality FROM b1_chat_measures WHERE shop=?");
    for (const row of entries.iterate(shopId)) {
      superseded.run(row.window, row.period, row.scope, row.label);
      measures.run(row.window, row.period, row.start, row.end, row.scope, row.label, row.amount, row.unit, row.quality);
    }
  }
}
