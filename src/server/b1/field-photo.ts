/** B1 现场照片的本地归一化、按授权调用的视觉识别与原件版本绑定。旧资料只保留下载能力。 */
import "server-only";
import { execFile, type ExecFileException } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { FIELD_PHOTO_LIMIT, type FieldPhotoEvidence } from "@/domain/b1/field-photo";
import { getB1VisionProcessConfig } from "@/config/runtime";
import { detectMedia, encodePhoto, probe, requireVisual, withMediaSlot } from "@/server/media/processing";
import { ShopError } from "@/server/shops/http";
import { withShopDb } from "@/server/shops/store";
import { writeChat } from "./chat-store";
import { shopDatasourceId } from "./host-datasource";
import { reserveGenerationIn } from "./private-inputs";
import { referencedFile, type FieldFile } from "./run-field-store";

type Scope = { owner: string; shop: string; sessionId: string };
const coord = z.number().int().min(0).max(1000);
const observedSchema = z.object({
  status: z.enum([
    /** 已有可复核的识别回执。 */
    "analyzed",
    /** 本次没有可用回执，不能当作照片内容为空。 */
    "unavailable",
  ]),
  observations: z.array(z.object({ text: z.string().min(1).max(180), box: z.tuple([coord, coord, coord, coord]) })).max(10),
  visibleText: z.array(z.string().max(180)).max(18),
  limitations: z.array(z.string().max(400)).max(4),
});
type Observation = z.infer<typeof observedSchema>;

