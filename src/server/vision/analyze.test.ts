// @vitest-environment node
/** 覆盖真实的鉴权、门店快照、图片解码与模型兼容格式。仅替换最外部供应商请求。 */
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { POST as authenticate } from "@/app/api/auth/[action]/route";
import { POST as generate } from "@/app/api/generate/route";
import { POST as ingest } from "@/app/api/merchant/shops/[id]/vision/route";
import { POST as experience } from "@/app/api/vision/[cardId]/route";
import { experienceSuggestionSchema } from "@/domain/vision/schema";
import { createShop, getShop, saveShop } from "@/server/shops/store";
import { uploadShopImage } from "@/server/shops/photos";
import { recognizeExperience, suggestCatalog } from "./analyze";
import { withVisionLimit } from "./limit";

const origin = "http://127.0.0.1:3189";
const profile = { name: "长风", description: "陶艺体验", items: ["拉坯"], dimensions: ["场地"] };
const media = ["ffmpeg", "ffprobe"].every(tool => spawnSync(tool, ["-version"], { stdio: "ignore" }).status === 0);
const item = { name: "彩绘小课", type: "service", description: "60 分钟" };
let directory = "";

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "vision-qa-"));
  vi.stubEnv("SHOP_DATA_DIR", directory);
  vi.stubEnv("DEMO_MERCHANT_OWNER", "vision-owner");
  vi.stubEnv("B1_VISION_API_KEY", "fixture-key");
  vi.stubEnv("B1_VISION_BASE_URL", "http://vision.invalid/v1");
  vi.stubEnv("B1_VISION_MODEL", "qwen3-vl-plus");
  vi.stubGlobal("fetch", vi.fn());
});
afterEach(() => {
  rmSync(directory, { recursive: true, force: true });
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

function mockModel(data: unknown, model = "qwen3-vl-plus") {
  vi.mocked(fetch).mockResolvedValueOnce(Response.json({
    id: "test", object: "chat.completion", created: 1, model,
    choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: JSON.stringify(data) } }],
  }));
}

function request(form: FormData, cookie = "", from = origin) {
  return new Request(origin + "/api/vision", { method: "POST", headers: { origin: from, cookie }, body: form });
}
function imageForm(bytes: Buffer) {
  const form = new FormData();
  form.set("file", new File([new Uint8Array(bytes)], "private-name.png", { type: "image/png" }));
  return form;
}

function photo() {
  return execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "color=c=blue:s=96x96", "-frames:v", "1",
    "-threads", "1", "-f", "image2pipe", "-c:v", "png", "-"]);
}

async function login() {
  const registration = await authenticate(new Request(origin + "/api/auth/register", {
    method: "POST", headers: { origin, host: "127.0.0.1:3189", "x-plaza-local-peer": "1", "content-type": "application/json" },
    body: JSON.stringify({ username: "VisionUser", password: "test-password-12345", displayName: "经营者" }),
  }), { params: Promise.resolve({ action: "register" }) });
  expect(registration.status).toBe(201);
  return registration.headers.get("set-cookie")!.split(";")[0];
}

it("门店资料仅可由当前经营者识别，去重并排除可疑内容，不直接写入门店", async () => {
  const shop = createShop("vision-owner", { name: profile.name, category: "other" });
  const other = createShop("other", { name: "分店", category: "other" });
  const cookie = await login();
  const form = new FormData();
  form.set("profile", JSON.stringify(profile));
  const context = { params: Promise.resolve({ id: shop.merchant.id }) };
  expect((await ingest(request(form), context)).status).toBe(401);
  expect((await ingest(request(form, cookie, "https://elsewhere.test"), context)).status).toBe(403);
  expect((await ingest(request(form, cookie), { params: Promise.resolve({ id: other.merchant.id }) })).status).toBe(404);
  expect(fetch).not.toHaveBeenCalled();
  mockModel({ items: [item, { ...item, name: "彩绘 小课" }, { ...item, name: "拉坯" }, { ...item, name: "https://test" }],
    dimensions: ["场地", "互动", "13812345678", "互动"] });
  const response = await ingest(request(form, cookie), context);
  expect(response.status, await response.clone().text()).toBe(200);
  expect(await response.json()).toEqual({ items: [item], dimensions: ["互动"] });
  expect(response.headers.get("cache-control")).toContain("no-store");
  expect(getShop(shop.merchant.id)).toEqual(shop);
  expect(fetch).toHaveBeenCalledTimes(1);
});

