/** A2 分镜裁切与上架样片的回归用例。 */
import { describe, expect, it } from "vitest";
import type { A2Asset, A2Shot } from "@/domain/a2/model";
import {
  assignAsset,
  lengthFrames,
  locateFrame,
  moveShot,
  splitShot,
} from "./timeline";

function shot(id: string, durationFrames = 90): A2Shot {
  return {
    id,
    assetId: "source",
    startFrame: 30,
    durationFrames,
    text: id,
    fit: "cover",
    muted: false,
    replaceable: true,
  };
}
describe("分镜时间轴", () => {
  it("按当前顺序在切点精确切换镜头", () => {
    const shots = [shot("a", 60), shot("b", 72)];
    expect(lengthFrames(shots)).toBe(132);
    expect(locateFrame(shots, 59)).toEqual({ index: 0, offset: 0 });
    expect(locateFrame(shots, 60)).toEqual({ index: 1, offset: 60 });
    expect(locateFrame(shots, 132)).toEqual({ index: 1, offset: 60 });
    expect(locateFrame([], 0)).toEqual({ index: -1, offset: 0 });
  });
  it("分割视频保留入点、声音、字幕与完整时长", () => {
    const before = [shot("a")];
    const after = splitShot(before, 0, 24, "b", true);
    expect(after).toEqual([
      { ...before[0], durationFrames: 24 },
      { ...before[0], id: "b", startFrame: 54, durationFrames: 66 },
    ]);
    expect(lengthFrames(after)).toBe(lengthFrames(before));
    expect(before[0].durationFrames).toBe(90);
    expect(splitShot(before, 0, 90, "x", true)).toBe(before);
    expect(splitShot(before, 0, 24, "b", false)[1].startFrame).toBe(0);
  });
  it("跨多个镜头排序时保持其余镜头的相对位置", () => {
    const before = ["a", "b", "c", "d"].map((id) => shot(id));
    expect(moveShot(before, 0, 3).map((s) => s.id)).toEqual([
      "b",
      "c",
      "d",
      "a",
    ]);
    expect(moveShot(before, 2, 0).map((s) => s.id)).toEqual([
      "c",
      "a",
      "b",
      "d",
    ]);
    expect(moveShot(before, 0, -1)).toBe(before);
    expect(before[0].id).toBe("a");
  });
  it("换成短视频时清除原素材入点并限制播放长度", () => {
    const source: A2Asset = {
      id: "clip",
      name: "片段",
      kind: "video",
      url: "/clip",
      width: 1080,
      height: 1920,
      durationFrames: 12,
    };
    const before = shot("a");
    expect(assignAsset(before, source)).toEqual({
      ...before,
      assetId: "clip",
      startFrame: 0,
      durationFrames: 12,
    });
    expect(
      assignAsset(before, { ...source, kind: "image", durationFrames: null })
        .durationFrames,
    ).toBe(90);
  });
});