/** 图片副本和识别内容仅依赖不可变原件，删除原件时同步清除。不保存提问、店铺或其他附件的内容。 */
function photoSchema(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS b1_photo_versions(
    file TEXT PRIMARY KEY REFERENCES b1_workspace_items(id) ON DELETE CASCADE, image BLOB NOT NULL, result TEXT)`);
}

/** 返回不能识别的真实原因，避免把错误视为未发现文字。 */
function unavailable(message: string): Observation {
  return { status: "unavailable", observations: [], visibleText: [], limitations: [message] };
}

/** 用内容签名检查格式，只解码一帧并移除原始元数据，绝不改写资料空间原件。 */
async function normalize(bytes: Buffer, dir: string, image: string, signal: AbortSignal): Promise<void> {
  if (!bytes.length || bytes.length > FIELD_PHOTO_LIMIT) throw new ShopError(413, "请选择 16 MiB 以内的非空照片。");
  const { kind, format } = detectMedia(bytes);
  if (kind !== "image") throw new ShopError(415, "现场照片支持 JPEG、PNG 或 WebP。");
  const input = join(dir, "source");
  await writeFile(input, bytes, { mode: 0o600, signal });
  requireVisual(await probe(input, format), "image");
  signal.throwIfAborted();
  await encodePhoto(input, format, image, 1600);
}

/** 外部视觉取证仅传归一化照片和固定任务，发出请求前复核权限并占用本店服务预算。 */
async function observe(image: string, file: FieldFile, signal: AbortSignal): Promise<Observation> {
  const runtime = getB1VisionProcessConfig();
  if (!runtime) return unavailable("照片已收录，当前未配置视觉服务，尚未识别画面。");
  const reserved = writeChat(
    /** 归一化期间若会话停止、文件撤销或租约转移，不能发出外部请求。 */
    (db: DatabaseSync): boolean => {
      file.check(db);
      return reserveGenerationIn(db);
    },
  );
  if (!reserved) return unavailable("照片已收录，今天的图像识别额度已用完。");
  const args = ["-I", join(process.cwd(), "scripts/b1-field-photo/read_photo.py"), image];
  try {
    const output = await new Promise<string>(
      /** 只采集受限的结构化结果，取消和超时均结束该识别进程。 */
      (resolve: (value: string) => void, reject: (reason: unknown) => void): void => {
        const worker = execFile(/* turbopackIgnore: true */ runtime.python, args, {
          env: runtime.env, signal, timeout: 80_000, killSignal: "SIGKILL", maxBuffer: 100_000, encoding: "utf8",
        },
        /** 不向模型或浏览器透传含服务配置的脚本错误。 */
        (error: ExecFileException | null, stdout: string): void => error ? reject(error) : resolve(stdout));
        worker.stdin?.on("error", reject);
        worker.stdin?.end("核对这张照片中可见的文字、标识、位置与遮挡。");
      },
    );
    return observedSchema.parse(JSON.parse(output));
  } catch (error) {
    signal.throwIfAborted();
    const missing = error instanceof Error && "code" in error && error.code === "ENOENT";
    return unavailable(missing ? "照片已收录，现场识别组件尚未安装。" : "照片已收录，本次视觉识别未完成，可稍后重试。");
  }
}

/** 每个原件仅缓存可复用的成功取证。未允许外部处理时只读取已有结果或生成本地缩略图。 */
export async function inspectFieldPhoto(
  file: FieldFile, shop: string, sessionId: string, external: boolean, signal: AbortSignal,
): Promise<FieldPhotoEvidence> {
  const photoId = file.item.id;
  if (!file.item.mime.startsWith("image/")) throw new ShopError(415, "请使用照片文件。");
  const localOnly = unavailable("本轮未授权外部识别，这张照片尚无本地识别结果。");
  const cached = withShopDb(
    /** 先校验文件仍然有效，再按版本读取图像和本地识别回执。 */
    (db: DatabaseSync): Observation | Uint8Array | null => {
      file.check(db);
      photoSchema(db);
      const row = db.prepare(`SELECT result,CASE WHEN result IS NULL AND ? THEN image END AS preview
        FROM b1_photo_versions WHERE file=?`).get(Number(external), photoId);
      if (row?.result) return observedSchema.parse(JSON.parse(String(row.result)));
      if (row?.preview instanceof Uint8Array) return row.preview;
      return row && !external ? localOnly : null;
    },
  );
  const query = new URLSearchParams({ sessionId, photoId });
  const url = `/api/merchant/shops/${encodeURIComponent(shop)}/diagnosis/chat/photo?${query}`;
  const base = { photoId, uploadedAt: file.item.updatedAt, url };
  if (cached && !(cached instanceof Uint8Array)) return { kind: "photo", ...base, ...cached };
  const dir = await mkdtemp(join(tmpdir(), "b1-field-photo-"));
  try {
    const image = join(dir, "现场照片.webp");
    if (cached) await writeFile(image, cached, { mode: 0o600, signal });
    else await withMediaSlot(
      /** 限制并行解码的数量，限制仅作用于本地处理。 */
      (): Promise<void> => normalize(file.bytes(), dir, image, signal),
    );
    signal.throwIfAborted();
    const observation = external ? await observe(image, file, signal) : localOnly;
    const bytes = cached ?? await readFile(image, { signal });
    signal.throwIfAborted();
    writeChat(
      /** 缓存与授权复核同事务完成，失败不能覆盖此前已经取得的有效结果。 */
      (db: DatabaseSync): void => {
        file.check(db);
        db.prepare(`INSERT INTO b1_photo_versions(file,image,result) VALUES(?,?,?)
          ON CONFLICT(file) DO UPDATE SET result=excluded.result WHERE result IS NULL`)
          .run(photoId, bytes, observation.status === "analyzed" ? JSON.stringify(observation) : null);
      },
    );
    return { kind: "photo", ...base, ...observation };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** 仅按当前会话引用回看照片。旧原生照片在旧资料退役前仍需核对原数据源绑定。 */
export function readFieldPhoto(scope: Scope, photoId: string): Response {
  if (!z.uuid().safeParse(photoId).success || !z.uuid().safeParse(scope.sessionId).success) throw new ShopError(400, "现场照片链接格式无效。");
  const { owner, shop, sessionId } = scope;
  const bytes = withShopDb(
    /** 不允许仅凭工作区文件编号直接下载其他会话的照片。 */
    (db: DatabaseSync): Uint8Array | undefined => {
      const exists = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?");
      let row;
      if (exists.get("b1_photo_versions") && referencedFile(db, owner, shop, sessionId, "photo", photoId, photoId)) {
        row = db.prepare("SELECT image FROM b1_photo_versions WHERE file=?").get(photoId);
      } else if (exists.get("b1_field_photos")) {
        row = db.prepare(`SELECT p.image FROM b1_field_photos p JOIN b1_host_sessions s ON s.id=p.session
          JOIN shops h ON h.id=s.shop AND h.owner=s.owner WHERE p.id=? AND s.id=? AND s.shop=? AND s.owner=? AND s.datasource=?`)
          .get(photoId, sessionId, shop, owner, shopDatasourceId(shop) ?? null);
      }
      return row?.image instanceof Uint8Array ? row.image : undefined;
    },
  );
  if (!bytes) throw new ShopError(404, "这张照片不在当前会话中。");
  return new Response(new Uint8Array(bytes), { headers: { "Content-Type": "image/webp", "Cache-Control": "private, no-store" } });
}
