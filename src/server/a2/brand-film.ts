/** 在模型生成的原片上叠加片尾品牌原件，保留原音与时长。 */
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getShopByCard } from "@/server/shops/store";
import { getA2ShopPhotos, getA2ShopPhotoPath } from "@/server/shops/a2-photos";
import { mediaCommand, probe, requireVisual } from "@/server/media/processing";
import { A2Error } from "./http";

/** 按可用宽度保留多行文字，供 FFmpeg 以纯文本方式绘制。 */
export function wrapCaption(text: string, columns: number): string {
  return text.split(/\r?\n/u).map(line => {
    let width = 0;
    let out = "";
    for (const char of line) {
      const step = char.codePointAt(0)! > 255 ? 2 : 1;
      if (width + step > columns && width) { out += "\n"; width = 0; }
      out += char;
      width += step;
    }
    return out;
  }).join("\n");
}

/** 片尾品牌从原图和登记店名合成，不进入生成提示词。 */
export async function applyA2Brand(sourcePath: string, shopCard: string, targetPath: string,
  overlay: { shopName: boolean; logoPhotoId?: string }): Promise<void> {
  const photos = getA2ShopPhotos(shopCard);
  const shop = getShopByCard(shopCard)!;
  if (overlay.logoPhotoId && !photos.some(photo => photo.id === overlay.logoPhotoId && photo.a2Role === "logo")) {
    throw new A2Error(422, "片尾标识已被门店停用。");
  }
  const info = await probe(sourcePath);
  const visual = requireVisual(info, "video");
  const duration = Number(info.format?.duration);
  if (!(duration > 0)) throw new A2Error(422, "无法读取原片时长。");
  const dir = await mkdtemp(join(tmpdir(), "a2-brand-"));
  try {
    const on = "enable='gte(t," + Math.max(0, duration - 2).toFixed(3) + ")'";
    const inputs = ["-threads", "2", "-i", sourcePath];
    const filters: string[] = [];
    let video = "[0:v]";
    if (overlay.logoPhotoId) {
      inputs.push("-i", getA2ShopPhotoPath(shopCard, overlay.logoPhotoId));
      const box = Math.max(32, Math.round(visual.width! * 0.23));
      filters.push("[1:v]scale=" + box + ":" + box + ":force_original_aspect_ratio=decrease,format=rgba[mark]",
        video + "[mark]overlay=x=(W-w)/2:y=(H-h)/2:" + on + "[logo]");
      video = "[logo]";
    }
    if (overlay.shopName) {
      const file = join(dir, "name.txt");
      await writeFile(file, wrapCaption(shop.merchant.name, 32));
      filters.push(video + "drawtext=textfile=" + file + ":expansion=none:font='Noto Sans CJK SC':fontsize=" +
        Math.max(18, Math.round(visual.width! * 0.05)) +
        ":fontcolor=white:borderw=2:bordercolor=black@0.6:x=(w-tw)/2:y=h*0.72-th/2:" + on + "[brand]");
      video = "[brand]";
    }
    if (!filters.length) throw new A2Error(422, "未设置片尾内容。");
    await mediaCommand("ffmpeg", ["-hide_banner", "-nostdin", "-loglevel", "error", "-protocol_whitelist", "file,pipe",
      ...inputs, "-filter_complex_threads", "2", "-filter_complex", filters.join(";"), "-map", video,
      "-map", "0:a?", "-c:a", "copy", "-c:v", "libx264", "-threads", "2", "-crf", "19", "-preset", "veryfast",
      "-pix_fmt", "yuv420p", "-movflags", "+faststart", "-y", targetPath]);
  } finally { await rm(dir, { recursive: true, force: true }); }
}
