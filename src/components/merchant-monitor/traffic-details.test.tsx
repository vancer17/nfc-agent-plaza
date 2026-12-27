import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AnalysisRule, AnalysisSummary } from "@/domain/monitor-analytics";
import { TrafficDetails } from "./traffic-details";

const dialog = HTMLDialogElement.prototype;
const { showModal, close } = dialog;
beforeEach(() => {
  dialog.showModal = function () { this.open = true; };
  dialog.close = function () { this.open = false; };
});
afterEach(() => {
  cleanup();
  Object.assign(dialog, { showModal, close });
});

const rule: AnalysisRule = {
  cameraId: "door", sourceId: "cam", revision: 2, quality: "main", enabled: true, fps: 5,
  door: {
    line: [[0, .5], [1, .5]],
    inside: [[0, .5], [1, .5], [.5, 1]],
    outside: [[0, .5], [1, .5], [.5, 0]],
  },
  zones: [
    { key: "left", label: "区域 1", polygon: [[0, 0], [.4, 0], [0, 1]] },
    { key: "right", label: "展区", polygon: [[1, 0], [.6, 0], [1, 1]] },
  ],
};
const summary: AnalysisSummary = {
  current: 3, entries: 15, exits: 14,
  zones: [
    { key: "right", current: 2, entries: 9, visits: 0, dwellSeconds: 0 },
    { key: "left", current: 1, entries: 8, visits: 3, dwellSeconds: 23.8 },
  ],
};
const occupancy = {
  current: 2, uncertain: 1, personSeconds: 9000, p95: 5, occupiedSeconds: 2700, emptySeconds: 900,
  validSeconds: 3600, unknownSeconds: 60, elapsedSeconds: 7200,
};

it("今日经营统计只计有效时长，区分定位不明、未收到区域和观测为空", () => {
  const left = { ...summary.zones[1], occupancy };
  const right = { ...summary.zones[0], occupancy: {
    ...occupancy, current: 0, uncertain: 0, personSeconds: 0, p95: 0, occupiedSeconds: 0, emptySeconds: 3600,
  } };
  const props = { name: "室内", rule, onClose: vi.fn() };
  const { rerender } = render(<TrafficDetails {...props} summary={{ ...summary, zones: [right, left] }} />);
  const panel = screen.getByRole("dialog");
  expect(panel).toHaveTextContent("今日区域表现");
  expect(panel).not.toHaveTextContent(/更多统计|覆盖率|空闲率|P95|有效观测|位置未知|今日进区|已完成|平均停留|旧版|北京时间/);
  expect(panel.querySelector("details")).toBeNull();
  const a = screen.getByRole("region", { name: "区域 1" });
  expect(a).toHaveTextContent("当前人数2 人1 人待确认");
  expect(a).toHaveTextContent("累计停留2.5 人小时平均人数2.5 人有人率75%");
  // 夜间未采集和短时遮挡不应产生整天的警告。
  expect(panel).not.toHaveTextContent("部分时段缺少数据");
  const b = screen.getByRole("region", { name: "展区" });
  expect(b).toHaveTextContent("当前人数0 人累计停留0 人分钟平均人数0 人有人率0%");
  const pending = { ...right.occupancy, uncertain: 1, validSeconds: 0, emptySeconds: 0, p95: null };
  rerender(<TrafficDetails {...props} recent summary={{ ...summary, interrupted:true, zones: [{ ...right, occupancy: pending }] }} />);
  expect(b).toHaveTextContent("最近人数1 人待确认累计停留—平均人数—有人率—");
  expect(panel).toHaveTextContent("暂无区域统计");
  expect(panel).toHaveTextContent("今日部分时段缺少数据");
});

