// @vitest-environment node
/**
 * 经营记录工具的来源核算。由临时业务库导出真实单店快照，再按会话租约查询。
 * 固定北京时间周日、周一和周二的记录，避免用工具本身的聚合逻辑计算期望值。
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { POST } from "@/app/api/b1/store-tools/route";
import { createShop, withShopDb } from "@/server/shops/store";
import { seedSupplement } from "@/test/b1-supplement";
import { storeToolHeader } from "@/domain/b1/execution";
import { startStore } from "@/test/b1-store";
import { refreshShopSnapshot } from "./shop-snapshot";
import { businessRecords, storeOverview } from "./store-tools";

const owner = "window-owner";
const asOf = "2026-12-08T03:04:00.000Z";
let dir: string, file: string, token: string, id: string;

beforeEach(
  /** 填入已知访问和逐日资料，并保存两次部分重叠的营业额补录，按真实链路导出。 */
  (): void => {
    dir = mkdtempSync(join(tmpdir(), "b1-records-"));
    vi.stubEnv("PLAZA_CONFIG_FILE", undefined);
    vi.stubEnv("SHOP_DATA_DIR", dir);
    const shop = createShop(owner, { name: "本店", category: "restaurant" });
    id = shop.merchant.id;
    withShopDb(
      /** 用原始 UTC 时刻生成多天跨午夜的资料，包含会话截止之后的同日访问。 */
      (db: DatabaseSync): void => {
        db.exec(`CREATE TABLE store_visits(id TEXT PRIMARY KEY, shop TEXT, opened TEXT, point TEXT, card TEXT);
          CREATE TABLE store_feedback(visit TEXT, shop TEXT, payload TEXT);
          CREATE TABLE a1_task_starts(visit TEXT, shop TEXT, started TEXT, origin TEXT);
          CREATE TABLE a3_members(shop_id TEXT, joined_at TEXT, first_point_label TEXT, first_answers TEXT, first_card TEXT)`);
        const visit = db.prepare("INSERT INTO store_visits VALUES (?,?,?,'门口','card-a')");
        for (const [time, count] of [
          ["2026-12-06T03:00:00Z", 1], ["2026-12-07T00:00:00Z", 2],
          ["2026-12-07T03:00:00Z", 4], ["2026-12-08T03:30:00Z", 8],
        ] as const) {
          for (let i = 0; i < count; i++) {
            const key = time + i;
            visit.run(key, id, time);
            db.prepare("INSERT INTO store_feedback VALUES (?,?,?)").run(key, id, JSON.stringify({ submitted: time, score: 5 }));
            db.prepare("INSERT INTO a1_task_starts VALUES (?,?,?,'point')").run(key, id, time);
            db.prepare("INSERT INTO a3_members VALUES (?,?,'门口','{}','card-a')").run(id, time);
          }
        }
      },
    );
    for (const [until, amount] of [["2026-12-07T12:00:00.000Z", 300], [asOf, 500]] as const) {
      seedSupplement(id, "week", until, {
        scope: "全店", estimated: amount === 300, saveToShop: true,
        metrics: [{ label: "营业额", unit: "元", current: amount }],
      });
    }
    ({ token, file } = startStore(owner, [id], asOf));
    refreshShopSnapshot(join(dir, "shops.sqlite"), file, id, owner);
  },
);

afterEach(
  /** 恢复测试进程环境并清理本例业务库和快照。 */
  (): void => {
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  },
);

