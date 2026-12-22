/** 校验单条遮挡媒体消息。头部与图像共用一个 WebSocket 消息边界，禁止跨帧复用框。 */
import { analysisJpegHeader as observed, jpegHeader } from "@/domain/monitor";

/** 已验证的画面和可选的当帧实测框。 */
export type JpegPacket = {
  info: ReturnType<typeof observed.parse>;
  image: Blob;
};

/**
 * 只接受受限大小的 JSON 行和紧随其后的完整 JPEG。
 * @param raw 二进制媒体消息
 * @param analysis 当前窗口是否已申请行人观测
 * @returns 仅本次绘制可消费的帧
 */
export function parseJpeg(raw: unknown, analysis: boolean): JpegPacket {
  if (!(raw instanceof ArrayBuffer) || raw.byteLength > 524288 + 32768) throw new Error("媒体帧过大");
  const bytes = new Uint8Array(raw);
  const end = bytes.subarray(0, 32768).indexOf(10);
  if (end < 1) throw new Error("缺少帧头");
  const header: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, end)));
  const info = (analysis ? observed : jpegHeader).parse(header);
  const image = bytes.subarray(end + 1);
  if (image.length !== info.length || image[0] !== 255 || image[1] !== 216 ||
    image.at(-2) !== 255 || image.at(-1) !== 217) throw new Error("图像不完整");
  return { info, image: new Blob([image], { type: "image/jpeg" }) };
}
