/** 门店和顾客端共用的图片校验与转码。原图和清理后的图片只在本次请求中使用。 */
import "server-only";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { VISION_MAX_EDGE, VISION_UPLOAD_LIMIT, storeProfileSchema } from "@/domain/vision/schema";
import { boundedBody, RequestError } from "@/server/request";
import { detectMedia, encodePhoto, probe, requireVisual, withMediaSlot } from "@/server/media/processing";
import { readShopImage } from "@/server/shops/photos";

/** 在解码前限制请求总长度，禁止重复字段和非预期的照片来源。 */
async function readForm(request: Request, allowed: string[]): Promise<FormData> {
  const type = request.headers.get("content-type") || "";
  if (!type.toLowerCase().startsWith("multipart/form-data;")) throw new RequestError(415, "请重新选择图片。");
  const bytes = await boundedBody(request, VISION_UPLOAD_LIMIT + 160 * 1024);
  try {
    const form = await new Response(new Uint8Array(bytes), { headers: { "Content-Type": type } }).formData();
    const fields = Array.from(form.keys());
    if (new Set(fields).size === fields.length && fields.every(key => allowed.includes(key))) return form;
  } catch { /* 统一返回格式错误，不暴露原始表单。 */ }
  throw new RequestError(400, "图片或资料格式无效，请重新选择。");
}

/** 浏览器压缩仅用于降低上传量，服务端再次检查真实图片格式、像素、单帧及元数据。 */
export async function normalizeVisionImage(file: FormDataEntryValue | null): Promise<Buffer> {
  if (!file || typeof file === "string" || !file.size) throw new RequestError(422, "请选择一张图片。");
  if (file.size > VISION_UPLOAD_LIMIT) throw new RequestError(413, "图片过大，请换一张较小的图片。");
  return withMediaSlot(async () => {
    const bytes = Buffer.from(await file.arrayBuffer());
    const { kind, format } = detectMedia(bytes);
    if (kind !== "image") throw new RequestError(415, "仅支持 JPEG、PNG 和 WebP 图片。");
    const dir = await mkdtemp(join(tmpdir(), "plaza-vision-"));
    try {
      const original = join(dir, "original");
      const normalized = join(dir, "input.webp");
      await writeFile(original, bytes, { mode: 0o600 });
      requireVisual(await probe(original, format), "image");
      await encodePhoto(original, format, normalized, VISION_MAX_EDGE);
      return await readFile(normalized);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
}

export async function readExperienceInput(request: Request) {
  return normalizeVisionImage((await readForm(request, ["file"])).get("file"));
}

/** 先拆出请求并校验门店、素材和频率，之后再进入解码队列。 */
export async function readReviewForm(request: Request) {
  const form = await readForm(request, ["request", "file"]);
  const data = form.get("request");
  const file = form.get("file");
  if (typeof data !== "string" || !file || typeof file === "string" || !file.size) {
    throw new RequestError(422, "请重新选择图片或移除图片后继续。");
  }
  if (Buffer.byteLength(data) > 64 * 1024 || file.size > VISION_UPLOAD_LIMIT) {
    throw new RequestError(413, "照片或文字超出大小限制。");
  }
  return { data, file };
}

/** 只读本店预览图，允许商家使用已上传但未保存的相册照片。无来源图时只分析文字资料。 */
export async function readStoreInput(request: Request, owner: string, shopId: string) {
  const form = await readForm(request, ["file", "profile", "photoId"]);
  const photoId = form.get("photoId");
  if (photoId !== null && (!photoId || typeof photoId !== "string" || form.has("file"))) {
    throw new RequestError(422, "请一次选择一张图片。");
  }
  let source: unknown;
  try { source = JSON.parse(String(form.get("profile"))); }
  catch { throw new RequestError(400, "门店资料格式无效。"); }
  const profile = storeProfileSchema.safeParse(source);
  if (!profile.success) throw new RequestError(422, "请检查门店名称、简介和本店项目。");
  let image: Buffer | undefined;
  if (photoId) {
    const response = await readShopImage(shopId, photoId, request, owner);
    image = Buffer.from(await response.arrayBuffer());
  } else if (form.has("file")) image = await normalizeVisionImage(form.get("file"));
  return { profile: profile.data, image };
}
