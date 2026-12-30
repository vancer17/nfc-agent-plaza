/** C1 商户创作桌协议。时间区间均为左闭右开的毫秒数，素材和版本按当前门店授权。 */
import { z } from "zod";
import { variantsSchema, saveBrandSchema, renameBrandSchema, deleteBrandSchema, type StudioBrand } from "./variants.ts";
import type { A2Asset } from "@/domain/a2/model";

/** 每个创作会话可同时使用的素材上限。 */
export const studioAssetLimit = 12;
/** 一轮创作指令的最大字符数。 */
export const studioPromptLimit = 4000;

/** 作品中由商户明确授权的音频。原件路径只由服务端解析。 */
export interface StudioMusic { id:string; name:string; url:string; durationMs:number }
const soundMs = z.number().int().min(0).max(600000);
const level = z.object({startMs:soundMs,endMs:soundMs,volume:z.number().int().min(0).max(100)}).strict();
/** 预览与重开版本共用一份声音参数，零音量移除独立配乐。 */
export const soundSchema = z.object({
  denoise:z.boolean(), normalize:z.boolean(), duck:z.boolean(), muteOriginal:z.boolean().optional(),
  startMs:soundMs.optional(), endMs:soundMs.optional(), offsetMs:soundMs.optional(),
  fadeInMs:soundMs.optional(), fadeOutMs:soundMs.optional(), levels:z.array(level).max(8).optional(),
  musicId:z.string().regex(/^music_[0-9a-f-]{36}$/).optional(), volume:z.number().int().min(0).max(100),
}).strict();
/** 音频处理快照。 */
export type StudioSound = z.infer<typeof soundSchema>;

/** 试听仅在当前作品中保留最近一次，不分配版本号。 */
export interface StudioMix { version:number; url:string; sound:StudioSound }

/** 配乐窗口和局部音量按成片定位，只有起播偏移量相对于原曲。客户端与提交接口共用范围检查。 */
export function mixIssue(sound: StudioSound, durationMs: number, trackMs?: number): string {
  const start = sound.startMs ?? 0, end = sound.endMs ?? durationMs;
  if (!sound.musicId || !sound.volume) {
    return start || sound.endMs || sound.offsetMs || sound.fadeInMs || sound.fadeOutMs || sound.levels?.length
      ? "请先选择配乐并设置音量。" : "";
  }
  if (!trackMs || (sound.offsetMs ?? 0) >= trackMs) return "起播位置需在原曲时长内。";
  if (start >= end || end > durationMs) return "请在成片内设置配乐起止时间。";
  if ((sound.fadeInMs ?? 0) + (sound.fadeOutMs ?? 0) > end - start) return "淡入和淡出的总时长不能超过配乐区间。";
  let cursor = start;
  for (const part of sound.levels ?? []) {
    if (part.startMs < cursor || part.startMs >= part.endMs || part.endMs > end)
      return "请在配乐区间内依次设置局部音量，区间不能重叠。";
    cursor = part.endMs;
  }
  return "";
}

/** 一份可独立修改的发布草稿。所有时间对应当前预览成片，单位毫秒。 */
export const publicationSchema = z.object({
  title: z.string().max(80), xhs: z.string().max(4000), moments: z.string().max(4000),
  coverMs: z.number().int().nonnegative(), candidates: z.array(z.number().int().nonnegative()).max(5),
  showTitle: z.boolean(),
}).strict();
/** 发布页编辑和只读助手建议共用的字段。 */
export type StudioPublication = z.infer<typeof publicationSchema>;

/** 正在预览的字幕或镜头，服务器从指定版本查找其真实范围。 */
export const referenceSchema = z.object({
  version: z.number().int().positive(),
  kind: z.enum(["clip", "subtitle", "generated"]),
  id: z.string().min(1).max(180),
}).strict();

/** 请求由浏览器生成去重标识，首轮不传会话编号，后续由查询参数承载。 */
export const studioActionSchema = z.discriminatedUnion("action", [
  variantsSchema, saveBrandSchema, renameBrandSchema, deleteBrandSchema,
  z.object({
    action: z.literal("create"),
    requestId: z.uuid(),
    prompt: z.string().trim().min(1).max(studioPromptLimit),
    assetIds: z.array(z.string().min(1).max(180)).max(studioAssetLimit),
    baseVersion: z.number().int().positive().nullable(),
    reference: referenceSchema.optional(),
    candidateId: z.string().regex(/^[cg]-[0-9a-f-]{36}$/).optional(),
    resumeAssetId: z.string().regex(/^g-[0-9a-f-]{36}$/).optional(),
    readOnly: z.boolean().optional(),
    onlySelected: z.boolean().optional(),
    publish: z.boolean().optional(),
    sound: soundSchema.optional(), soundPreview: z.literal(true).optional(),
    /** 仅从声音面板发起一次明确的文生音乐试听。 */
    musicPreview:z.literal(true).optional(),
    speech: z.discriminatedUnion("action", [
      z.object({action:z.literal("transcribe"),cloud:z.literal(true).optional()}).strict(),
      z.object({action:z.literal("edit"),lines:z.array(z.object({
        id:z.string().min(1).max(180),text:z.string().trim().min(1).max(500),deleted:z.boolean().optional(),
      }).strict()).min(1).max(500)}).strict(),
    ]).optional(),
    previewVersion: z.number().int().positive().optional(),
    transcriptVersion: z.number().int().positive().optional(),
  }).strict(),
  z.object({action: z.literal("approve"), requestId: z.uuid(), quoteId: z.uuid()}).strict(),
  z.object({action: z.literal("decline"), requestId: z.uuid(), quoteId: z.uuid()}).strict(),
  z.object({action: z.literal("stop"), requestId: z.uuid()}).strict(),
  z.object({action: z.literal("adopt"), version: z.number().int().positive()}).strict(),
  z.object({action: z.literal("branch"), version: z.number().int().positive()}).strict(),
]);

