/** A2 手机剪辑、素材库与个人母版共用的业务类型。时间统一按 30 fps 记录。 */
export const A2_FPS = 30;
export type A2Platform = "douyin" | "xiaohongshu";

export interface A2Asset {
  id: string;
  name: string;
  kind: "image" | "video";
  url: string;
  durationFrames: number | null;
  width: number;
  height: number;
}

/** startFrame 是在源素材中的入点。成片位置由分镜顺序与时长决定。 */
export interface A2Shot {
  id: string;
  assetId: string | null;
  startFrame: number;
  durationFrames: number;
  text: string;
  fit: "cover" | "contain";
  /** 铺满画面时的百分比取景中心，省略时居中。 */
  focusX?: number;
  focusY?: number;
  textStyle?: "subtitle" | "title";
  muted: boolean;
  replaceable: boolean;
}

export interface A2Record {
  editor?: "occ";
  /** 本次入口是否可更新原记录；跨店个人母版只可复用另存。 */
  canUpdateFromEntry?: boolean;
  id: string;
  kind: "work" | "template";
  cardId: string;
  name: string;
  platform: A2Platform;
  shots: A2Shot[];
  version: number;
  updatedAt: string;
}

/** 平台共用无字幕底片，各自保留可编辑的分镜文字。 */
export interface A2Sample {
  id: string;
  name: string;
  coverUrl: string;
  videoUrl: string;
  shots: A2Shot[];
}