it("目录区分同名指标的口径，覆盖上周同期的整周估算不能拆成同期金额",
  /** 从真实补录导出不同范围和单位，检查恰好相邻、仅部分重叠及完整落入的判定。 */
  (): void => {
    seedSupplement(id, "lastWeek", asOf, {
      scope: "外送", estimated: true, saveToShop: true, metrics: [{ label: "营业额", unit: "万元", current: 0 }],
    });
    refreshShopSnapshot(join(dir, "shops.sqlite"), file, id, owner);
    const item = { 指标: "营业额", 范围: "全店", 单位: "元", 本期: "完整落入", 对比期: "无重叠" };
    const prior = { 指标: "营业额", 范围: "外送", 单位: "万元", 来源: "商家估算" };
    expect(JSON.parse(storeOverview(token))).toMatchObject({ data: { 可用数据: [{ 填报区间: [
      { ...item, 来源: "按记录填报" }, { ...item, 来源: "商家估算" }, { ...prior, 本期: "无重叠", 对比期: "部分重叠" },
    ] }] } });
    const start = "2026-11-30T00:00:00+08:00";
    expect(JSON.parse(businessRecords(token, { start, end: "2026-12-01T11:04:00+08:00" }))).toMatchObject({
      data: { 经营者填报: [] }, coverage: { 门店: [{ 经营者填报: "仅部分重叠" }] },
    });
    expect(JSON.parse(businessRecords(token, { start, end: "2026-12-07T00:00:00+08:00" }))).toMatchObject({
      data: { 经营者填报: [{ ...prior, 数值: 0 }] },
    });
  },
);

it("整周查询排除下周一零点以后的所有小时和按日汇总",
  /** 核对周日记录和四个不同粒度来源的排他结束边界。 */
  (): void => {
    const records: unknown = JSON.parse(businessRecords(token, {
      start: "2026-11-30T00:00:00+08:00", end: "2026-12-06T16:00:00Z",
    }));
    expect(records).toMatchObject({ data: {
      点位访问: [{ 访问次数: 1 }], 顾客反馈: [{ 数量: 1 }], 会员: [{ 新会员卡: 1 }],
      评价任务: [{ 已开始: 1, 已提交评价: 1 }], 经营者填报: [],
    } });
  },
);

it.each([
  ["08:00", "09:00"], ["07:59", "09:01"],
])("周一 %s 至 %s 只计完整覆盖的小时，不把全天或跨期补录当作小时值",
  /** 使用非整点和整点输入，确认实际统计时段和日粒度缺口。 */
  (from: string, to: string): void => {
    const records: unknown = JSON.parse(businessRecords(token, {
      start: "2026-12-07T" + from + ":00+08:00", end: "2026-12-07T" + to + ":00+08:00",
    }));
    expect(records).toMatchObject({
      data: { 点位访问: [{ 访问次数: 2 }], 顾客反馈: null, 会员: null, 评价任务: null, 经营者填报: [] },
      coverage: {
        点位访问: { 开始: "2026-12-07T08:00:00.000+08:00", 结束: "2026-12-07T09:00:00.000+08:00" },
        按日汇总: null, 门店: [{ 经营者填报: "仅部分重叠" }],
      },
    });
  },
);

it("仅覆盖部分小时的请求明确缺测",
  /** 半小时缺少足够细的统计粒度，不能回传整个小时的数字。 */
  (): void => {
    const records: unknown = JSON.parse(businessRecords(token, { start: "2026-12-07T00:00Z", end: "2026-12-07T00:30Z" }));
    expect(records).toMatchObject({ status: "unavailable", data: { 点位访问: null }, coverage: { 点位访问: null } });
    expect(JSON.stringify(records)).toContain("小时");
  },
);

it("会话截止时只统计已完整覆盖的小时和日期，保留重叠填报的区间、来源和单位",
  /** 固定截止为周二 11:04，排除截止后的 8 笔访问以及周二全天汇总。 */
  (): void => {
    const records: unknown = JSON.parse(businessRecords(token, {}));
    expect(records).toMatchObject({ status: "partial", data: {
      点位访问: [{ 访问次数: 6 }], 顾客反馈: [{ 数量: 6 }], 会员: [{ 新会员卡: 6 }], 评价任务: [{ 已开始: 6 }],
      经营者填报: [
        { 数值: 300, 单位: "元", 来源: "商家估算", 开始: "2026-12-07T00:00:00.000+08:00", 结束: "2026-12-07T20:00:00.000+08:00" },
        { 数值: 500, 单位: "元", 来源: "按记录填报", 开始: "2026-12-07T00:00:00.000+08:00", 结束: "2026-12-08T11:04:00.000+08:00" },
      ],
    } });
  },
);

