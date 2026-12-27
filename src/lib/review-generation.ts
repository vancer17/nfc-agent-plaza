/** 评价起草只向门店服务提交一次。中途显示的文字不作为可复制或可保存的最终稿。 */
"use client";

import { prepareVisionImage } from "@/components/vision/use-recognition";
import { countGraphemes, DRAFT_MAX_LENGTH } from "@/domain/a1/draft-text";
import { ReviewGenerationResultSchema, type ReviewDraftRequest, type ReviewGenerationResult } from "@/domain/a1/schema";
import { VISION_TIMEOUT } from "@/domain/vision/schema";

interface RequestOptions {
  photo?: File;
  signal: AbortSignal;
  onPreview: (text: string) => void;
}

/** 弱引用只复用同一份文件在当前页面的转码结果，不存储原图或评价。 */
const prepared = new WeakMap<File, Blob>();
const streamType = "application/x-ndjson";

export class ReviewGenerationError extends Error {
  constructor(readonly code: string, readonly status: number, message: string) {
    super(message);
    this.name = "ReviewGenerationError";
  }
}

function invalidDraft(): ReviewGenerationError {
  return new ReviewGenerationError("invalid_draft", 502, "评价内容不完整，请重新生成。");
}

function responseError(data: unknown, status: number): ReviewGenerationError {
  const body = data && typeof data === "object" ? data : {};
  const code = "code" in body && typeof body.code === "string" ? body.code : "model_unavailable";
  const message = "error" in body && typeof body.error === "string" && body.error.trim();
  return new ReviewGenerationError(code, status, message || "评价生成服务暂时不可用，请稍后重试。");
}

/** 网络分块可能截断 UTF-8 字符或包含多个事件。只有唯一的完整终态才允许进入编辑页。 */
async function readStream(response: Response, { signal, onPreview }: RequestOptions): Promise<unknown> {
  if (!response.body) throw invalidDraft();
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener("abort", cancel, { once: true });
  let buffer = "", size = 0, done = false;
  let result: unknown;
  try {
    while (!done) {
      const chunk = await reader.read();
      signal.throwIfAborted();
      done = chunk.done;
      size += chunk.value?.byteLength ?? 0;
      if (size > 512 * 1024) throw invalidDraft();
      buffer += decoder.decode(chunk.value, { stream: !done });
      const lines = buffer.split("\n");
      buffer = done ? "" : lines.pop()!;
      for (const line of lines) {
        signal.throwIfAborted();
        if (!line.trim()) continue;
        if (result !== undefined) throw invalidDraft();
        const event: unknown = JSON.parse(line);
        if (!event || typeof event !== "object" || !("type" in event)) throw invalidDraft();
        if (event.type === "preview" && "text" in event && typeof event.text === "string") {
          if (event.text.length > 4096 || countGraphemes(event.text) > DRAFT_MAX_LENGTH) throw invalidDraft();
          onPreview(event.text);
        } else if (event.type === "result" && "draft" in event) {
          result = event.draft;
        } else if (event.type === "error") {
          throw responseError(event, "status" in event && typeof event.status === "number" ? event.status : 502);
        } else throw invalidDraft();
      }
    }
    return result;
  } catch (error) {
    if (error instanceof ReviewGenerationError) throw error;
    throw invalidDraft();
  } finally {
    signal.removeEventListener("abort", cancel);
    if (!done) cancel();
    reader.releaseLock();
  }
}

async function generate(input: ReviewDraftRequest, options: RequestOptions): Promise<ReviewGenerationResult> {
  const { signal, photo } = options;
  const headers: Record<string, string> = { Accept: streamType };
  const json = JSON.stringify(input);
  let body: FormData | string = json;
  if (photo) {
    let image = prepared.get(photo);
    if (!image) {
      try { image = await prepareVisionImage(photo); }
      catch (error) {
        throw new ReviewGenerationError("invalid_photo", 422, error instanceof Error ? error.message : "请更换图片。");
      }
      signal.throwIfAborted();
      prepared.set(photo, image);
    }
    body = new FormData();
    body.set("request", json);
    body.set("file", image, "photo.jpg");
  } else headers["Content-Type"] = "application/json";

  signal.throwIfAborted();
  const response = await fetch("/api/generate", { method: "POST", headers, body, signal, cache: "no-store" });
  signal.throwIfAborted();
  const type = response.headers?.get?.("content-type")?.split(";")[0].trim().toLowerCase();
  let data: unknown;
  if (type === streamType) data = await readStream(response, options);
  else {
    try { data = await response.json(); }
    catch { data = null; }
  }
  signal.throwIfAborted();
  if (!response.ok) throw responseError(data, response.status);
  const parsed = ReviewGenerationResultSchema.safeParse(data);
  if (!parsed.success || parsed.data.requestId !== input.requestId ||
    (parsed.data.kind === "review_draft" && (parsed.data.fallback || !parsed.data.text.trim()))) throw invalidDraft();
  return parsed.data;
}

/** 取消和超时覆盖图片解码、请求、流读取三个阶段，不能中断的解码在结束后也不会发起请求。 */
export async function requestReviewDraft(input: ReviewDraftRequest, options: RequestOptions): Promise<ReviewGenerationResult> {
  const controller = new AbortController();
  const { signal } = controller;
  const abort = () => controller.abort();
  const timer = setTimeout(abort, options.photo ? VISION_TIMEOUT + 15_000 : 20_000);
  options.signal.addEventListener("abort", abort, { once: true });
  try {
    options.signal.throwIfAborted();
    const stopped = new Promise<never>((_, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
    return await Promise.race([generate(input, { ...options, signal }), stopped]);
  } catch (error) {
    if (options.signal.aborted) throw new ReviewGenerationError("cancelled", 499, "已取消本次生成。");
    if (signal.aborted) throw new ReviewGenerationError("model_timeout", 504, "生成超时，请稍后重试。");
    if (error instanceof ReviewGenerationError) throw error;
    throw new ReviewGenerationError("network_error", 0, "暂时无法连接评价服务，请重试。");
  } finally {
    options.signal.removeEventListener("abort", abort);
    clearTimeout(timer);
  }
}
