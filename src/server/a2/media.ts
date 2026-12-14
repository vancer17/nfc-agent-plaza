/** A2 上传边界：检查真实容器、限制资源、剥离元数据并生成浏览器可播放的私有预览。 */
import { randomUUID } from "node:crypto";
import { mkdtemp, open, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Readable } from "node:stream";
import { A2Error } from "./http";
import { detectMedia, encodePhoto, mediaCommand, probe, readUploadFile, requireVisual, withMediaSlot } from "@/server/media/processing";
import { dataRoot, insertAsset, mediaPath, ownedAsset } from "./library";

/** 接受单份文件，临时文件始终清除，只有已完成且已登记的输出可访问。 */
async function processUpload(owner: string, request: Request) {
  const file = await readUploadFile(request);
  const bytes = Buffer.from(await file.arrayBuffer());
  const { kind, format } = detectMedia(bytes);
  const dir = await mkdtemp(join(dataRoot(), "upload-"));
  const input = join(dir, "source");
  const id = "usr_" + randomUUID();
  const output = join(dir, kind === "image" ? "image.webp" : "clip.mp4");
  try {
    await writeFile(input, bytes, { mode: 0o600 });
    const metadata = await probe(input, format);
    requireVisual(metadata, kind);
    const seconds = Number(metadata.format?.duration);
    if (kind === "video" && (!Number.isFinite(seconds) || seconds <= 0 || seconds > 60.01)) throw new A2Error(422, "请上传不超过 60 秒且时长有效的视频。");
    if (kind === "image") {
      await encodePhoto(input, format, output, 1280, true);
    } else {
      const scale = "scale=w='min(1280,iw)':h='min(1280,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2,setsar=1";
      await mediaCommand("ffmpeg", ["-hide_banner", "-nostdin", "-loglevel", "error", "-protocol_whitelist", "file,pipe", "-f", format,
        "-threads", "2", "-i", input, "-map", "0:v:0", "-map_metadata", "-1", "-map_chapters", "-1", "-filter_threads", "2",
        "-map", "0:a:0?", "-vf", scale + ",fps=30", "-t", "60", "-c:v", "libx264", "-pix_fmt", "yuv420p",
        "-preset", "veryfast", "-crf", "23", "-c:a", "aac", "-ac", "2", "-movflags", "+faststart", "-threads", "2", output]);
    }
    const normalized = await probe(output);
    const video = normalized.streams.find((s) => s.codec_type === "video");
    const frames = kind === "video" ? Number(video?.nb_frames) : null;
    if (!video?.width || !video.height || (frames !== null && (!Number.isInteger(frames) || frames < 1))) throw new A2Error(422, "生成的预览无法读取，请更换文件再试。");
    const name = file.name.replaceAll("\\", "/").split("/").pop()?.replace(/\p{Cc}/gu, "").trim().slice(0, 100) || "我的素材";
    const size = (await stat(output)).size;
    const target = mediaPath(id, kind);
    await rename(output, target);
    try { return insertAsset(owner, { id, name, kind, width: video.width, height: video.height, frames, bytes: size }); }
    catch (error) { await rm(target, { force: true }); throw error; }
  } finally { await rm(dir, { recursive: true, force: true }); }
}

/** 通过共用媒体处理位置上传顾客私有素材。 */
export function upload(owner: string, request: Request) {
  return withMediaSlot(() => processUpload(owner, request));
}

/** 支持视频拖动发出的单段 Range 请求，同时逐次检查拥有者。 */
export async function readMedia(owner: string, id: string, request: Request): Promise<Response> {
  const row = ownedAsset(owner, id), file = mediaPath(row.id, row.kind);
  return readMediaFile(file,request,new Headers({"Content-Type":row.kind==="video"?"video/mp4":"image/webp"}));
}

export async function readMediaFile(file:string,request:Request,headers:Headers):Promise<Response> {
  const handle = await open(file, "r");
  const { size } = await handle.stat();
  let from = 0, to = size - 1;
  const range = request.headers.get("range");
  headers.set("Accept-Ranges","bytes");
  if (range) {
    const parts = /^bytes=(\d*)-(\d*)$/u.exec(range);
    if (!parts || (!parts[1] && !parts[2])) {
      await handle.close();
      return new Response(null, { status: 416, headers: { "Content-Range": "bytes */" + size } });
    }
    from = parts[1] ? Number(parts[1]) : Math.max(0, size - Number(parts[2]));
    to = parts[1] && parts[2] ? Math.min(size - 1, Number(parts[2])) : size - 1;
    if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from > to || from >= size) {
      await handle.close();
      return new Response(null, { status: 416, headers: { "Content-Range": "bytes */" + size } });
    }
    headers.set("Content-Range", "bytes " + from + "-" + to + "/" + size);
  }
  headers.set("Content-Length", String(to - from + 1));
  if (request.method === "HEAD") {
    await handle.close();
    return new Response(null, { status: range ? 206 : 200, headers });
  }
  const body = Readable.toWeb(handle.createReadStream({ start: from, end: to })) as ReadableStream<Uint8Array>;
  return new Response(body, { status: range ? 206 : 200, headers });
}