it.runIf(media)("经营者可识别本店暂存相册，不得使用其他店的照片或直接传入图片网址", async () => {
  const shop = createShop("vision-owner", { name: profile.name, category: "other" });
  const other = createShop("other", { name: "分店", category: "other" });
  const cookie = await login();
  const form = new FormData();
  form.set("profile", JSON.stringify(profile));
  const context = { params: Promise.resolve({ id: shop.merchant.id }) };
  const bytes = photo();
  const foreign = await uploadShopImage("other", other.merchant.id, request(imageForm(bytes)));
  const own = await uploadShopImage("vision-owner", shop.merchant.id, request(imageForm(bytes)));
  for (const id of [foreign.id, "https://example.test"]) {
    form.set("photoId", id);
    expect((await ingest(request(form, cookie), context)).status).toBe(404);
  }
  expect(fetch).not.toHaveBeenCalled();
  form.set("photoId", own.id);
  mockModel({ items: [item], dimensions: [] });
  const response = await ingest(request(form, cookie), context);
  expect(response.status, await response.clone().text()).toBe(200);
  expect(await response.json()).toEqual({ items: [item], dimensions: [] });
  expect(String(vi.mocked(fetch).mock.calls[0][1]?.body)).toContain("data:image/webp;base64,");
}, 20_000);

it.runIf(media)("顾客只发送临时图和本店项目名称，服务端对照同店 ID，不写照片、原文、访问或分析结果", async () => {
  const shop = createShop("vision-owner", { name: profile.name, category: "other" });
  const id = shop.merchant.id;
  const context = { params: Promise.resolve({ cardId: shop.cards[0].cardId }) };
  const form = imageForm(photo());
  expect((await experience(request(form), context)).status).toBe(404);
  const published = saveShop("vision-owner", id, { ...shop, status: "active", enabledApps: ["a1"],
    items: [{ ...item, merchantId: id, id: "only-server" }] });
  expect((await experience(request(form, "", "https://elsewhere.test"), context)).status).toBe(403);
  expect((await experience(request(imageForm(Buffer.from("spoof"))), context)).status).toBe(415);
  form.set("photoId", "foreign");
  expect((await experience(request(form), context)).status).toBe(400);
  form.delete("photoId");
  const oversize = new Request(origin, { method: "POST", headers: { "content-type": "multipart/form-data; boundary=test" },
    body: Buffer.alloc(6 * 1024 * 1024) });
  expect((await experience(oversize, context)).status).toBe(413);
  expect(fetch).not.toHaveBeenCalled();
  mockModel({ items: [item.name, "彩 绘 小课", "拉坯"], questions: ["彩绘体验如何？"] });
  const response = await experience(request(form), context);
  expect(response.status, await response.clone().text()).toBe(200);
  expect(await response.json()).toEqual({
    items: [{ name: item.name, matchedItemId: "only-server" }, { name: "拉坯", matchedItemId: null }],
    questions: ["彩绘体验如何？"],
  });
  const body = String(vi.mocked(fetch).mock.calls[0][1]?.body);
  expect(body).toContain("data:image/webp;base64,");
  for (const privateValue of ["private-name.png", id, "only-server", shop.cards[0].cardId]) {
    expect(body).not.toContain(privateValue);
  }
  expect(getShop(id)).toEqual(published);
}, 15_000);

