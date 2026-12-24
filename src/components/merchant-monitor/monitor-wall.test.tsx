/** 视频墙专注于可见机位、清晰度和布局提交。播放器边界只记录实际请求的机位。 */
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { MonitorCamera, MonitorLayout } from "@/domain/monitor";
import { MonitorWall } from "./monitor-wall";

vi.mock("./camera-player", () => ({
  /** 将浏览器播放会话替换为可断言的传参，测试不连接实际摄像头。 */
  CameraPlayer: ({ camera, quality }: { camera: MonitorCamera; quality: string }) =>
    <span data-testid="channel">{camera.id}/{quality}</span>,
}));

/** 八路机位中保留一路已禁用，首路同时具备主码流和子码流。 */
function setup(layout: MonitorLayout) {
  const cameras = Array.from({ length: 8 }, (_, index) => ({
    id: String(index), sourceId: `stream-${index}`, name: `机位${index}`,
    group: index % 2 === 0 ? "前厅" : "后场", enabled: index !== 1,
  }));
  const config = { version: 3, layout, cameras, order: cameras.map(camera => camera.id) };
  const sources = cameras.map(camera => ({ id: camera.sourceId, label: camera.name, hasSub: camera.id === "0" }));
  return { config, sources, shopId: "shop", onSave: vi.fn().mockResolvedValue(true), onLocked: vi.fn() };
}

/** 通过按钮可访问名称操作，兼容移动和桌面控件。 */
function click(name: string): void {
  fireEvent.click(screen.getByRole("button", { name }));
}

/** 仅检查已挂载播放器的顺序和请求画质。 */
function channels() {
  return screen.queryAllByTestId("channel").map(node => node.textContent);
}

describe("单店视频墙", () => {
  it("手机横滑巡看相邻机位，垂直滚动不换页", () => {
    render(<MonitorWall {...setup(1)} />);
    for (const clientY of [220, 105]) {
      const current = screen.getByText("0/main");
      fireEvent.touchStart(current, { touches: [{ clientX: 250, clientY: 100 }] });
      fireEvent.touchEnd(current, { changedTouches: [{ clientX: 100, clientY }] });
    }
    expect(channels()).toEqual(["2/main"]);
  });

  it("边缘清单增删时保留换位草稿，提交最新机位顺序并省略来源数据", async () => {
    const props = setup(2);
    const view = render(<MonitorWall {...props} />);
    click("四宫格");
    click("换位");
    click("选择机位0换位");
    click("选择机位2换位");
    const cameras = props.config.cameras.slice(0, 3);
    cameras.push({ ...cameras[0], id: "8", sourceId: "new", name: "新机位" });
    const config = { ...props.config, cameras, order: ["0", "1", "2", "8"] };
    const sources = [...props.sources.slice(0, 3), { id: "new", label: "新机位", hasSub: false }];
    view.rerender(<MonitorWall {...props} config={config} sources={sources} />);
    expect(channels()).toEqual(["2/main", "0/sub", "8/main"]);
    expect(screen.queryByRole("button", { name: "管理机位" })).not.toBeInTheDocument();
    click("保存布局");
    expect(props.onSave).toHaveBeenCalledWith({ version: 3, layout: 4, order: ["2", "1", "0", "8"] });
    await waitFor(/** 保存后清空草稿。 */ () => expect(screen.getByRole("button", { name: "保存布局" })).toBeDisabled());
  });

  it("固定主画面翻页，临时放大切主码流并恢复原分页", () => {
    render(<MonitorWall {...setup(6)} />);
    expect(channels()).toEqual(["0/sub", "2/main", "3/main", "4/main", "5/main", "6/main"]);
    click("下一页");
    expect(channels()).toEqual(["0/sub", "7/main"]);
    fireEvent.doubleClick(screen.getByText("0/sub"));
    expect(channels()).toEqual(["0/main"]);
    click("返回分屏");
    expect(channels()).toEqual(["0/sub", "7/main"]);
    expect(screen.getByRole("button", { name: "保存布局" })).toBeDisabled();
  });

  it("跨页换位只改目标通道，保留停用机位，版本冲突后允许还原", async () => {
    const props = setup(2);
    props.onSave.mockRejectedValueOnce(new Error("请重新载入配置"));
    render(<MonitorWall {...props} />);
    click("换位");
    click("选择机位0换位");
    click("下一页");
    click("下一页");
    click("选择机位6换位");
    expect(channels()).toEqual(["5/main", "0/sub"]);
    click("四宫格");
    click("保存布局");
    expect(await screen.findByRole("alert")).toHaveTextContent("请重新载入配置");
    expect(props.onSave).toHaveBeenCalledWith({
      version: 3, layout: 4, order: ["6", "1", "2", "3", "4", "5", "0", "7"],
    });
    click("还原布局");
    expect(channels()).toEqual(["0/sub", "2/main"]);
  });

  it("机位失去来源时保留槽位且不发起该路播放，全部停用则等待接入", () => {
    const props = setup(2);
    const view = render(<MonitorWall {...props} sources={props.sources.slice(1)} />);
    expect(screen.getByText("等待视频源接入")).toBeInTheDocument();
    expect(channels()).toEqual(["2/main"]);
    const cameras = props.config.cameras.map(camera => ({ ...camera, enabled: false }));
    view.rerender(<MonitorWall {...props} config={{ ...props.config, cameras, version: 4 }} />);
    expect(channels()).toEqual([]);
    expect(screen.getByRole("heading", { name: "等待视频源接入" })).toBeVisible();
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
  });
});
