/** 从顾客端验证单次图文请求、逐行增量预览、完整终态及取消边界。 */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { prepareVisionImage } from "@/components/vision/use-recognition";
import type { ReviewDraftRequest, ReviewDraftResponse } from "@/domain/a1/schema";
import { requestReviewDraft } from "./review-generation";

vi.mock("@/components/vision/use-recognition", () => ({ prepareVisionImage: vi.fn() }));

const input: ReviewDraftRequest = {
  type: "review_draft", requestId: crypto.randomUUID(),
  payload: { cardId: "ABC123", itemId: null, tagIds: [], customerNote: "等太久", score: 3, variation: 1 },
};
const draft: ReviewDraftResponse = {
  kind: "review_draft", requestId: input.requestId, fallback: false, sourceTagIds: [], sourceItemId: null,
  style: "natural", text: "等太久了。",
};
const preview = { type: "preview", text: "等" };
const last = { type: "result", draft };
const headers = { "Content-Type": "application/x-ndjson; charset=utf-8" };
const onPreview = vi.fn();
const send = vi.fn<typeof fetch>();
const options = () => ({ signal: new AbortController().signal, onPreview });
const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value) + "\n");

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubGlobal("fetch", send);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("无图提交原 JSON，兼容无流的旧响应", async () => {
  send.mockResolvedValueOnce(Response.json(draft));
  await expect(requestReviewDraft(input, options())).resolves.toEqual(draft);
  expect(send).toHaveBeenCalledWith("/api/generate", expect.objectContaining({
    method: "POST", headers: { Accept: "application/x-ndjson", "Content-Type": "application/json" },
    body: JSON.stringify(input),
  }));
  expect(onPreview).not.toHaveBeenCalled();
});

it("未标注内容类型时按旧版 JSON 校验响应，身份不符的草稿不能交付", async () => {
  send.mockResolvedValueOnce({ ok: true, status: 200, json: async () => draft } as Response)
    .mockResolvedValueOnce(Response.json({ ...draft, requestId: crypto.randomUUID() }));
  await expect(requestReviewDraft(input, options())).resolves.toEqual(draft);
  await expect(requestReviewDraft(input, options())).rejects.toMatchObject({ code: "invalid_draft" });
});

it("同一张图片换稿只需转码一次，单个表单仅上传清理后的 JPEG 和当次素材", async () => {
  const photo = new File(["original"], "个人照片.png", { type: "image/png" });
  vi.mocked(prepareVisionImage).mockResolvedValue(new Blob(["clean"], { type: "image/jpeg" }));
  for (const variation of [1, 2]) {
    const current = { ...input, requestId: crypto.randomUUID(), payload: { ...input.payload, variation } };
    send.mockResolvedValueOnce(Response.json({ ...draft, requestId: current.requestId }));
    await requestReviewDraft(current, { ...options(), photo });
    const [path, init] = send.mock.calls[variation - 1];
    expect(path).toBe("/api/generate");
    expect(init?.headers).toEqual({ Accept: "application/x-ndjson" });
    const form = init?.body as FormData;
    expect(Array.from(form.keys())).toEqual(["request", "file"]);
    expect(form.get("request")).toBe(JSON.stringify(current));
    expect(form.get("file")).toMatchObject({ name: "photo.jpg", type: "image/jpeg", size: 5 });
  }
  expect(prepareVisionImage).toHaveBeenCalledOnce();
  expect(send).toHaveBeenCalledTimes(2);
});

it("中文跨字节分块可立即预览，粘包及缺少末尾换行不影响终态校验", async () => {
  const bytes = encode(preview);
  const arrived = Promise.withResolvers<void>();
  onPreview.mockImplementationOnce(() => arrived.resolve());
  let stream!: ReadableStreamDefaultController<Uint8Array>;
  send.mockResolvedValueOnce(new Response(new ReadableStream({ start(controller) { stream = controller; } }), { headers }));
  const pending = requestReviewDraft(input, options());
  stream.enqueue(bytes.slice(0, -4));
  stream.enqueue(bytes.slice(-4));
  await arrived.promise;
  expect(onPreview).toHaveBeenCalledWith("等");
  stream.enqueue(new TextEncoder().encode(JSON.stringify({ ...preview, text: "等太久" }) + "\r\n" + JSON.stringify(last)));
  stream.close();
  await expect(pending).resolves.toEqual(draft);
  expect(onPreview.mock.calls).toEqual([["等"], ["等太久"]]);
});