it.each([
  { start: "2026-12-07T00:00:00", end: "2026-12-07T01:00:00" },
  { start: "2026-12-07T00:00:00Z" },
  { start: "2026-12-08T03:00:00Z", end: "2026-12-08T04:00:00Z" },
])("拒绝无时区、缺少端点或超出会话截止的经营窗口 $start",
  /** 直接调用服务层也要拒绝有歧义或越过统计截止的参数。 */
  (range: { start: string; end?: string }): void => {
    /** 提交不合法的起止时间，保留服务抛出的业务错误供断言。 */
    const read = (): string => businessRecords(token, range);
    expect(read).toThrow(expect.objectContaining({ status: 422 }));
  },
);

it("即使门店令牌有效，快照被替换为其他门店时也不能查询",
  /** 在首次授权后改变快照归属，核对概况和经营数据均在读取前复核归属。 */
  (): void => {
    using db = new DatabaseSync(file);
    db.exec("UPDATE store_profile SET shop_id='another'");
    /** 用原令牌请求已换店的概况。 */
    const overview = (): string => storeOverview(token);
    /** 用原令牌请求已换店的汇总。 */
    const records = (): string => businessRecords(token, {});
    expect(overview).toThrow(expect.objectContaining({ status: 409 }));
    expect(records).toThrow(expect.objectContaining({ status: 409 }));
  },
);

it("周日启动且周一提交的任务只在覆盖提交日的窗口计入完成数",
  /** 先核实当天完成的任务，再将同一份反馈改为跨周提交，验证按两个日期共同核算。 */
  (): void => {
    const start = "2026-12-06T00:00+08:00", end = "2026-12-07T00:00+08:00";
    expect(JSON.parse(businessRecords(token, { start, end }))).toMatchObject({
      data: { 评价任务: [{ 已开始: 1, 已提交评价: 1 }] },
    });
    withShopDb(
      /** 将原始反馈时间调整到窗口的排他终点，模拟跨周提交。 */
      (db: DatabaseSync): void => {
        db.prepare("UPDATE store_feedback SET payload=json_set(payload,'$.submitted',?) WHERE visit=?")
          .run("2026-12-06T16:00:00.000Z", "2026-12-06T03:00:00Z0");
      },
    );
    refreshShopSnapshot(join(dir, "shops.sqlite"), file, id, owner);
    expect(JSON.parse(businessRecords(token, { start, end }))).toMatchObject({
      data: { 评价任务: [{ 已开始: 1, 已提交评价: 0 }], 顾客反馈: [] },
    });
    expect(JSON.parse(businessRecords(token, { start, end: "2026-12-08T00:00+08:00" }))).toMatchObject({
      data: { 评价任务: [{ 已开始: 7, 已提交评价: 7 }] },
    });
  },
);

/** 传入经营工具实参，从 MCP 回执读取业务结果或参数错误。 */
async function queryRecords(args: Record<string, string>): Promise<{ isError?: boolean; content: { text: string }[] }> {
  const response = await POST(new Request("http://localhost/api/b1/store-tools", {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", [storeToolHeader]: token },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { _meta: { callId: crypto.randomUUID() }, name: "get_business_records", arguments: args } }),
  }));
  return z.object({ result: z.object({
    isError: z.boolean().optional(), content: z.array(z.object({ text: z.string() })),
  }) }).parse(await response.json()).result;
}

it("经营记录 MCP 接收带时区的成对端点，拒绝指定门店、无时区或单个端点",
  /** 通过 MCP 传输和实际会话凭证核验外部参数契约，防止 SDK 丢弃越权字段再执行查询。 */
  async (): Promise<void> => {
    const start = "2026-12-07T08:00+08:00", end = "2026-12-07T09:00+08:00";
    const receipt = await queryRecords({ start, end });
    expect(JSON.parse(receipt.content[0].text)).toMatchObject({
      data: { 点位访问: [{ 访问次数: 2 }] },
      coverage: { 时区: "北京时间", 时区来源: "门店未配置时区，使用默认值" },
    });
    expect((await queryRecords({ start, end, shopId: "foreign" })).isError).toBe(true);
    expect((await queryRecords({ start })).isError).toBe(true);
    expect((await queryRecords({ start: "2026-12-07T08:00", end })).isError).toBe(true);
  },
);

