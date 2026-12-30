// @vitest-environment node
/** 验证原评来源与私密反馈隔离、链接清洗及预览确认。 */
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import ExcelJS from "exceljs";
import { POST } from "@/app/api/b2/import/route";
import { GET as workspace } from "@/app/api/b2/workspace/route";
import { createShop, withShopDb } from "@/server/shops/store";
import { originalReviewLink } from "@/lib/platform-review-link";
import { checkedReview, resolveOriginal } from "./import";
import { importB2Reviews } from "./repository";

vi.mock("@/server/merchant-context", () => import("@/test/merchant-context"));
const inspect = vi.hoisted(() => vi.fn());
vi.mock("@/server/shops/review-link", async original => ({
  ...(await original<typeof import("@/server/shops/review-link")>()), inspectReviewLink: inspect,
}));

const noteId = "611ee0c20000000021000001";
const noteUrl = "https://www.xiaohongshu.com/explore/" + noteId;
let directory: string;
let url: string;
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "platform-review-"));
  vi.stubEnv("SHOP_DATA_DIR", directory);
  vi.stubEnv("DEMO_MERCHANT_OWNER", "import-owner");
  const shop = createShop("import-owner", { name: "茶馆", category: "other" });
  url = "http://local.test/api/b2/import?shop=" + shop.merchant.id;
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  inspect.mockReset();
  rmSync(directory, { recursive: true, force: true });
});

it("单条原评去除分享跟踪参数，笔记、视频与其下评论分开处理", async () => {
  inspect.mockResolvedValueOnce(noteUrl + "?appuid=123");
  const resolved = await resolveOriginal("分享笔记 https://xhslink.com/m/xyz?source=app", new AbortController().signal);
  expect(resolved).toEqual({ originalUrl: noteUrl, platform: "xiaohongshu", label: "原笔记", app: "xhsdiscover://item/" + noteId });
  expect(inspect.mock.calls[0][0].href).toBe("https://xhslink.com/m/xyz");
  expect(originalReviewLink("https://www.iesdouyin.com/share/video/7654321987654321234?user=2")).toEqual({
    originalUrl: "https://www.douyin.com/video/7654321987654321234", platform: "douyin", label: "原视频",
  });
  expect(checkedReview({ text: "很好", score: null, originalUrl: "https://www.dianping.com/review/ABC?utm_source=ad",
    platform: "dianping" })).toMatchObject({ platformReviewId: "ABC", originalUrl: "https://www.dianping.com/review/ABC" });
  expect(checkedReview({ text: "好", score: 5, platform: "meituan",
    originalUrl: "https://i.meituan.com/comment/detail?commentId=0088&share=1" }).platformReviewId).toBe("0088");
});

it("拒绝门店页、跨平台跳转、代填编号和非本站操作", async () => {
  for (const raw of ["https://m.dianping.com/shopshare/123", "https://www.dianping.com.evil.test/review/123",
    "https://www.douyin.com/user/123", noteUrl + " " + noteUrl, "https://u@www.dianping.com/review/2"]) {
    expect(originalReviewLink(raw)).toBeUndefined();
  }
  inspect.mockResolvedValueOnce(noteUrl);
  await expect(resolveOriginal("https://v.douyin.com/abc/", new AbortController().signal)).rejects.toThrow(/单条/);
  expect(() => checkedReview({ text: "好", score: null, platform: "dianping", platformReviewId: "3",
    originalUrl: "https://m.dianping.com/review/2" })).toThrow(/不匹配/);
  const response = await POST(new Request(url, { method: "POST", headers: { Origin: "https://other.test" } }));
  expect(response.status).toBe(403);
  vi.stubEnv("DEMO_MERCHANT_OWNER", "someone-else");
  expect((await POST(new Request(url, { method: "POST" }))).status).toBe(404);
});

it("表格先预览再提交，保留文本编号，跳过未发布和跨店数据，重试只入库一次", async () => {
  const headers = "平台,评价内容,评分,评价编号,门店名称,状态,原评价链接\n";
  const content = headers + "小红书,氛围不错,,000123,茶馆,已发布," + noteUrl +
    "\n美团,手艺不错,5,1234,茶馆,已发布,\n大众点评,等待太久,2,33,分店,已发布,\n美团,测试,3,,茶馆,待发布,";
  async function send(digest?: string) {
    const form = new FormData();
    form.set("file", new File([content], "reviews.csv"));
    if (digest) form.set("digest", digest);
    return POST(new Request(url, { method: "POST", body: form }));
  }
  const summary = await (await send()).json();
  expect(summary).toMatchObject({ count: 2, skipped: 2 });
  expect((await send(randomUUID())).status).toBe(409);
  const receipt = await (await send(summary.digest)).json();
  expect(receipt).toMatchObject({ added: 2, duplicates: 0, importId: expect.any(String) });
  expect(await (await send(summary.digest)).json()).toEqual({ added: 0, duplicates: 2 });
  const path = url.replace("/import?", "/workspace?") + "&importId=" + receipt.importId;
  expect(await (await workspace(new Request(path))).json()).toMatchObject({ total: 2 });
  withShopDb(db => {
    expect(db.prepare("SELECT count(*) n FROM b2_reply_tasks").get()?.n).toBe(0);
    const one = db.prepare("SELECT payload FROM b2_platform_reviews WHERE json_extract(payload,'$.platform')='xiaohongshu'").get()!;
    expect(JSON.parse(String(one.payload))).toMatchObject({ platformReviewId: "000123", score: null, originalUrl: noteUrl });
  });
});

