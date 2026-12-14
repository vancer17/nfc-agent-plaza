/** 按保存版本导出私人作品，复用编辑器的入点、构图、字幕、片段音量和 30fps 时间线。 */
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getA2Assets } from "@/config/a2-samples";
import { A2_FPS, type A2Shot } from "@/domain/a2/model";
import { mediaCommand, probe, withMediaSlot } from "@/server/media/processing";
import { recordA2Entry } from "./entry-scope";
import { A2Error } from "./http";
import { mediaPath, ownedAsset, withLibrary } from "./library";
import { wrapCaption } from "./brand-film";

const WIDTH = 720;
const HEIGHT = 1280;

function frameFilter(shot: A2Shot): string {
  if (shot.fit === "contain") {
    return `scale=${WIDTH}:${HEIGHT}:force_original_aspect_ratio=decrease:force_divisible_by=2,pad=${WIDTH}:${HEIGHT}:(ow-iw)/2:(oh-ih)/2:color=0x171c26`;
  }
  return `scale=${WIDTH}:${HEIGHT}:force_original_aspect_ratio=increase:force_divisible_by=2,crop=${WIDTH}:${HEIGHT}:(iw-ow)*${(shot.focusX ?? 50) / 100}:(ih-oh)*${(shot.focusY ?? 50) / 100}`;
}

/** 所有素材均从已校验的当前门店清单或当前顾客的私有索引中定位。 */
export async function exportWork(owner: string, id: string, entryCardId: string | null = null): Promise<Response> {
  const row = withLibrary(db => db.prepare("SELECT card, name, shots FROM records WHERE owner=? AND id=? AND kind='work'").get(owner, id)) as { card: string; name: string; shots: string } | undefined;
  if (!row) throw new A2Error(404, "未找到此设备已保存的作品。");
  const shop = recordA2Entry(row.card,entryCardId).shop;
  const samples = getA2Assets(shop.a2SamplePack);
  const shots = JSON.parse(row.shots) as A2Shot[];
  return withMediaSlot(async () => {
    const dir = await mkdtemp(join(tmpdir(), "a2-cut-"));
    try {
      const inputs: string[] = [];
      const filters: string[] = [];
      const pairs: string[] = [];
      for (const [i, shot] of shots.entries()) {
        if (!shot.assetId) throw new A2Error(422, "请先补齐作品的镜头素材。");
        const sample = samples.find(asset => asset.id === shot.assetId);
        const asset = sample ?? ownedAsset(owner, shot.assetId);
        const path = sample ? join(process.cwd(), "public", sample.url) : mediaPath(asset.id, asset.kind);
        const duration = (shot.durationFrames / A2_FPS).toFixed(8);
        inputs.push("-protocol_whitelist", "file,pipe", "-threads", "1");
        if (asset.kind === "image") inputs.push("-loop", "1", "-framerate", String(A2_FPS));
        else if (shot.startFrame > 0) inputs.push("-ss", (shot.startFrame / A2_FPS).toFixed(8));
        inputs.push("-t", duration, "-i", path);
        let video = `[${i}:v]fps=${A2_FPS},trim=end_frame=${shot.durationFrames},setpts=PTS-STARTPTS,${frameFilter(shot)},setsar=1,format=yuv420p`;
        if (shot.text) {
          const title = shot.textStyle === "title";
          const file = join(dir, i + ".txt");
          await writeFile(file, wrapCaption(shot.text, title ? 25 : 36), { mode: 0o600 });
          video += `,drawtext=textfile=${file}:expansion=none:font='Noto Sans CJK SC':fontsize=${title ? 47 : 34}:fontcolor=white:borderw=2:bordercolor=black@0.7:x=(w-tw)/2:y=${title ? "(h-th)/2" : "h*0.87-th"}`;
        }
        filters.push(video + `[v${i}]`);
        const hasAudio = !shot.muted && asset.kind === "video" && (await probe(path)).streams.some(stream => stream.codec_type === "audio");
        const audio = hasAudio ? `[${i}:a:0]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,apad` : "anullsrc=r=48000:cl=stereo";
        filters.push(`${audio},atrim=duration=${duration},asetpts=PTS-STARTPTS[a${i}]`);
        pairs.push(`[v${i}][a${i}]`);
      }
      filters.push(pairs.join("") + `concat=n=${shots.length}:v=1:a=1[outv][outa]`);
      const target = join(dir, "work.mp4");
      await mediaCommand("ffmpeg", ["-hide_banner", "-nostdin", "-loglevel", "error", ...inputs, "-filter_complex_threads", "2",
        "-filter_complex", filters.join(";"), "-map", "[outv]", "-map", "[outa]", "-c:v", "libx264", "-threads", "2",
        "-preset", "veryfast", "-crf", "21", "-c:a", "aac", "-b:a", "128k", "-movflags", "+faststart", target]);
      const bytes = new Uint8Array(await readFile(target));
      return new Response(bytes, { headers: { "Content-Type": "video/mp4", "Content-Length": String(bytes.byteLength),
        "Content-Disposition": "attachment; filename=short-film.mp4; filename*=UTF-8''" + encodeURIComponent(row.name + ".mp4").replace(/'/gu, "%27") } });
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
}
