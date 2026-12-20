/** 浏览器本地识别。扫码相机帧和用户选择的原图均不上传，解码器静态资源来自本站。 */
import { invitationLink } from "@/domain/federation";
import { LinkError } from "./client";

/** 解码前限制 PNG 字节、像素与帧数，避免创建超大画布。 */
export async function validatePng(file: File): Promise<void> {
  const invalid = new LinkError(400, "请提供不超过 2 MB、420 万像素的单帧 PNG 原图。");
  if (file.size > 2 * 1024 * 1024 || file.size < 45) throw invalid;
  const bytes = new DataView(await file.arrayBuffer());
  if (bytes.getUint32(0) !== 0x89504e47 || bytes.getUint32(4) !== 0x0d0a1a0a ||
      bytes.getUint32(8) !== 13 || bytes.getUint32(12) !== 0x49484452) throw invalid;
  const width = bytes.getUint32(16), height = bytes.getUint32(20);
  if (!width || !height || Math.max(width, height) > 4096 || width * height > 4194304) throw invalid;
  for (let offset = 8; offset + 12 <= file.size; offset += 12 + bytes.getUint32(offset)) {
    const kind = bytes.getUint32(offset + 4);
    if (kind === 0x6163544c) throw invalid; // acTL 动画控制块
    if (kind === 0x49454e44 && offset + 12 === file.size) return; // IEND 文件结束块
  }
  throw invalid;
}

/** 按白底合成透明像素，仅接收单个产品邀请。相机画面暂时无可读码时继续对焦。 */
export async function decode(source: HTMLVideoElement | ImageBitmap): Promise<string | null> {
  const video = source instanceof HTMLVideoElement;
  const width = video ? source.videoWidth : source.width;
  const height = video ? source.videoHeight : source.height;
  if (!width || !height) return null;
  const scale = Math.min(1, 2048 / Math.sqrt(width * height), 4096 / Math.max(width, height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.floor(width * scale);
  canvas.height = Math.floor(height * scale);
  const context = canvas.getContext("2d", { alpha: false });
  if (!context) throw new LinkError(400, "此浏览器不支持扫码，请粘贴邀请。");
  context.fillStyle = "#fff";
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.drawImage(source, 0, 0, canvas.width, canvas.height);
  const pixels = context.getImageData(0, 0, canvas.width, canvas.height);
  const { prepareZXingModule, readBarcodes } = await import("zxing-wasm/reader");
  prepareZXingModule({ overrides: { locateFile: decoderUrl } });
  const codes = await readBarcodes(pixels, { formats: ["QRCode"], maxNumberOfSymbols: 2 });
  if (!codes.length && video) return null;
  if (codes.length !== 1) throw new LinkError(400, "请确保画面中只有一个清晰的邀请二维码。");
  const result = invitationLink.safeParse(new TextDecoder().decode(codes[0].bytes));
  if (!result.success) throw new LinkError(400, "未识别到门店互联邀请，请检查二维码。");
  return result.data;
}

/** 始终加载随安装包分发的解码器，阻断默认的第三方 CDN 请求。 */
function decoderUrl(): string {
  return new URL("zxing-wasm/reader/zxing_reader.wasm", import.meta.url).href;
}