/** 用相同的上传表单分别请求预览与确认。 */
function upload(file: File, digest?: string): Promise<Response> {
  const form = new FormData();
  form.set("file", file);
  if (digest) form.set("digest", digest);
  return POST(new Request(url, { method: "POST", body: form }));
}

/** 单条添加用来模拟两次表格请求之间的新增评价。 */
function add(platformReviewId: string, platformShopId?: string): Promise<Response> {
  const row = { platform: "dianping", score: 5, text: "不错。", platformReviewId, platformShopId };
  return POST(new Request(url, { method: "POST", body: JSON.stringify({ action: "add", row }) }));
}

it("疑似重复先排除，确认前出现新冲突整批重预览，不误合并其他分店", /** 同一原评编号在不同分店可独立存在。 */ async (): Promise<void> => {
  expect((await add("001")).status).toBe(201);
  const content = "平台,评价内容,评分,评价编号,平台门店id\n大众点评,不错。,5,001,store\n大众点评,不错。,5,002,store\n大众点评,不错。,5,003,store";
  const file = new File([content], "门店.csv");
  const summary = await (await upload(file)).json();
  expect(summary).toMatchObject({ count: 2, skipped: 1, suspected: 1, suspectedPreview: [expect.stringContaining("001")] });
  expect((await add("003")).status).toBe(201);
  expect((await upload(file, summary.digest)).status).toBe(409);
  const path = url.replace("/import?", "/workspace?");
  expect(await (await workspace(new Request(path))).json()).toMatchObject({ total: 2, tasks: [] });
  const fresh = await (await upload(file)).json();
  expect(fresh).toMatchObject({ count: 1, skipped: 2, suspected: 2 });
  expect(await (await upload(file, fresh.digest)).json()).toMatchObject({ added: 1 });
  expect((await add("002")).status).toBe(409);
  expect((await add("001", "store")).status).toBe(409);
  expect(await (await add("002", "other")).json()).toMatchObject({ added: 1 });
  const onlySuspected = new File(["平台,评价内容,评价编号\n大众点评,不错。,002"], "无分店.csv");
  const empty = await (await upload(onlySuspected)).json();
  expect(empty).toMatchObject({ count: 0, suspected: 1 });
  expect((await upload(onlySuspected, empty.digest)).status).toBe(409);
  const mixed = new File(["平台,评价内容,评价编号,门店编号\n美团,不错。,004,\n美团,不错。,004,store"], "同表重复.csv");
  expect(await (await upload(mixed)).json()).toMatchObject({ count: 0, suspected: 1 });
});

it("近 24 小时按原评钟点和日期精度跨日过滤，无日期保留导入时刻", /** 过滤优先级与页签计数使用同一快照。 */ async (): Promise<void> => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-30T01:00:00+08:00"));
  const content = [
    "平台,评价内容,评价时间",
    "美团,昨天夜里,2026-12-29 23:10",
    "美团,带偏移,2026-12-29T09:10:00-05:00",
    "美团,昨天,2026-12-29",
    "美团,重复扣款,",
    "美团,昨天凌晨,2026-12-29 00:59:59",
    "美团,前天,2026-12-28",
  ];
  const file = new File([content.join("\n")], "评价.csv");
  const summary = await (await upload(file)).json();
  expect(summary).toMatchObject({ count: 6, preview: [
    expect.stringContaining("2026-12-29 23:10"), expect.stringContaining("2026-12-29 22:10"), expect.stringContaining("仅有日期"),
  ] });
  const receipt = await (await upload(file, summary.digest)).json();
  const path = url.replace("/import?", "/workspace?") + "&days=1&importId=" + receipt.importId;
  expect(await (await workspace(new Request(path))).json()).toMatchObject({
    total: 4, tasks: [], pendingCount: 6, followCount: 1, feedbacks: [
      { text: "重复扣款", submitted: null, importedAt: "2026-12-29T17:00:00.000Z" },
      { text: "昨天夜里", submitted: "2026-12-29T15:10:00.000Z" },
      { text: "带偏移", submitted: "2026-12-29T14:10:00.000Z" },
      { text: "昨天", submitted: "2026-12-29" },
    ],
  });
  expect(await (await workspace(new Request(path + "&tab=follow"))).json()).toMatchObject({ total: 1, feedbacks: [{ text: "重复扣款" }] });
  expect(await (await workspace(new Request(path + "&status=busy"))).json()).toMatchObject({ total: 0, followCount: 1 });
  const invalid = new File(["平台,评价内容,时间\n美团,坏日期,2026-02-30"], "坏日期.csv");
  expect((await upload(invalid)).status).toBe(422);
});