it("进出方向未确认时不展示零人次，恢复后仅显示已确认的结果", () => {
  const props = { name: "摄像头 01", rule: {...rule, zones:[]}, onClose: vi.fn() };
  const { rerender } = render(<TrafficDetails {...props} summary={{ ...summary, entries:0, exits:0, doorStatus:"unreliable" }} />);
  const panel = screen.getByRole("dialog");
  expect(panel).toHaveTextContent("进出统计暂不可靠");
  expect(panel).not.toHaveTextContent(/0 人次|今日区域表现/);
  rerender(<TrafficDetails {...props} summary={{ ...summary, doorStatus:"partial" }} />);
  expect(panel).toHaveTextContent("今日进店15 人次今日离店14 人次");
  expect(panel).toHaveTextContent("仅统计方向已确认");
  rerender(<TrafficDetails {...props} summary={{ ...summary, doorStatus:"collecting" }} />);
  expect(panel).toHaveTextContent("今日数据积累中");
  rerender(<TrafficDetails {...props} summary={{ ...summary, doorStatus:"ok" }} />);
  expect(panel).not.toHaveTextContent(/数据积累中|确认|可靠/);
});

it("兼容旧版只显示已有区域人数，保留标定顺序，不展示逐人信息或反推累计停留", () => {
  render(<TrafficDetails name="摄像头 01" rule={rule} summary={{...summary, zones:[
    { ...summary.zones[0], scheme:2, estimatedSeconds:0, active:[], legacy:{ entries:128, visits:37, dwellSeconds:287 } },
    summary.zones[1],
  ]}} onClose={vi.fn()} />);
  const panel = screen.getByRole("dialog", { name: "客流详情" });
  expect(panel).toHaveAccessibleDescription("摄像头 01");
  expect(screen.getAllByRole("heading", { level: 4 }).map(h => h.textContent)).toEqual(["区域 1", "展区"]);
  expect(screen.getByRole("region", { name: "区域 1" })).toHaveTextContent("当前人数1 人暂无区域统计");
  expect(screen.getByRole("region", { name: "展区" })).toHaveTextContent("当前人数2 人暂无区域统计");
  expect(panel).not.toHaveTextContent(/今日进区|估计|已完成|平均停留|旧版|128|累计停留/);
});

it("实时变化保持同一对话框，未配置门线时隐藏进出，零值与缺失分别显示", () => {
  const props = { name: "室内", rule: { ...rule, door: undefined }, onClose: vi.fn() };
  const { rerender } = render(<TrafficDetails {...props} summary={summary} />);
  const panel = screen.getByRole("dialog");
  expect(within(panel).queryByText(/^今日(进店|离店)$/)).toBeNull();
  rerender(<TrafficDetails {...props} summary={{ ...summary, current: 0, zones: [
    { key: "left", current: 0, entries: 1, visits: 1, dwellSeconds: 0 },
  ] }} />);
  expect(screen.getByRole("dialog")).toBe(panel);
  expect(panel).toHaveTextContent("当前人数0 人");
  expect(screen.getByRole("region", { name: "区域 1" })).toHaveTextContent("当前人数0 人暂无区域统计");
  expect(screen.getByRole("region", { name: "展区" })).toHaveTextContent("当前人数—暂无区域统计");
  rerender(<TrafficDetails {...props} summary={summary} recent />);
  expect(panel).toHaveTextContent("最近人数3 人");
  expect(panel).not.toHaveTextContent("当前");
  rerender(<TrafficDetails {...props} />);
  expect(within(panel).getByRole("status")).toHaveTextContent("暂无客流数据");
  expect(panel).not.toHaveTextContent(/\d+ 人|\d+ 秒/);
});

it("仅响应关闭按钮、原生取消和遮罩点击，卸载时同步关闭弹层", () => {
  const onClose = vi.fn();
  const { unmount } = render(<TrafficDetails name="前台" onClose={onClose} />);
  const panel = screen.getByRole("dialog");
  fireEvent.click(screen.getByRole("heading", { name: "客流详情" }));
  expect(onClose).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "关闭客流详情" }));
  fireEvent(panel, new Event("cancel", { cancelable: true }));
  fireEvent.click(panel);
  expect(onClose).toHaveBeenCalledTimes(3);
  unmount();
  expect(panel).not.toHaveAttribute("open");
});
