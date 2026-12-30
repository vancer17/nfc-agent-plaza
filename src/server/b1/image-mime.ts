/** B1 图片内容校验。仅按实际签名和图块结构判断格式，供投递和成果发行共用。 */
import { ShopError } from "@/server/shops/http";

/** 校验上传图片的真实类型，防止扩展名代替格式检查。 */
export function imageMimeFromBytes(bytes:Buffer):string {
  let mime: string;
  if (bytes.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"))) mime = "image/png";
  else if (bytes.subarray(0, 3).equals(Buffer.from("ffd8ff", "hex"))) mime = "image/jpeg";
  else if (bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP") mime = "image/webp";
  else throw new ShopError(422, "图片格式无效。");
  return mime;
}

/** PNG 解码器会只返回动图的首帧。首个图像数据块前若有动画控制块，拒绝将局部画面当成静态原件。 */
export function staticPng(bytes: Buffer): boolean {
  let offset = 8;
  // 每一步跳过整块数据及其长度、类型与校验值，避免扫描像素内容或无界处理畸形分块。
  for (let index = 0; index < 4096 && offset + 12 <= bytes.length; index++) {
    const type = bytes.toString("latin1", offset + 4, offset + 8);
    if (type === "acTL") return false;
    if (type === "IDAT") return true;
    offset += 12 + bytes.readUInt32BE(offset);
  }
  return false;
}
