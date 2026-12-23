/** 监控同帧调试。通过构造的帧契约验证图像、几何和统计整体切换，无网络或视频输入。 */
import { render, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { AnalysisFrame } from "@/domain/monitor-analysis";
import type { MonitorRule } from "@/domain/monitor-rules";
import { AnalysisView } from "./analysis-view";

const points = [{ x: 0, y: 0 }, { x: 1, y: .5 }, { x: 0, y: 1 }];
const rule: MonitorRule = {
  width: 1600, height: 900,
  line: { a: { x: .2, y: .2 }, b: { x: .8, y: .2 }, reverse: false },
  zones: [{ id: "a", name: "入口", points }, { id: "b", name: "货架", points }],
};
const frame: AnalysisFrame = {
  width: rule.width, height: rule.height, session: "s1", sequence: 1, at: 1735000123456,
  image: "/9j/2Q==", applied: null,
  tracks: [{ id: 7, x: .25, y: .8, box: [.1, .1, .4, .8], trail: [[.25, .25], [.25, .8]] }],
  stats: {
    entered: 9, exited: 4,
    zones: [
      { id: "b", current: 1, visits: 0, completed: 0, averageSeconds: null },
      { id: "a", current: 1, visits: 5, completed: 3, averageSeconds: 6.53 },
    ],
    people: [{ id: 7, dwell: { a: 3.52, b: 0 } }],
  },
};

describe("监控同帧调试", /** 验证静态帧与切帧时的对外表现。 */ () => {
  it("图像、规则、轨迹、脚点同帧绘制，下一帧不残留旧编号及统计", /** 核对原画坐标换算和清空边界。 */ () => {
    const view = render(<AnalysisView rule={rule} frame={frame} />);
    const canvas = screen.getByRole("img", { name: "行人检测与轨迹" });
    expect(canvas).toHaveAttribute("viewBox", "0 0 1600 900");
    expect(canvas.querySelector("image")).toHaveAttribute("href", "data:image/jpeg;base64,/9j/2Q==");
    expect(within(canvas).getByLabelText("进店方向")).toBeInTheDocument();
    const track = within(canvas).getByLabelText("轨迹 7");
    expect(track.querySelector("rect")).toHaveAttribute("x", "160");
    expect(track.querySelector("polyline")).toHaveAttribute("points", "400,225 400,720");
    expect(track.querySelector("circle")).toHaveAttribute("cy", "720");
    expect(track).toHaveTextContent("#7");
    expect(screen.getByText("累计进店").nextElementSibling).toHaveTextContent("9");
    expect(screen.getByText("累计出店").nextElementSibling).toHaveTextContent("4");
    view.rerender(<AnalysisView rule={rule} frame={{ ...frame, sequence: 2, image: "AAAA", tracks: [], stats: null }} />);
    expect(canvas.querySelector("image")).toHaveAttribute("href", "data:image/jpeg;base64,AAAA");
    expect(screen.queryByText("#7")).not.toBeInTheDocument();
    expect(screen.getByText("在画人数").nextElementSibling).toHaveTextContent("0");
    expect(screen.getByText("累计进店").nextElementSibling).toHaveTextContent("—");
    expect(screen.getByText("本帧暂无统计结果。")).toBeInTheDocument();
  });

  it("按区域标识匹配乱序统计，区分重叠区的零秒停留和无完整样本", /** 对照截断提示与各区停留。 */ () => {
    render(<AnalysisView rule={rule} frame={frame} />);
    const zones = within(screen.getByRole("table", { name: "区域统计" }));
    expect(zones.getByRole("row", { name: /入口/ })).toHaveTextContent("6.5 秒完整 3 次");
    expect(zones.getByRole("row", { name: /货架/ })).toHaveTextContent("—完整 0 次");
    const dwell = within(screen.getByRole("table", { name: "区内停留" }));
    expect(dwell.getByRole("row", { name: /货架/ })).toHaveTextContent("#7货架0.0 秒");
    expect(dwell.getByRole("row", { name: /入口/ })).toHaveTextContent("#7入口3.5 秒");
    expect(screen.getByText(/截断样本/)).toBeInTheDocument();
  });
});