it("快照查询异常时，工具返回通用失败信息，日志只保留定位所需的上下文",
  /** 破坏临时快照的一张经营表，核验服务端有错误记录，同时避免向调用方泄露查询细节。 */
  async (): Promise<void> => {
    using db = new DatabaseSync(file);
    db.exec("DROP TABLE entry_activity");
    using report = vi.spyOn(console, "error").mockImplementation(
      /** 在测试中捕获错误日志，不向终端输出请求上下文。 */
      (): void => {},
    );
    const result = await queryRecords({});
    expect(result).toMatchObject({ isError: true, content: [{ text: "本次经营数据查询未完成。" }] });
    expect(report).toHaveBeenCalledOnce();
    const log = JSON.stringify(report.mock.calls);
    expect(log.includes(token) || log.includes(file) || log.includes("entry_activity")).toBe(false);
  },
);

it("相邻自然日比较同一卡改名后的趋势，同名的另一张卡保持独立",
  /** 在真实经营表中改名并增加新卡，再经匿名快照检查全店和逐点变化及跨来源的一致性。 */
  (): void => {
    withShopDb(
      /** 两天的原卡名称不同，新增卡仅在本期出现。 */
      (db: DatabaseSync): void => {
        db.exec("UPDATE store_visits SET point='旧称' WHERE opened<'2026-12-06T16:00:00Z'");
        db.prepare("INSERT INTO store_visits VALUES ('new',?,'2026-12-07T01:00:00Z','门口','card-b')").run(id);
      },
    );
    refreshShopSnapshot(join(dir, "shops.sqlite"), file, id, owner);
    const args = { previousStart: "2026-12-06T00:00:00+08:00", previousEnd: "2026-12-07T00:00:00+08:00",
      start: "2026-12-07T00:00:00+08:00", end: "2026-12-08T00:00:00+08:00" };
    const receipt = businessRecords(token, args);
    expect(receipt).not.toMatch(/card-a|card-b|旧称/);
    expect(JSON.parse(receipt)).toMatchObject({ status: "partial", data: { 同期变化: expect.arrayContaining([
      expect.objectContaining({ 指标: "点位访问", 分组: "全店", 上期: 1, 本期: 7, 变化: 6, 变化率百分数: 600 }),
      expect.objectContaining({ 指标: "点位访问", 分组: "点位 · 门口", 上期: 1, 本期: 6, 变化: 5 }),
      expect.objectContaining({ 指标: "点位访问", 分组: "点位 · 门口（同名 2）", 上期: null, 本期: 1, 变化: null }),
      expect.objectContaining({ 指标: "新会员卡", 分组: "点位 · 门口", 上期: 1, 本期: 6, 变化: 5 }),
      expect.objectContaining({ 指标: "已提交评价", 分组: "点位 · 门口", 上期: 1, 本期: 6, 变化: 5 }),
    ]) } });
    for (const previousEnd of [undefined, args.end, "2026-12-06T22:00:00+08:00"]) {
      expect(
        /** 缺端点、重叠和时长不一致均应在访问统计来源前拒绝。 */
        (): string => businessRecords(token, { ...args, previousEnd }),
      ).toThrow();
    }
  },
);

it("两期填报须同口径且整笔覆盖指定窗口，零元参与比较，重复记录不合并",
  /** 使用实际已保存的两期补录，核对默认本期与手动指定上期的变化。 */
  (): void => {
    seedSupplement(id, "week", asOf, { scope: "堂食", estimated: false, saveToShop: true,
      metrics: [{ metric: "revenue", previous: 100, current: 0 }] });
    refreshShopSnapshot(join(dir, "shops.sqlite"), file, id, owner);
    const args = { previousStart: "2026-11-30T00:00:00+08:00", previousEnd: "2026-12-01T03:04:00Z" };
    const item = { 指标: "成交额", 单位: "元", 上期: 100 };
    expect(JSON.parse(businessRecords(token, args)).data.同期变化).toContainEqual(
      expect.objectContaining({ ...item, 本期: 0, 变化: -100, 变化率百分数: -100 }));
    using db = new DatabaseSync(file);
    db.exec("INSERT INTO merchant_measures SELECT * FROM merchant_measures WHERE period='current' AND measure='成交额'");
    expect(JSON.parse(businessRecords(token, args)).data.同期变化).toContainEqual(
      expect.objectContaining({ ...item, 本期: null, 变化: null }));
  },
);
