/** 门店配置和顾客端共用一次性请求。图片先在浏览器缩放并去除原文件名和元数据。 */
"use client";

import { useEffect, useRef, useState } from "react";
import type { z } from "zod";
import { VISION_MAX_EDGE, VISION_TIMEOUT, VISION_UPLOAD_LIMIT } from "@/domain/vision/schema";

/** 重新绘制为 JPEG，浏览器无法处理时保留手动输入，不回退上传带位置等信息的原始文件。 */
export async function prepareVisionImage(file: File): Promise<Blob> {
  if (!file.size || file.size > 25 * 1024 * 1024) throw new Error("请选择不超过 25 MiB 的图片。");
  const src = URL.createObjectURL(file);
  try {
    const image = new Image();
    image.src = src;
    await image.decode();
    const width = image.naturalWidth, height = image.naturalHeight;
    if (!width || !height || width * height > 50_000_000) throw new Error();
    const ratio = Math.min(1, VISION_MAX_EDGE / Math.max(width, height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(width * ratio));
    canvas.height = Math.max(1, Math.round(height * ratio));
    const context = canvas.getContext("2d");
    if (!context) throw new Error();
    context.fillStyle = "#ffffff";
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    const result = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, "image/jpeg", 0.9));
    if (!result?.size || result.size > VISION_UPLOAD_LIMIT) throw new Error();
    return result;
  } catch {
    throw new Error("无法处理这张图片，请改用其他 JPEG、PNG 或 WebP 图片。");
  } finally { URL.revokeObjectURL(src); }
}

/** 切换素材或关闭时立即作废待发送的照片与未完成的响应。 */
export function useRecognition<T>(endpoint: string, schema: z.ZodType<T>) {
  const current = useRef<AbortController | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => () => {
    current.current?.abort();
    current.current = null;
  }, [endpoint]);

  function cancel(): void {
    current.current?.abort();
    current.current = null;
    setBusy(false);
    setError("");
  }

  async function run(form: FormData, file: File | undefined, receive: (result: T) => void) {
    if (current.current) return;
    const controller = new AbortController();
    current.current = controller;
    const timer = window.setTimeout(() => controller.abort(), VISION_TIMEOUT + 15_000);
    setBusy(true);
    setError("");
    try {
      if (file) form.set("file", await prepareVisionImage(file), "photo.jpg");
      controller.signal.throwIfAborted();
      const response = await fetch(endpoint, { method: "POST", body: form, signal: controller.signal, cache: "no-store" });
      const body = await response.json().catch(() => null);
      if (current.current !== controller) return;
      if (!response.ok) throw new Error(typeof body?.error === "string" ? body.error : "暂时无法识别，请稍后重试。");
      const parsed = schema.safeParse(body);
      if (!parsed.success) throw new Error("识别结果无效，请重试或手动填写。");
      receive(parsed.data);
    } catch (cause) {
      if (current.current === controller) {
        setError(controller.signal.aborted ? "图片识别超时，请稍后重试。" :
          cause instanceof Error && !(cause instanceof TypeError) ? cause.message : "无法连接识别服务，可继续手动填写。");
      }
    } finally {
      window.clearTimeout(timer);
      if (current.current === controller) {
        current.current = null;
        setBusy(false);
      }
    }
  }
  return { busy, run, cancel, error, setError };
}
