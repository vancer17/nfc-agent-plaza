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
import { merchantSupplement } from "./chat-supplement";
import { openMapAccess } from "./field-investigation";
import { createThread } from "./host-chat-store";
import { refreshShopSnapshot } from "./host-snapshot";
import { prepareHostShop } from "./host-datasource";
import { businessRecords, storeOverview, storeToolHeader, storeToolServer } from "./store-tools";

const owner = "window-owner";
const asOf = "2026-12-08T03:04:00.000Z";
let dir: string, file: string, token: string, id: string;

beforeEach(
  /** 填入已知访问和逐日资料，并保存两次部分重叠的营业额补录，按真实链路导出。 */
  async (): Promise<void> => {
    dir = mkdtempSync(join(tmpdir(), "b1-records-"));
    file = join(dir, "store.sqlite");
    vi.stubEnv("PLAZA_CONFIG_FILE", undefined);
    vi.stubEnv("SHOP_DATA_DIR", dir);
    vi.stubEnv("B1_HOST_SHOP_ID", undefined);
    const shop = createShop(owner, { name: "本店", category: "restaurant" });
    id = shop.merchant.id;
    vi.stubEnv("B1_HOST_BINDINGS", JSON.stringify({ shops: { [id]: { datasourceId: "records", dataFile: file } } }));
    withShopDb(
      /** 用原始 UTC 时刻生成多天跨午夜的资料，包含会话截止之后的同日访问。 */
      (db: DatabaseSync): void => {
        db.exec(`CREATE TABLE store_visits(id TEXT PRIMARY KEY, shop TEXT, opened TEXT, point TEXT);
          CREATE TABLE store_feedback(visit TEXT, shop TEXT, payload TEXT);
          CREATE TABLE a1_task_starts(visit TEXT, shop TEXT, started TEXT, origin TEXT);
          CREATE TABLE a3_members(shop_id TEXT, joined_at TEXT, first_point_label TEXT, first_answers TEXT)`);
        const visit = db.prepare("INSERT INTO store_visits VALUES (?,?,?,'门口')");
        for (const [time, count] of [
          ["2026-12-06T03:00:00Z", 1], ["2026-12-07T00:00:00Z", 2],
          ["2026-12-07T03:00:00Z", 4], ["2026-12-08T03:30:00Z", 8],
        ] as const) {
          for (let i = 0; i < count; i++) {
            const key = time + i;
            visit.run(key, id, time);
            db.prepare("INSERT INTO store_feedback VALUES (?,?,?)").run(key, id, JSON.stringify({ submitted: time, score: 5 }));
            db.prepare("INSERT INTO a1_task_starts VALUES (?,?,?,'point')").run(key, id, time);
            db.prepare("INSERT INTO a3_members VALUES (?,?,'门口','{}')").run(id, time);
          }
        }
      },
    );
    for (const [until, amount] of [["2026-12-07T12:00:00.000Z", 300], [asOf, 500]] as const) {
      merchantSupplement(id, "week", until, {
        scope: "全店", estimated: amount === 300, saveToShop: true,
        metrics: [{ label: "营业额", unit: "元", current: amount }],
      });
    }
    const datasource = await prepareHostShop(shop);
    const thread = createThread({ owner, shop: id, datasource, period: "week", asOf }, "");
    const headers = openMapAccess(thread, false, "看经营记录")["X-QwenPaw-Data-Mcp-Headers"];
    const access = z.record(z.string(), z.record(z.string(), z.string())).parse(JSON.parse(headers));
    token = z.string().min(1).parse(new Headers(access[storeToolServer]).get(storeToolHeader));
  },
);

afterEach(
  /** 恢复测试进程环境并清理本例业务库和快照。 */
  (): void => {
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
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
      data: { 点位访问: [{ 访问次数: 2 }], 顾客反馈: [], 会员: [], 评价任务: [], 经营者填报: [] },
      coverage: { 点位访问: { 开始: "2026-12-07T00:00:00.000Z", 结束: "2026-12-07T01:00:00.000Z" }, 按日汇总: null },
    });
  },
);

it("仅覆盖部分小时的请求明确缺测",
  /** 半小时缺少足够细的统计粒度，不能回传整个小时的数字。 */
  (): void => {
    const records: unknown = JSON.parse(businessRecords(token, { start: "2026-12-07T00:00Z", end: "2026-12-07T00:30Z" }));
    expect(records).toMatchObject({ status: "unavailable", data: { 点位访问: [] }, coverage: { 点位访问: null } });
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
        { 数值: 300, 单位: "元", 来源: "商家估算", 开始: "2026-12-06T16:00:00.000Z", 结束: "2026-12-07T12:00:00.000Z" },
        { 数值: 500, 单位: "元", 来源: "按记录填报", 开始: "2026-12-06T16:00:00.000Z", 结束: asOf },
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

it("升级已有快照后，周日启动且周一提交的任务只在覆盖提交日的窗口计入完成数",
  /** 保留旧快照作对照，确认刷新前提交数未知，刷新后按开始日和提交日两个条件核算。 */
  (): void => {
    using snapshot = new DatabaseSync(file);
    snapshot.exec("ALTER TABLE task_activity DROP COLUMN local_submit_date");
    const start = "2026-12-06T00:00+08:00", end = "2026-12-07T00:00+08:00";
    expect(JSON.parse(businessRecords(token, { start, end }))).toMatchObject({
      status: "partial", data: { 评价任务: [{ 已开始: 1, 已提交评价: null }] },
    });
    withShopDb(
      /** 将原始反馈时间调整到窗口的排他终点，模拟跨周提交。 */
      (db: DatabaseSync): void => {
        db.prepare("UPDATE store_feedback SET payload=json_set(payload,'$.submitted',?) WHERE visit=?")
          .run("2026-12-06T16:00:00.000Z", "2026-12-06T03:00:00Z0");
      },
    );
    refreshShopSnapshot(join(dir, "shops.sqlite"), file, id);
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
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_business_records", arguments: args } }),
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
    expect(JSON.parse(receipt.content[0].text)).toMatchObject({ data: { 点位访问: [{ 访问次数: 2 }] } });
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