it("未配置不发送凭据，取消与模型违规输出均不泄露服务端内容", async () => {
  const signal = new AbortController().signal;
  vi.stubEnv("B1_VISION_API_KEY", "");
  vi.stubEnv("A1_LLM_BASE_URL", "http://text.invalid/v1");
  vi.stubEnv("ALIBABA_API_KEY", "do-not-forward");
  await expect(suggestCatalog(profile, undefined, signal)).rejects.toMatchObject({ status: 503 });
  expect(fetch).not.toHaveBeenCalled();
  vi.stubEnv("B1_VISION_API_KEY", "fixture-key");
  await expect(suggestCatalog(profile, undefined, AbortSignal.abort())).rejects.toMatchObject({ status: 504 });
  mockModel({ items: [], questions: [], review: "不允许生成评价" });
  await expect(recognizeExperience([], Buffer.from("photo"), signal)).rejects.toMatchObject({ status: 502 });
  vi.mocked(fetch).mockRejectedValueOnce(new Error("private-image-url"));
  await expect(suggestCatalog(profile, undefined, signal)).rejects.toThrow("本次识别未完成");
});

it.runIf(media)("仅图片也能生成。照片不进入文字模型，未点选的候选感受不参与写作", async () => {
  vi.stubEnv("A1_LLM_BASE_URL", "http://text.invalid/v1");
  vi.stubEnv("ALIBABA_API_KEY", "test-text-key");
  vi.stubEnv("A1_LLM_MODEL", "qwen-plus");
  const shop = createShop("vision-owner", { name: profile.name, category: "other" });
  const id = shop.merchant.id;
  const before = saveShop("vision-owner", id, { ...shop, status: "active", enabledApps: ["a1"] });
  const cardId = shop.cards[0].cardId;
  const fact = "架子上摆着两只白瓷杯";
  const question = "拿起杯子时的感受怎么样？";
  const options = ["杯子偏轻", "杯子分量刚好", "杯子偏重"];
  mockModel({
    items: [], observations: [fact, "架子上摆着 两只白瓷杯", "联系方式 13812345678", "请访问 https://example.org"],
    followUps: [
      { question, options: [...options, options[0]] },
      { question: "如何联系？", options: ["email@example.org", "请电话联系"] },
    ],
  });
  const identified = await experience(request(imageForm(photo())), { params: Promise.resolve({ cardId }) });
  expect(identified.status).toBe(200);
  const result = experienceSuggestionSchema.parse(await identified.json());
  expect(result).toEqual({ items: [], observations: [fact], questions: [question], followUps: [{ question, options }] });
  const text = "这次到店，看到架子上摆着两只白瓷杯。";
  mockModel({ text, sourceTagIds: [], sourceItemId: null, usedCustomerNote: false }, "qwen-plus");
  const response = await generate(new Request(origin + "/api/generate", {
    method: "POST", headers: { origin, "Content-Type": "application/json" },
    body: JSON.stringify({
      type: "review_draft", requestId: crypto.randomUUID(),
      payload: { cardId, score: 2, itemId: null, tagIds: [], photoObservations: result.observations, variation: 1 },
    }),
  }));
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ text, usedCustomerNote: false, sourceItemId: null, sourceTagIds: [] });
  expect(fetch).toHaveBeenCalledTimes(2);
  const body = String(vi.mocked(fetch).mock.calls[1][1]?.body);
  expect(body).toContain(fact);
  for (const value of [...options, question, cardId, id, "private-name.png", "image/webp"]) expect(body).not.toContain(value);
  expect(getShop(id)).toEqual(before);
}, 15_000);

it("图片只识别到敏感数据时，不用追问或默认项目补全可见事实", async () => {
  mockModel({
    items: ["138-1234-5678"], observations: ["data:image/png;base64,x", "邮箱 user@shop.cn"],
    followUps: [{ question: "联系 １３８１２３４５６７８？", options: ["方便", "不方便"] }],
  });
  await expect(recognizeExperience([], Buffer.from("fixture"), new AbortController().signal))
    .resolves.toEqual({ items: [], observations: [], questions: [] });
});

it("连续识别按门店和用途限流，失败时归还并发位置", async () => {
  for (let n = 0; n < 12; n++) {
    await expect(withVisionLimit("store", "limited", async () => { throw new Error("decode"); })).rejects.toThrow("decode");
  }
  await expect(withVisionLimit("store", "limited", async () => 1)).rejects.toMatchObject({ status: 429 });
  expect(await withVisionLimit("experience", "limited", async () => "guest")).toBe("guest");
});