/** 客户端和路由共用校验后的指令类型。 */
export type StudioAction = z.infer<typeof studioActionSchema>;
/** 输入框附加的局部修改目标。 */
export type StudioReference = z.infer<typeof referenceSchema>;
/** 工作台可直接预览的同店原片。 */
export interface StudioSource { asset: A2Asset; jobId: string; workId: string; createdAt: string }
/** 单个成片片段与原始素材的对应区间。 */
export interface StudioClip {
  id: string; assetId: string; startMs: number; endMs: number;
  sourceStartMs: number; sourceEndMs: number; label: string;
}
/** 可以单独引用的新增字幕。 */
export interface StudioSubtitle { id: string; text: string; startMs: number; endMs: number }
/** 供应商有独立费用的附加创作类型。 */
export const generatedKind = z.enum(["illustration", "decoration", "transition", "voice", "effect", "music"]);
/** 只公开本次报价的内容与估算上限，不接收客户端单价和供应商请求参数。 */
export interface StudioQuote {
  rate?: string; id: string; kind: z.infer<typeof generatedKind> | "transcript"; description: string; costFen: number; currency: "CNY";
}
/** 当前版本可以预览、引用的附加素材，使用独立鉴权地址。 */
export interface StudioGenerated {
  id: string; kind: z.infer<typeof generatedKind>; url: string; name: string;
  durationMs?: number; width?: number; height?: number;
}
/** 时间线上的画面、转场和文字效果以原镜头或字幕的稳定编号为目标。 */
export interface StudioEffect { kind: string; targetId: string; durationMs: number }
/** 按升序展示的真实成片版本。 */
export interface StudioVersion {
  version: number; parentVersion: number | null; createdAt: string;
  /** 对话剪辑的创作思路和后续建议。实际入轨情况以交付回执为准。 */
  creativeNote?: string;
  url: string; downloadUrl: string; durationMs: number; width: number; height: number;
  logoId?: string; transcript?: StudioSubtitle[]; sound?: StudioSound; hasForeground?: boolean;
  clips: StudioClip[]; subtitles: StudioSubtitle[]; editable: boolean; effects?: StudioEffect[]; generated?: StudioGenerated[];
}
/** 一次对话，失败、停止和仅回复时不分配版本。 */
export interface StudioTurn {
  batch?: {requestId:string; ordinal:number; count:number};
  requestId: string; prompt: string; reply: string; createdAt: string;
  /** 已交付候选独立于成片版本，不会因稍后的改稿被覆盖。 */
  candidates?: StudioGenerated[];
  candidateId?: string;
  quote?: StudioQuote;
  recovery?: { id: string; asset?: StudioGenerated };
  status: "queued" | "running" | "confirming" | "stopped" | "failed" | "completed";
  version: number | null; baseVersion: number | null; assetIds: string[];
  reference?: StudioReference;
  soundPreview?: boolean; publish?: boolean; publication?: StudioPublication; speech?: "transcribe" | "edit";
  readOnly?: boolean; previewVersion?: number; transcriptVersion?: number; onlySelected?: boolean;
}
/** 当前门店的项目入口。 */
export interface StudioSummary { id: string; title: string; updatedAt: string }
/** 同一作品可以有多份草稿，仅采用动作改变默认成片。 */
export interface StudioSession extends StudioSummary {
  mix?: StudioMix;
  music?: StudioMusic[];
  assets: A2Asset[]; turns: StudioTurn[]; versions: StudioVersion[];
  adoptedVersion: number | null; baseVersion: number | null;
}
/** 创作桌首次打开或读写一次操作后的完整视图。 */
export interface StudioState {
  brands?: StudioBrand[];
  shopPhotos?: (A2Asset & {logo: boolean})[];
  sources: StudioSource[]; sessions: StudioSummary[]; session: StudioSession | null;
  /** 工作进程正常时，缺失云凭据仍允许本地编辑。 */
  capabilities?: StudioCapabilities;
  ready: boolean;
}

/** 只包含可用入口，无地址或凭据。 */
export interface StudioCapabilities {
  assistant: boolean;
  localSpeech: boolean;
  cloudSpeech?: boolean;
  generation?: string[];
}
