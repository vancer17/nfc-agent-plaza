import { ShopError } from "@/server/shops/http";

export function imageMimeFromBytes(bytes:Buffer):string {
  let mime: string;
  if (bytes.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"))) mime = "image/png";
  else if (bytes.subarray(0, 3).equals(Buffer.from("ffd8ff", "hex"))) mime = "image/jpeg";
  else if (bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP") mime = "image/webp";
  else throw new ShopError(422, "图片格式无效。");
  return mime;
}
