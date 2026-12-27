// @vitest-environment node
/** 从 POST 到百炼 SDK 均走真实逻辑，只替换供应商的 HTTP 响应。 */
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ReviewGenerationResultSchema, type ReviewDraftRequest } from "@/domain/a1/schema";
import { createShop, saveShop } from "@/server/shops/store";
import { POST } from "./route";

const media = ["ffmpeg", "ffprobe"].every(tool => spawnSync(tool, ["-version"], { stdio: "ignore" }).status === 0);
const requestId = crypto.randomUUID();
let directory: string;
let cardId: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "a1-stream-"));
  vi.stubEnv("SHOP_DATA_DIR", directory);
  vi.stubEnv("ALIBABA_API_KEY", "text-test");
  vi.stubEnv("A1_LLM_BASE_URL", "http://text.invalid/v1");
  vi.stubEnv("A1_LLM_MODEL", "qwen-plus");
  vi.stubEnv("B1_VISION_API_KEY", "vision-test");
  vi.stubEnv("B1_VISION_BASE_URL", "http://vision.invalid/v1");
  vi.stubEnv("B1_VISION_MODEL", "qwen3-vl-plus");
  vi.stubGlobal("fetch", vi.fn());
  const shop = createShop("test", { name: "长风陶艺", category: "other" });
  cardId = saveShop("test", shop.merchant.id, {
    ...shop, status: "active", enabledApps: ["a1"],
    facts: [{ id: "service", dimension: "服务", label: "服务", itemId: null, enabled: true }],
  }).cards[0].cardId;
});

afterEach(() => {
  rmSync(directory, { recursive: true, force: true });
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

function input(fields: Partial<ReviewDraftRequest["payload"]> = {}) {
  return JSON.stringify({
    type: "review_draft", requestId,
    payload: { cardId, score: 3, tagIds: [], itemId: null, variation: 1, ...fields },
  });
}

function photoForm(bytes: Buffer, data = input()) {
  const form = new FormData();
  form.set("request", data);
  form.set("file", new File([new Uint8Array(bytes)], "private-name.png", { type: "image/png" }));
  return form;
}

function request(body: string | FormData, signal?: AbortSignal) {
  const headers = new Headers({ origin: "http://localhost", accept: "application/x-ndjson" });
  if (typeof body === "string") headers.set("Content-Type", "application/json");
  return POST(new Request("http://localhost/api/generate", { method: "POST", body, headers, signal }));
}

async function events(response: Response) {
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toContain("application/x-ndjson");
  expect(response.headers.get("cache-control")).toContain("no-store");
  expect(response.headers.get("x-accel-buffering")).toBe("no");
  return (await response.text()).trim().split("\n").map(line => JSON.parse(line));
}

/** 每段为上游模型的一次增量，包含可能尚未闭合的 JSON 字符串。 */
function modelStream(...parts: string[]) {
  const chunks = parts.map((content, i) => {
    const chunk = {
      id: "chatcmpl-test", object: "chat.completion.chunk", created: 1, model: "qwen",
      choices: [{ index: 0, delta: { content }, finish_reason: i === parts.length - 1 ? "stop" : null }],
    };
    return "data: " + JSON.stringify(chunk) + "\n\n";
  });
  vi.mocked(fetch).mockResolvedValueOnce(new Response(chunks.join("") + "data: [DONE]\n\n", {
    headers: { "Content-Type": "text/event-stream" },
  }));
}

it.runIf(media).each([
  { score: 3, tagIds: [], customerNote: undefined },
  { score: 2, tagIds: ["service"], customerNote: "上色有点难" },
])("照片搭配素材 %o 时，预览和成稿来自同一次视觉模型请求", async fields => {
  const bytes = execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "color=c=blue:s=96x96",
    "-frames:v", "1", "-threads", "1", "-f", "image2pipe", "-c:v", "png", "-"]);
  const text = "这个蓝色还挺显眼的。";
  const suggestions = ["上色挺容易", "上色有点难"];
  modelStream('{"text":"这个蓝色', '还挺显眼的。",', '"suggestions":' + JSON.stringify(suggestions) + "}");
  const result = await events(await request(photoForm(bytes, input(fields))));
  expect(result.slice(0, -1)).toEqual([{ type: "preview", text: "这个蓝色" }, { type: "preview", text }]);
  expect(result.at(-1).type).toBe("result");
  expect(ReviewGenerationResultSchema.parse(result.at(-1).draft)).toMatchObject({
    kind: "review_draft", requestId, text, fallback: false, suggestions,
  });
  expect(fetch).toHaveBeenCalledTimes(1);
  const [url, init] = vi.mocked(fetch).mock.calls[0];
  expect(String(url)).toBe("http://vision.invalid/v1/chat/completions");
  const payload = String(init?.body);
  const body = JSON.parse(payload);
  expect(body).toMatchObject({ stream: true, model: "qwen3-vl-plus" });
  const context = JSON.parse(body.messages.at(-1).content.find((part: { type: string }) => part.type === "text").text);
  expect(context.评分).toBe(fields.score);
  expect(context.顾客自己说的).toBe(fields.customerNote);
  expect(context.顾客勾选的体验.map((tag: { id: string }) => tag.id)).toEqual(fields.tagIds);
  expect(payload).toContain("data:image/webp;base64,");
  expect(payload).toContain("长风陶艺");
  expect(payload).not.toContain("private-name.png");
}, 15000);

