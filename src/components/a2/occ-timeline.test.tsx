import { afterEach, describe, expect, it, vi } from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import type { OccCaption, OccClip, OccView } from "@/domain/a2/occ";
import { OccTimeline } from "./occ-timeline";

afterEach(cleanup);

function clip(id: string, startFrame: number, durationFrames: number): OccClip {
  return {
    id,
    name: id,
    assetId: id,
    startFrame,
    durationFrames,
    sourceStartFrame: 0,
    sourceFrames: null,
    kind: "image",
    volume: 1,
    background: "original",
    fit: "cover",
    focusX: 50,
    focusY: 50,
  };
}
function caption(id: string, startFrame: number): OccCaption {
  return {
    id,
    text: id,
    startFrame,
    durationFrames: 30,
    position: "bottom",
    size: "medium",
    color: "white",
  };
}
const project: OccView = {
  version: 1,
  canUndo: false,
  canRedo: false,
  totalFrames: 120,
  fps: 30,
  transitions: [],
  clips: [clip("第一镜", 0, 90), clip("第二镜", 90, 30)],
  captions: [
    caption("字幕甲", 15),
    caption("字幕乙", 30),
    caption("字幕丙", 45),
  ],
};
function setup() {
  const props = {
    project,
    frame: 0,
    clipId: "第一镜",
    cueId: "",
    busy: false,
    onSeek: vi.fn(),
    onClip: vi.fn(),
    onCue: vi.fn(),
    submit: vi.fn().mockResolvedValue(true),
  };
  render(<OccTimeline {...props} />);
  return props;
}

describe("工程时间线", () => {
  it("片段和字幕按帧共用刻度，重叠字幕保留独立的选择位置", () => {
    const { onCue, onClip, onSeek } = setup();
    const track = within(screen.getByRole("group", { name: "剪辑片段" }));
    const second = track.getByRole("button", { name: /第二镜/ });
    expect(second.style.left).toBe("75%");
    expect(second.style.width).toBe("25%");
    fireEvent.click(second);
    expect(onClip).toHaveBeenCalledWith("第二镜");
    const cues = within(
      screen.getByRole("group", { name: "字幕轨" }),
    ).getAllByRole("button");
    expect(cues[0].style.left).toBe("12.5%");
    expect(cues[0].style.width).toBe("25%");
    expect(cues[0].style.top).not.toBe(cues[1].style.top);
    expect(cues[0].style.top).toBe(cues[2].style.top);
    fireEvent.click(cues[1]);
    expect(onCue).toHaveBeenCalledWith("字幕乙");
    fireEvent.keyDown(screen.getByRole("slider", { name: "播放头位置" }), {
      key: "ArrowRight",
    });
    expect(onSeek).toHaveBeenCalledWith(1);
  });
  it("拖动时只定位播放头，松手后只提交一次；取消拖动保留原位置", () => {
    const { submit, onSeek } = setup();
    const cue = screen.getByRole("button", { name: /字幕甲/ });
    const lanes = cue.parentElement!.parentElement!;
    vi.spyOn(lanes, "getBoundingClientRect").mockReturnValue(
      new DOMRect(0, 0, 240, 100),
    );
    cue.setPointerCapture = vi.fn();
    fireEvent.pointerDown(cue, { pointerId: 1, clientX: 30, button: 0 });
    fireEvent.pointerMove(cue, { pointerId: 1, clientX: 70 });
    expect(onSeek).toHaveBeenCalledWith(35);
    expect(submit).not.toHaveBeenCalled();
    fireEvent.pointerMove(cue, { pointerId: 1, clientX: 90 });
    fireEvent.pointerUp(cue, { pointerId: 1, clientX: 90 });
    expect(submit).toHaveBeenCalledTimes(1);
    expect(submit.mock.calls[0][0]).toEqual([
      { type: "caption.update", id: "字幕甲", startFrame: 45 },
    ]);
    fireEvent.pointerDown(cue, { pointerId: 2, clientX: 30, button: 0 });
    fireEvent.pointerMove(cue, { pointerId: 2, clientX: 80 });
    fireEvent.pointerCancel(cue, { pointerId: 2 });
    expect(onSeek).toHaveBeenLastCalledWith(15);
    expect(submit).toHaveBeenCalledTimes(1);
  });
});