it("Excel 原生日期时间按本地钟点处理，明确的 UTC 文本保留原偏移", /** 同一表格混用原生日期和文本。 */ async (): Promise<void> => {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet("原评");
  sheet.addRow(["平台", "评价内容", "评价时间"]);
  sheet.addRow(["美团", "当地钟点", new Date("2026-12-29T23:10:00.000Z")]);
  sheet.addRow([]);
  sheet.addRow(["美团", "日期", new Date("2026-12-29T00:00:00.000Z")]);
  sheet.addRow(["美团", "UTC 文本", "2026-12-29T15:10:00.000Z"]);
  const file = new File([new Uint8Array(await workbook.xlsx.writeBuffer())], "原评.xlsx");
  const summary = await (await upload(file)).json();
  expect(summary).toMatchObject({ count: 3, preview: [
    expect.stringContaining("2026-12-29 23:10"), expect.stringContaining("仅有日期"), expect.stringContaining("2026-12-29 23:10"),
  ] });
  expect(await (await upload(file, summary.digest)).json()).toMatchObject({ added: 3 });
});

it("表格中不同原评编号不互补分店号，含缺号行的同表确认可重试", /** 分店号随每条原评原样保存。 */ async (): Promise<void> => {
  const file = new File(["平台,评价内容,评价编号,门店编号\n美团,不错。,001,store\n美团,很好。,002,"], "不同编号.csv");
  const summary = await (await upload(file)).json();
  expect(summary).toMatchObject({ count: 2, suspected: 0 });
  expect(await (await upload(file, summary.digest)).json()).toMatchObject({ added: 2 });
  expect(await (await upload(file, summary.digest)).json()).toEqual({ added: 0, duplicates: 2 });
});

it("同表链接补号、平台别名归一后，分店号不完整的原评整组排除",
  /** 保留另一平台的同号评价，重复确认不会生成额外记录。 */
  async (): Promise<void> => {
    const file = new File([[
      "平台,评价内容,评价编号,原评价链接,门店编号",
      "大众点评,等太久,,https://www.dianping.com/review/ABC,",
      "大众点评,等太久,,https://www.dianping.com/review/ABC,store",
      "美团餐饮,等太久,001,,store",
      "美团,等太久,001,,",
      "小红书,味道很好,001,,",
    ].join("\n")], "核对分店.csv");
    const summary = await (await upload(file)).json();
    expect(summary).toMatchObject({ count: 1, skipped: 4, suspected: 4, preview: [expect.stringContaining("味道很好")] });
    expect(await (await upload(file, summary.digest)).json()).toMatchObject({ added: 1 });
    expect(await (await upload(file, summary.digest)).json()).toMatchObject({ added: 0, duplicates: 1 });
    const path = url.replace("/import?", "/workspace?");
    expect(await (await workspace(new Request(path))).json()).toMatchObject({ total: 1, feedbacks: [{ platform: "xiaohongshu" }] });
  });

it("写事务复核表内原评链接补号后的混合分店，拒绝整批入库",
  /** 直接提交未经过预览排除的清单，连同正常行一起回滚。 */
  async (): Promise<void> => {
    const id = new URL(url).searchParams.get("shop")!;
    const row = { platform: "dianping", text: "等太久", score: 2 } as const;
    expect(/** 原评链接提取的编号与显式编号同组。 */ (): void => {
      importB2Reviews("import-owner", id, [
        { ...row, rowKey: "a", platformReviewId: "OTHER" },
        { ...row, rowKey: "b", originalUrl: "https://www.dianping.com/review/ABC" },
        { ...row, rowKey: "c", platformReviewId: "ABC", platformShopId: "store" },
      ]);
    }).toThrow(expect.objectContaining({ status: 409 }));
    const path = url.replace("/import?", "/workspace?");
    expect(await (await workspace(new Request(path))).json()).toMatchObject({ total: 0 });
  });
