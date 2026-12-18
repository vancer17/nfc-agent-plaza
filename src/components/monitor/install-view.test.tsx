/** 现场维护任务交互测试，单独核验取景器边界、换路与定格重置，不使用真实视频。 */
import { fireEvent, render, screen } from "@testing-library/react";
import type { ComponentProps, JSX } from "react";
import { expect, it, vi } from "vitest";
import type { MonitorPlayer } from "./monitor-player";
import { InstallView } from "./install-view";

vi.mock("./monitor-player",
  /** 用播放器真实输入契约确认单路选择，不覆盖播放器内部的帧时效校验。 */
  () => ({
    /** 展示当前订阅和本地控制状态，便于断言没有其他通道。 */
    MonitorPlayer: ({ channel, install, active, heat, grid, frozen }: ComponentProps<typeof MonitorPlayer>): JSX.Element =>
      <span data-testid="subscription" data-install={install} data-active={active} data-heat={heat}
        data-grid={grid} data-frozen={frozen}>{channel.id}</span>,
  }));

/** 为每个交互场景创建隔离的双路目录和授权动作。 */
function task(): ComponentProps<typeof InstallView> {
  return {
    shopId: "shop-one", shopName: "一店", onExpired: vi.fn(), onLogout: vi.fn(), onRefresh: vi.fn(),
    channels: [
      { id: "first", label: "测试-01", group: "", version: "p1.1.0123456789abcdef", online: true, heatmap: true },
      { id: "second", label: "测试-02", group: "", version: "p1.2.0123456789abcdef", online: true, heatmap: true },
    ],
  };
}

/** 按界面显示名称执行操作，避免依赖布局层级。 */
function click(name: string): void {
  fireEvent.click(screen.getByRole("button", { name }));
}

it("现场取景只申请一路维护预览，无商家入口与统计能力",
  /** 网格及定格不重新订阅，切换设备必须清除旧定格。 */
  (): void => {
    const input = task();
    render(<InstallView {...input} />);
    expect(screen.queryByRole("link")).toBeNull();
    expect(screen.queryByRole("button", { name: "热力图" })).toBeNull();
    const first = screen.getByTestId("subscription");
    expect(first).toHaveTextContent("first");
    expect(first).toHaveAttribute("data-install", "true");
    expect(first).toHaveAttribute("data-active", "true");
    expect(first).toHaveAttribute("data-heat", "false");
    expect(first).toHaveAttribute("data-grid", "true");
    click("网格");
    click("定格");
    expect(first).toHaveAttribute("data-grid", "false");
    expect(first).toHaveAttribute("data-frozen", "true");
    click("恢复实时");
    expect(first).toHaveAttribute("data-frozen", "false");
    click("定格");
    fireEvent.change(screen.getByLabelText("取景摄像头"), { target: { value: "second" } });
    const second = screen.getByTestId("subscription");
    expect(first).not.toBeInTheDocument();
    expect(second).toHaveTextContent("second");
    expect(second).toHaveAttribute("data-frozen", "false");
    click("结束配对");
    expect(input.onLogout).toHaveBeenCalledOnce();
  });

it("机位换版撤销定格，当前设备撤权时等待重新选择，目录清空时无预览请求",
  /** 版本更新和授权丢失都不能沿用旧帧或自动展示其他通道。 */
  (): void => {
    const input = task();
    const [first, second] = input.channels;
    const view = render(<InstallView {...input} />);
    click("定格");
    view.rerender(<InstallView {...input} channels={[second, { ...first, version: "p1.3.0123456789abcdef" }]} />);
    expect(screen.getByTestId("subscription")).toHaveTextContent("first");
    expect(screen.getByTestId("subscription")).toHaveAttribute("data-frozen", "false");
    view.rerender(<InstallView {...input} channels={[second]} />);
    expect(screen.queryByTestId("subscription")).toBeNull();
    expect(screen.getByLabelText("取景摄像头")).toHaveValue("");
    view.rerender(<InstallView {...input} channels={[]} />);
    expect(screen.queryByTestId("subscription")).toBeNull();
    click("刷新设备列表");
    expect(input.onRefresh).toHaveBeenCalledOnce();
  });

it("没有原生全屏接口时也可以退出整屏取景",
  /** 使用页面全屏并通过 Escape 和可见按钮恢复，不重新挂载播放器。 */
  (): void => {
    render(<InstallView {...task()} />);
    const player = screen.getByTestId("subscription");
    click("全屏");
    expect(screen.getByRole("button", { name: "退出全屏" })).toBeVisible();
    fireEvent.keyDown(document, { key: "Escape" });
    click("全屏");
    click("退出全屏");
    expect(screen.getByRole("button", { name: "全屏" })).toBeVisible();
    expect(screen.getByTestId("subscription")).toBe(player);
  });
