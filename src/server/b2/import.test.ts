// @vitest-environment node
/** 验证原评来源与私密反馈隔离、链接清洗及预览确认。 */
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { POST } from "@/app/api/b2/import/route";
import { GET as workspace } from "@/app/api/b2/workspace/route";
import { createShop, withShopDb } from "@/server/shops/store";
import { originalReviewLink } from "@/lib/platform-review-link";
import { checkedReview, resolveOriginal } from "./import";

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
