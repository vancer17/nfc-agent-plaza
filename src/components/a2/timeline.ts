/** A2 分镜的剪切、排序及按帧定位；输入保持不可变以支持撤销。 */
import { A2_FPS, type A2Asset, type A2Shot } from "@/domain/a2/model";

/** 计算连续预览的总帧数。 */
export function lengthFrames(shots: A2Shot[]): number {
  return shots.reduce((sum, shot) => sum + shot.durationFrames, 0);
}

/** 将播放头映射到分镜与镜头内位置。 */
export function locateFrame(
  shots: A2Shot[],
  frame: number,
): { index: number; offset: number } {
  let offset = 0;
  for (let index = 0; index < shots.length; index += 1) {
    if (
      frame < offset + shots[index].durationFrames ||
      index === shots.length - 1
    ) {
      return { index, offset };
    }
    offset += shots[index].durationFrames;
  }
  return { index: -1, offset: 0 };
}

/** 在分镜内部切开，保留两个画面的时间连续性。 */
export function splitShot(
  shots: A2Shot[],
  index: number,
  at: number,
  newId: string,
  isVideo: boolean,
): A2Shot[] {
  const shot = shots[index];
  if (!shot || at <= 0 || at >= shot.durationFrames) return shots;
  return [
    ...shots.slice(0, index),
    { ...shot, durationFrames: at },
    {
      ...shot,
      id: newId,
      startFrame: isVideo ? shot.startFrame + at : 0,
      durationFrames: shot.durationFrames - at,
    },
    ...shots.slice(index + 1),
  ];
}

/** 将镜头移到目标索引，支持相邻按钮与跨镜头拖动。 */
export function moveShot(
  shots: A2Shot[],
  index: number,
  target: number,
): A2Shot[] {
  if (
    index < 0 ||
    index >= shots.length ||
    target < 0 ||
    target >= shots.length
  )
    return shots;
  const next = [...shots];
  if (target === index) return shots;
  const [moved] = next.splice(index, 1);
  next.splice(target, 0, moved);
  return next;
}

/** 替换分镜素材时保留编排，并按视频源长度裁定片段时长。 */
export function assignAsset(shot: A2Shot, asset: A2Asset): A2Shot {
  return {
    ...shot,
    assetId: asset.id,
    startFrame: 0,
    durationFrames: Math.min(
      shot.durationFrames,
      asset.durationFrames ?? shot.durationFrames,
    ),
  };
}

/** 统一界面时间显示，保留十分之一秒。 */
export function seconds(frames: number): string {
  return String(Math.round((frames * 10) / A2_FPS) / 10);
}
