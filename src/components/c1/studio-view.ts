/** 内容工作台的页面与媒体展示规则。工作台时间轴统一使用毫秒。 */
import { A2_FPS, type A2Asset } from "@/domain/a2/model";
import type { StudioReference, StudioState, StudioVersion } from "@/domain/c1/studio";
import { workspace } from "./navigation";

/** 新作品或历史会话的可刷新地址，明确区分老项目库的点位链接。 */
export function studioHref(card: string, session?: string): string {
  const params = new URLSearchParams({ view: "studio", card });
  if (session) params.set("session", session);
  return workspace + "?" + params;
}

/** 每次读取和提交都带当前门店，创作会话由服务端重新检查。 */
export function studioUrl(cardId: string, sessionId?: string): string {
  const params = new URLSearchParams({ cardId });
  if (sessionId) params.set("sessionId", sessionId);
  return "/api/c1/studio?" + params;
}

/** 恢复作品不重复附加素材。指定原片找不到时不能回退成其他视频。 */
export function initialSelection(state: StudioState, jobId?: string): string[] {
  if (state.session || !jobId) return [];
  const source = state.sources.find(/** 只引用出片页指定的任务。 */ item => item.jobId === jobId);
  return source ? [source.asset.id] : [];
}

/** 会话里已有的素材和刚上传的素材都可回看，同一份原片仅展示一次。 */
export function studioMedia(state: StudioState, files: A2Asset[]): A2Asset[] {
  const sources = state.sources.map(/** 从出片记录读取原片。 */ row => row.asset);
  const all = [...sources, ...files, ...(state.session?.assets ?? []), ...(state.shopPhotos ?? [])];
  return [...new Map(all.map(/** 同一标识以最近一次服务端回传为准。 */ asset => [asset.id, asset])).values()];
}

/** 统一媒体时间，静态图没有时长。 */
export function durationMs(media: StudioVersion | A2Asset): number {
  return "durationMs" in media ? media.durationMs : Math.round((media.durationFrames ?? 0) * 1000 / A2_FPS);
}

/** 播放器及缩略图共用的分秒读数。 */
export function clock(ms: number): string {
  const seconds = Math.floor(ms / 1000);
  return String(Math.floor(seconds / 60)).padStart(2, "0") + ":" + String(seconds % 60).padStart(2, "0");
}

/** 从实际分辨率约分，兼容不同画幅的原片。 */
export function aspect({width, height}: A2Asset | StudioVersion): string {
  let a = width, b = height;
  while (b > 0) [a, b] = [b, a % b];
  return a > 0 && width / a < 100 && height / a < 100 ? width / a + ":" + height / a : width + "×" + height;
}

/** 仅翻译已经应用到视频里的效果，不在浏览器模拟工程的渲染。 */
const effectNames: Record<string, string> = {
  /** 当前镜头单独调整了裁切、焦点或放大倍率。 */
  framing: "局部构图",
  /** 只调整当前镜头的画面颜色。 */
  tone: "局部调色",
  /** 仅这句字幕使用独立排版或关键词强调。 */
  caption_style: "字幕样式",
  /** 片首显现。 */
  fade_in: "淡入",
  /** 片尾消隐。 */
  fade_out: "淡出",
  /** 相邻画面交叠过渡。 */
  dissolve: "叠化",
  /** 前镜头向左移出。 */
  wipe_left: "向左擦除",
  /** 前镜头向右移出。 */
  wipe_right: "向右擦除",
  /** 推近画面。 */
  zoom_in: "推近",
  /** 拉远画面。 */
  zoom_out: "拉远",
  /** 字幕渐显渐隐。 */
  text_fade: "字幕淡入淡出",
  /** 字幕上浮出现。 */
  text_rise: "字幕上浮",
};

/** 镜头和字幕只提示当前版本内绑定到自身的效果和样式。 */
export function effectLabel(version: StudioVersion | undefined, id: string): string {
  return version?.effects?.filter(/** 只读取所选轨道项目。 */ item => item.targetId === id)
    .map(/** 未知类型不展示内部代码。 */ item => Object.hasOwn(effectNames, item.kind) ? effectNames[item.kind] : "动效")
    .join("、") ?? "";
}

/** 同一引用在待发输入框与历史记录中使用同一条真实轨道信息。 */
export function referenceName(reference: StudioReference, versions: StudioVersion[]): string {
  const version = versions.find(/** 仅翻译引用自己的版本。 */ item => item.version === reference.version);
  const effect = effectLabel(version, reference.id);
  const prefix = "第 " + reference.version + " 版 · " + (effect ? effect + " · " : "");
  if (reference.kind === "generated") {
    const item = version?.generated?.find(/** 版本隔离，不能显示其他稿件的配音或画面。 */ part => part.id === reference.id);
    return prefix + (item?.name || "生成素材");
  }
  if (reference.kind === "subtitle") {
    const cue = version?.subtitles.find(/** 查找真实追加的文字。 */ item => item.id === reference.id);
    return prefix + "字幕" + (cue ? "「" + cue.text + "」" : "");
  }
  const index = version?.clips.findIndex(/** 按工程中的位置显示镜头序号。 */ item => item.id === reference.id) ?? -1;
  return prefix + "镜头" + (version && index >= 0 ? " " + (index + 1) + " " + version.clips[index].label : "");
}