it("只有中性话题时使用文字模型，去重并滤掉链接，不把候选当评价", async () => {
  const suggestions = ["讲得很细", "等了很久"];
  modelStream(JSON.stringify({ text: "", suggestions: [...suggestions, "讲得很细", "https://example.org"] }));
  const result = await events(await request(input({ tagIds: ["service"] })));
  expect(result).toEqual([{ type: "result", draft: { kind: "review_suggestions", requestId, suggestions } }]);
  expect(fetch).toHaveBeenCalledTimes(1);
  const [url, init] = vi.mocked(fetch).mock.calls[0];
  expect(String(url)).toBe("http://text.invalid/v1/chat/completions");
  expect(JSON.parse(String(init?.body))).toMatchObject({ stream: true, model: "qwen-plus" });
});

it("已选感受后拒绝空正文或重复追问，允许重试并只交付最终稿", async () => {
  const experienceDetails = ["老师讲得细", "等得有点久"];
  const suggestions = ["很耐心", "没耐心"];
  const data = input({ experienceDetails });
  modelStream(JSON.stringify({ text: "", suggestions }));
  expect(await events(await request(data))).toMatchObject([{ type: "error", code: "invalid_draft", status: 502 }]);
  const text = "虽然等得有点久，但老师讲得挺细的。";
  modelStream(JSON.stringify({ text, suggestions }));
  const result = await events(await request(data));
  expect(result.at(-1).draft).toMatchObject({ kind: "review_draft", text });
  expect(result.at(-1).draft).not.toHaveProperty("suggestions");
});

it("来源混入感受文字、重复或未选编号时，保留正文且只回传已选标签 ID", async () => {
  const text = "老师讲得挺细的，就是等了好一会儿。";
  modelStream(JSON.stringify({ text, sourceTagIds: ["老师讲得细", "service", "等了很久", "service", "unknown"] }));
  const result = await events(await request(input({
    tagIds: ["service"], experienceDetails: ["老师讲得细", "等了很久"],
  })));
  expect(result.at(-1).draft).toMatchObject({ text, sourceTagIds: ["service"] });
});

it("上游返回不完整的正文时，以错误结束，不交付半截草稿", async () => {
  modelStream('{"text":"等了半天');
  const result = await events(await request(input({ customerNote: "等太久" })));
  expect(result).toMatchObject([
    { type: "preview", text: "等了半天" },
    { type: "error", code: "invalid_draft", status: 502 },
  ]);
  expect(fetch).toHaveBeenCalledTimes(1);
});

it("正文含联系方式时不展示预览或交付结果", async () => {
  modelStream(JSON.stringify({ text: "详情请联系 13812345678" }));
  const result = await events(await request(input({ customerNote: "等太久" })));
  expect(result).toMatchObject([{ type: "error", code: "invalid_draft", status: 502 }]);
  expect(JSON.stringify(result)).not.toContain("13812345678");
  expect(fetch).toHaveBeenCalledTimes(1);
});

it("不向顾客透出供应商错误详情，不重试或补写草稿", async () => {
  vi.mocked(fetch).mockResolvedValueOnce(Response.json({ error: { message: "private-provider-error" } }, { status: 503 }));
  const result = await events(await request(input({ customerNote: "等太久" })));
  expect(result).toMatchObject([{ type: "error", code: "model_unavailable", status: 503 }]);
  expect(JSON.stringify(result)).not.toContain("private-provider-error");
  expect(fetch).toHaveBeenCalledTimes(1);
});

it.each(["关闭请求", "停止读取"])("%s后同时取消供应商请求", async mode => {
  const ready = Promise.withResolvers<AbortSignal>();
  vi.mocked(fetch).mockImplementationOnce((_url, init) => new Promise<Response>((_resolve, reject) => {
    const signal = init!.signal!;
    ready.resolve(signal);
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  }));
  const controller = new AbortController();
  const response = await request(input({ customerNote: "等太久" }), controller.signal);
  const upstream = await ready.promise;
  expect(upstream.aborted).toBe(false);
  if (mode === "关闭请求") {
    controller.abort();
    expect(await response.text()).toBe("");
  } else {
    await response.body!.cancel();
  }
  expect(upstream.aborted).toBe(true);
  expect(fetch).toHaveBeenCalledTimes(1);
});

it("不将伪装成 PNG 的文件发送给模型", async () => {
  const result = await events(await request(photoForm(Buffer.from("not a photo"))));
  expect(result).toMatchObject([{ type: "error", code: "invalid_material", status: 415 }]);
  expect(fetch).not.toHaveBeenCalled();
});

it.each(["request", "file"])("重复提交 %s 字段时在开流前拒绝请求", async field => {
  const form = photoForm(Buffer.from("unused"));
  form.append(field, form.get(field)!);
  const response = await request(form);
  expect(response.status).toBe(400);
  expect(await response.json()).toEqual({ error: expect.any(String) });
  expect(fetch).not.toHaveBeenCalled();
});
