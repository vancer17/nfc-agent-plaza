/** C1 商户创作桌协议。时间区间均为左闭右开的毫秒数，素材和版本按当前门店授权。 */
import { z } from "zod";
import type { A2Asset } from "@/domain/a2/model";

/** 每个创作会话可同时使用的素材上限。 */
export const studioAssetLimit = 12;
/** 一轮创作指令的最大字符数。 */
export const studioPromptLimit = 4000;

/** 正在预览的字幕或镜头，服务器从指定版本查找其真实范围。 */
export const referenceSchema = z.object({
  version: z.number().int().positive(),
  kind: z.enum(["clip", "subtitle"]),
  id: z.string().min(1).max(180),
}).strict();

/** 请求由浏览器生成去重标识，首轮不传会话编号，后续由查询参数承载。 */
export const studioActionSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("create"),
    requestId: z.uuid(),
    prompt: z.string().trim().min(1).max(studioPromptLimit),
    assetIds: z.array(z.string().min(1).max(180)).max(studioAssetLimit),
    baseVersion: z.number().int().positive().nullable(),
    reference: referenceSchema.optional(),
  }).strict(),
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
/** 时间线上的画面、转场和文字效果以原镜头或字幕的稳定编号为目标。 */
export interface StudioEffect { kind: string; targetId: string; durationMs: number }
/** 按升序展示的真实成片版本。 */
export interface StudioVersion {
  version: number; parentVersion: number | null; createdAt: string;
  url: string; downloadUrl: string; durationMs: number; width: number; height: number;
  clips: StudioClip[]; subtitles: StudioSubtitle[]; editable: boolean; effects?: StudioEffect[];
}
/** 一次对话，失败、停止和仅回复时不分配版本。 */
export interface StudioTurn {
  requestId: string; prompt: string; reply: string; createdAt: string;
  status: "queued" | "running" | "stopped" | "failed" | "completed";
  version: number | null; baseVersion: number | null; assetIds: string[];
  reference?: StudioReference;
}
/** 当前门店的项目入口。 */
export interface StudioSummary { id: string; title: string; updatedAt: string }
/** 同一作品可以有多份草稿，仅采用动作改变默认成片。 */
export interface StudioSession extends StudioSummary {
  assets: A2Asset[]; turns: StudioTurn[]; versions: StudioVersion[];
  adoptedVersion: number | null; baseVersion: number | null;
}
/** 创作桌首次打开或读写一次操作后的完整视图。 */
export interface StudioState {
  sources: StudioSource[]; sessions: StudioSummary[]; session: StudioSession | null;
  ready: boolean;
}