it("素材不足时可将模型建议作为独立终态，不当作可复制的正文", async () => {
  const choices = { kind: "review_suggestions", requestId: input.requestId, suggestions: ["有点久", "挺快的"] };
  send.mockResolvedValueOnce(new Response(encode({ type: "result", draft: choices }), { headers }));
  await expect(requestReviewDraft(input, options())).resolves.toEqual(choices);
  expect(onPreview).not.toHaveBeenCalled();
});

it("请求错配、回退、伪造帧、截断或重复终态不能交付", async () => {
  for (const events of [
    [preview], [preview, { ...last, draft: { ...draft, requestId: crypto.randomUUID() } }],
    [{ ...last, draft: { ...draft, fallback: true } }], [{ ...preview, text: "很".repeat(201) }],
    [last, last], [last, preview], [preview, "{"], [{ type: "unknown" }], ["x".repeat(512 * 1024 + 1)],
  ]) {
    const content = events.map(event => typeof event === "string" ? event : JSON.stringify(event)).join("\n");
    send.mockResolvedValueOnce(new Response(content, { headers }));
    await expect(requestReviewDraft(input, options())).rejects.toMatchObject({ status: 502, code: "invalid_draft" });
  }
});

it("保留服务端普通响应和流式错误的状态、错误码和友好文案", async () => {
  const failure = { status: 409, code: "unchanged_draft", error: "内容未变化" };
  send.mockResolvedValueOnce(Response.json(failure, { status: 409 }))
    .mockResolvedValueOnce(new Response(encode({ type: "error", ...failure }), { headers }));
  for (let i = 0; i < 2; i++) {
    await expect(requestReviewDraft(input, options())).rejects.toMatchObject({
      status: 409, code: "unchanged_draft", message: "内容未变化",
    });
  }
});

it("转码失败或转码中途取消均不上传文件", async () => {
  const photo = new File(["raw"], "test.png");
  const controller = new AbortController();
  const late = Promise.withResolvers<Blob>();
  vi.mocked(prepareVisionImage).mockRejectedValueOnce(new Error("换张图")).mockReturnValueOnce(late.promise);
  await expect(requestReviewDraft(input, { ...options(), photo })).rejects.toMatchObject({ code: "invalid_photo" });
  const pending = requestReviewDraft(input, { signal: controller.signal, photo, onPreview });
  controller.abort();
  await expect(pending).rejects.toMatchObject({ code: "cancelled" });
  late.resolve(new Blob(["clean"]));
  await late.promise;
  expect(send).not.toHaveBeenCalled();
});

it("等待下一帧时取消会终止读取，不继续接收预览", async () => {
  const controller = new AbortController();
  const cancel = vi.fn();
  onPreview.mockImplementationOnce(() => controller.abort());
  send.mockResolvedValueOnce(new Response(new ReadableStream({
    start(stream) { stream.enqueue(encode(preview)); stream.enqueue(encode(preview)); },
    cancel,
  }), { headers }));
  await expect(requestReviewDraft(input, { signal: controller.signal, onPreview })).rejects.toMatchObject({ code: "cancelled" });
  expect(onPreview).toHaveBeenCalledOnce();
  expect(cancel).toHaveBeenCalledOnce();
});

it("响应迟迟不返回时中止请求，允许前端提示超时", async () => {
  vi.useFakeTimers();
  send.mockReturnValueOnce(new Promise(() => {}));
  const check = expect(requestReviewDraft(input, options())).rejects.toMatchObject({ code: "model_timeout", status: 504 });
  await vi.advanceTimersByTimeAsync(20_001);
  await check;
  expect(send.mock.calls[0][1]?.signal?.aborted).toBe(true);
});
