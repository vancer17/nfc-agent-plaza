/** A1 门店照片和 A2 个人素材共用的有界解码、图像验证及缩放。 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { RequestError as MediaError, boundedBody } from "@/server/request";

const exec = promisify(execFile);
const FILE_LIMIT = 25 * 1024 * 1024;

interface MediaProbe {
  streams: { codec_type: string; width?: number; height?: number; nb_frames?: string }[];
  format?: { duration?: string };
}

/** 用文件签名固定解复用器，不使用客户端声称的文件类型或路径。 */
export function detectMedia(bytes: Buffer): { kind: "image" | "video"; format: string } {
  if (bytes.length > 12 && bytes.toString("ascii", 4, 8) === "ftyp") return { kind: "video", format: "mov" };
  if (bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return { kind: "image", format: "png_pipe" };
  if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return { kind: "image", format: "jpeg_pipe" };
  if (bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP") return { kind: "image", format: "webp_pipe" };
  throw new MediaError(415, "请选择 JPEG、PNG、WebP 图片或 MP4、MOV 视频。");
}

/** 固定可执行程序和参数数组，禁止网络输入并设置转码占用上限。 */
export async function mediaCommand(command: "ffprobe" | "ffmpeg", args: string[]): Promise<string> {
  try {
    return (await exec(command, args, { timeout: command === "ffprobe" ? 10_000 : 120_000,
      maxBuffer: 256 * 1024, killSignal: "SIGKILL", encoding: "utf8" })).stdout;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new MediaError(503, "本机媒体处理工具尚未就绪。");
    throw new MediaError(422, "无法处理此媒体，请检查文件是否损坏或尝试较短的片段。");
  }
}

/** 读取图像尺寸、视频时长及正规化后的帧数。 */
export async function probe(file: string, format?: string): Promise<MediaProbe> {
  const output = await mediaCommand("ffprobe", ["-v", "error", "-protocol_whitelist", "file,pipe",
    ...(format ? ["-f", format] : []), "-show_entries", "stream=codec_type,width,height,nb_frames:format=duration", "-of", "json", file]);
  return JSON.parse(output) as MediaProbe;
}

/** 按请求实际长度读取单个非空文件，供门店照片和顾客素材共同使用。 */
export async function readUploadFile(request: Request): Promise<File> {
  const type = request.headers.get("content-type") || "";
  if (!type.toLowerCase().startsWith("multipart/form-data;")) throw new MediaError(415, "请选择要上传的素材。");
  const body = await boundedBody(request, FILE_LIMIT + 64 * 1024);
  let form: FormData;
  try { form = await new Response(new Uint8Array(body), { headers: { "Content-Type": type } }).formData(); }
  catch { throw new MediaError(400, "上传表单格式无效。"); }
  const file = form.get("file");
  if (file === null || typeof file === "string" || !file.size || form.getAll("file").length !== 1) throw new MediaError(422, "请选择一个非空文件。");
  if (file.size > FILE_LIMIT) throw new MediaError(413, "单个文件最大为 25 MiB。");
  return file;
}

/** 校验实际解码得到的画面像素，视频与图片沿用各自的上限。 */
export function requireVisual(metadata: MediaProbe, kind: "image" | "video") {
  const visual = metadata.streams.find((stream) => stream.codec_type === "video");
  if (!visual?.width || !visual.height || visual.width > 16384 || visual.height > 16384 ||
      visual.width * visual.height > (kind === "image" ? 50 : 18) * 1_000_000) {
    throw new MediaError(422, "缺少可用画面或媒体尺寸过大。");
  }
  return visual;
}

/** 强制使用已识别的图片解码器，只输出一帧，移除原始元数据。 */
export async function encodePhoto(input: string, format: string, output: string, longest: number, even = false): Promise<void> {
  const scale = `scale=w='min(${longest},iw)':h='min(${longest},ih)':force_original_aspect_ratio=decrease${even ? ":force_divisible_by=2" : ""},setsar=1`;
  await mediaCommand("ffmpeg", ["-hide_banner", "-nostdin", "-loglevel", "error", "-protocol_whitelist", "file,pipe", "-f", format,
    "-threads", "2", "-i", input, "-map", "0:v:0", "-map_metadata", "-1", "-map_chapters", "-1", "-filter_threads", "2",
    "-frames:v", "1", "-an", "-vf", scale, "-c:v", "libwebp", "-quality", "85", "-threads", "2", output]);
}

let activeUploads = 0;

/** 上传文件和解码共用两个处理位置，结束或失败都归还。 */
export async function withMediaSlot<T>(run: () => Promise<T>): Promise<T> {
  if (activeUploads >= 2) throw new MediaError(429, "媒体处理正在忙，请稍后重试。");
  activeUploads++;
  try { return await run(); }
  finally { activeUploads--; }
}
