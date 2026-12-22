/**
 * 单店视频墙交互测试。用可观察的播放器边界验证订阅、清屏和焦点，
 * 不连接真实摄像头。配对、数据脱敏与标签写权限在服务端独立测试。
 */
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ComponentProps, JSX } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { MonitorPlayer } from "./monitor-player";
import { MonitorWall } from "./monitor-wall";

vi.mock("./monitor-player",
  /** 记录每个已订阅通道的图层状态，不绘制真实媒体。 */
  () => ({
    /** 利用实际属性契约验证热度请求的范围。 */
    MonitorPlayer: ({ channel, heat, range, opacity, metric, period, parked, active, lines, tracking }: ComponentProps<typeof MonitorPlayer>): JSX.Element =>
      <span data-testid={channel.id} data-parked={parked} data-active={active}
        data-lines={lines} data-tracking={tracking}>
        {heat ? [metric, period, range, opacity].join("/") : "实景"}
      </span>,
  }));

/** 每个场景重新分配独立设备目录、授权能力和会话回调。 */
function props(count = 2): ComponentProps<typeof MonitorWall> {
  return {
    shopId: "shop-one", shops: [{ id: "shop-one", name: "一店" }], onSwitch: vi.fn(), canManage: false, stream: false,
    channels: Array.from({ length: count },
      /** 默认在线，离线与撤权场景按需覆写目录。 */
      (_, i) => ({
        id: "camera-" + i, label: "测试-" + i, group: "", online: true,
        version: "p1.1.0123456789abcdef", heatmap: true,
      })),
    onLogout: vi.fn(), onExpired: vi.fn(), onRefresh: vi.fn(),
  };
}

/** 模拟设备的物理视口，使用组件对外提供的响应式分支。 */
function viewport(mobile: boolean): void {
  vi.stubGlobal("matchMedia",
    /** 测试期间固定断点，不需要触发切换通知。 */
    () => ({ matches: mobile, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
}

beforeEach(/** 默认使用桌面布局。 */ (): void => viewport(false));
afterEach(/** 隔离门店分屏偏好和浏览器能力替身。 */ (): void => {
  window.localStorage.removeItem("monitor.layout.shop-one");
  window.localStorage.removeItem("monitor.layout.mobile.shop-one");
  vi.unstubAllGlobals();
});

/** 仅通过用户可见的名称触发按钮，覆盖鼠标及键盘共用的动作。 */
function click(name: string | RegExp): void {
  fireEvent.click(screen.getByRole("button", { name }));
}

/** 先选择机位，再核对菜单中的设备名称。 */
function closeCurrent(label: string): void {
  click("选择窗口 " + label);
  click("更多操作");
  click("关闭当前预览（" + label + "）");
}

it("关闭当前预览保留其他订阅，空窗禁用单路关闭，点选设备可以恢复",
  /** 菜单只释放本页播放器，避免选空窗时误关仍在播放的设备。 */
  (): void => {
    const wall = props();
    render(<MonitorWall {...wall} stream />);
    expect(screen.queryByRole("button", { name: /关闭窗口|关闭当前预览/ })).toBeNull();
    const first = screen.getByTestId("camera-0");
    closeCurrent("测试-1");
    expect(screen.getByRole("button", { name: "更多操作" })).toHaveFocus();
    expect(screen.queryByTestId("camera-1")).toBeNull();
    expect(screen.getByTestId("camera-0")).toBe(first);
    click("空窗 2");
    click("更多操作");
    expect(screen.getByRole("button", { name: "关闭当前预览" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "关闭全部预览" })).toBeEnabled();
    fireEvent.keyDown(document, { key: "Escape" });
    click(/^测试-1/);
    expect(screen.getByTestId("camera-1")).toBeVisible();
    expect(screen.getByTestId("camera-0")).toBe(first);
    expect(wall.onLogout).not.toHaveBeenCalled();
  });

it("手机全屏从视频墙内关闭预览，Esc 优先收起菜单",
  /** 不依赖悬停或全屏之外的标题栏控件。 */
  (): void => {
    viewport(true);
    render(<MonitorWall {...props()} onLogout={undefined} />);
    click("全屏");
    const video = within(screen.getByLabelText("视频墙"));
    const trigger = video.getByRole("button", { name: "更多操作" });
    fireEvent.click(trigger);
    expect(video.getByRole("button", { name: "关闭当前预览（测试-0）" })).toBeEnabled();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(trigger).toHaveFocus();
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    expect(video.getByRole("button", { name: "退出全屏" })).toBeVisible();
    click("更多操作");
    click("关闭当前预览（测试-0）");
    expect(video.queryByTestId("camera-0")).toBeNull();
    click("更多操作");
    click("关闭全部预览");
    click("退出全屏");
    click("更多操作");
    expect(screen.getByRole("button", { name: "关闭当前预览" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "关闭全部预览" })).toBeDisabled();
  });

it("显示授权设备，热力仅跟随选中窗口，停止与撤权清除画面",
  /** 热度切换不替换原有预览节点，权限变化则立即生效。 */
  (): void => {
    const wall = props();
    const { rerender } = render(<MonitorWall {...wall} />);
    expect(screen.getByRole("heading", { name: "门店监控" })).toBeVisible();
    expect(screen.queryByRole("button", { name: "切换门店" })).toBeNull();
    expect(screen.queryByRole("button", { name: /退出监控|停止预览|双画面/ })).toBeNull();
    expect(screen.queryByRole("button", { name: "管理设备" })).toBeNull();
    expect(screen.queryByLabelText("设备分组")).toBeNull();
    expect(screen.getByText("2/2 在线")).toBeVisible();
    const first = screen.getByTestId("camera-0");
    click("热力图");
    expect(first).toHaveTextContent("dwell/5m/auto/80");
    expect(screen.getByTestId("camera-1")).toHaveTextContent("实景");
    expect(screen.queryByRole("dialog", { name: "热力图设置" })).toBeNull();
    expect(screen.queryByRole("button", { name: "热力图设置" })).toBeNull();
    expect(screen.queryByRole("combobox")).toBeNull();
    expect(screen.queryByRole("slider")).toBeNull();
    expect(screen.getByRole("button", { name: "停留" })).toHaveAttribute("aria-pressed", "true");
    click("经过");
    expect(screen.getByRole("button", { name: "经过" })).toHaveAttribute("aria-pressed", "true");
    expect(first).toHaveTextContent("passages/5m/auto/80");
    click("选择窗口 测试-1");
    expect(screen.getByTestId("camera-1")).toHaveTextContent("passages/5m/auto/80");
    expect(first).toHaveTextContent("实景");
    click("实时画面");
    expect(screen.getByTestId("camera-0")).toBe(first);
    click("热力图");
    rerender(<MonitorWall {...wall} channels={[{ ...wall.channels[0], heatmap: false }]} />);
    expect(screen.queryByTestId("camera-1")).toBeNull();
    expect(screen.queryByRole("button", { name: "热力图" })).toBeNull();
    expect(screen.getByTestId("camera-0")).toHaveTextContent("实景");
    click("更多操作");
    click("关闭全部预览");
    expect(screen.queryByTestId("camera-0")).toBeNull();
    expect(screen.getAllByRole("button", { name: /^空窗 / })).toHaveLength(4);
    click(/^测试-0/);
    expect(screen.getByTestId("camera-0")).toBeVisible();
    expect(wall.onLogout).not.toHaveBeenCalled();
  });

it("全屏仍可切换实时热度指标，分屏可按名称访问",
  /** 热度工具栏没有浮层，按一次 Escape 即可还原工作台。 */
  (): void => {
    render(<MonitorWall {...props()} />);
    const first = screen.getByTestId("camera-0");
    const layouts = within(screen.getByRole("group", { name: "分屏" }));
    for (const name of ["单画面", "四宫格", "一主七辅", "十六宫格"]) {
      const control = layouts.getByRole("button", { name });
      expect(control).toHaveTextContent(/^$/);
      expect(control).toHaveAttribute("aria-pressed", String(name === "四宫格"));
    }
    click("全屏");
    click("热力图");
    click("经过");
    expect(first).toHaveTextContent("passages/5m/auto/80");
    click("停留");
    expect(screen.getByRole("button", { name: "退出全屏" })).toBeVisible();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(first).toHaveTextContent("dwell/5m/auto/80");
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.getByLabelText("摄像头列表")).toBeVisible();
    expect(screen.getByTestId("camera-0")).toBe(first);
  });

it("两台设备默认四格，迁移旧双画面并保留比设备多的分屏偏好",
  /** 已选分屏不因离线、设备减少或筛选而缩格。 */
  (): void => {
    window.localStorage.setItem("monitor.layout.shop-one", "2");
    const view = render(<MonitorWall {...props()} />);
    expect(screen.getByRole("button", { name: "四宫格" })).toHaveAttribute("aria-pressed", "true");
    expect(window.localStorage.getItem("monitor.layout.shop-one")).toBe("4");
    expect(screen.getAllByText("空窗")).toHaveLength(2);
    click("一主七辅");
    expect(screen.getAllByText("空窗")).toHaveLength(6);
    click("十六宫格");
    expect(screen.getAllByText("空窗")).toHaveLength(14);
    view.unmount();
    render(<MonitorWall {...props(1)} />);
    expect(screen.getAllByText("空窗")).toHaveLength(15);
    expect(screen.getAllByTestId(/^camera-/)).toHaveLength(1);
  });

it("离线通道有名无流，主辅窗只在明确操作时互换，选空窗能移动已有设备",
  /** 重排过程中保持视频节点和通道身份。 */
  (): void => {
    const wall = props(3);
    wall.channels[2].online = false;
    const view = render(<MonitorWall {...wall} />);
    expect(screen.queryByTestId("camera-2")).toBeNull();
    expect(screen.getByRole("button", { name: "选择窗口 测试-2" })).toBeVisible();
    click("选择窗口 测试-1");
    const first = screen.getByTestId("camera-0");
    click("一主七辅");
    expect(screen.getAllByTestId(/^camera-/)[0]).toBe(screen.getByTestId("camera-1"));
    click("选择窗口 测试-0");
    expect(screen.getAllByTestId(/^camera-/)[1]).toBe(first);
    expect(screen.getByRole("button", { name: "移至主窗 测试-0" }).parentElement)
      .toContainElement(screen.getByRole("button", { name: "放大 测试-0" }));
    click("移至主窗 测试-0");
    expect(screen.queryByRole("button", { name: /移至主窗/ })).toBeNull();
    expect(screen.getAllByTestId(/^camera-/)[0]).toBe(first);
    click("空窗 8");
    click(/^测试-0/);
    expect(screen.getByRole("button", { name: "空窗 1" })).toBeVisible();
    view.rerender(<MonitorWall {...wall} channels={[...wall.channels]} />);
    expect(screen.getAllByTestId(/^camera-/)[1]).toBe(first);
    expect(screen.queryByRole("button", { name: "空窗 8" })).toBeNull();
  });

it("十六宫格只挂载四路，切换播放需确认，关闭全部后不自动恢复其他页",
  /** 用户确认前播放器不变，确认后释放提示中指定的一路。 */
  (): void => {
    const wall = props(17);
    const view = render(<MonitorWall {...wall} />);
    click("十六宫格");
    expect(screen.getAllByText("待播放")).toHaveLength(12);
    click("播放 测试-6");
    expect(screen.getByText(/将暂停「测试-3」/)).toBeVisible();
    click("取消");
    expect(screen.queryByTestId("camera-6")).toBeNull();
    click("播放 测试-6");
    click("切换播放");
    expect(screen.getByTestId("camera-6")).toBeVisible();
    expect(screen.queryByTestId("camera-3")).toBeNull();
    expect(screen.getAllByTestId(/^camera-/)).toHaveLength(4);
    click("更多操作");
    click("关闭全部预览");
    click("下一页");
    view.rerender(<MonitorWall {...wall} channels={[...wall.channels]} />);
    expect(screen.queryAllByTestId(/^camera-/)).toHaveLength(0);
    click("上一页");
    expect(screen.getAllByText("空窗")).toHaveLength(16);
    click(/^测试-6/);
    expect(screen.getAllByTestId(/^camera-/)).toHaveLength(1);
    closeCurrent("测试-6");
    expect(screen.getAllByText("空窗")).toHaveLength(16);
    click("更多操作");
    expect(screen.getByRole("button", { name: "关闭全部预览" })).toBeDisabled();
  });

it("双击仅在卡片内放大，只有全屏按钮才进入纯画面并支持 Esc 还原",
  /** 模拟不支持原生全屏的浏览器，切换前后保留单窗预览节点与焦点。 */
  (): void => {
    render(<MonitorWall {...props()} />);
    const second = screen.getByTestId("camera-1");
    const pick = screen.getByRole("button", { name: "选择窗口 测试-1" });
    fireEvent.dblClick(pick);
    expect(screen.getByRole("button", { name: "还原 测试-1" })).toBeVisible();
    expect(screen.getByRole("button", { name: "全屏" })).toBeVisible();
    click("单画面");
    fireEvent.dblClick(screen.getByRole("button", { name: "选择窗口 测试-1" }));
    expect(screen.queryByRole("button", { name: "退出全屏" })).toBeNull();
    click("全屏");
    expect(screen.getByRole("button", { name: "退出全屏" })).toBeVisible();
    expect(screen.queryByLabelText("摄像头列表")).toBeNull();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.getByLabelText("摄像头列表")).toBeVisible();
    expect(screen.getByTestId("camera-1")).toBe(second);
  });

it("满屏换路须确认，临时放大、分页与单窗释放保持通道唯一",
  /** 分屏布局在手动更改后保持独立，跨页填充空窗无需覆盖可见通道。 */
  (): void => {
    render(<MonitorWall {...props(5)} />);
    expect(screen.getAllByTestId(/^camera-/)).toHaveLength(4);
    click(/^测试-4/);
    expect(screen.queryByTestId("camera-4")).toBeNull();
    click("取消");
    click(/^测试-4/);
    click("替换");
    click("放大 测试-4");
    expect(screen.getAllByTestId(/^camera-/)).toHaveLength(1);
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.getAllByTestId(/^camera-/)).toHaveLength(4);
    click("十六宫格");
    click("四宫格");
    expect(screen.getByTestId("camera-4")).toBeVisible();
    closeCurrent("测试-4");
    expect(screen.queryByTestId("camera-4")).toBeNull();
    click("空窗 1");
    click(/^测试-0/);
    expect(screen.getByTestId("camera-0")).toBeVisible();
    click("下一页");
    expect(screen.queryByTestId("camera-0")).toBeNull();
    click(/^测试-4/);
    expect(screen.getByTestId("camera-4")).toBeVisible();
    click(/^测试-2/);
    expect(screen.getAllByTestId(/^camera-/)).toHaveLength(2);
    expect(screen.queryByRole("button", { name: "替换" })).toBeNull();
    click("上一页");
    expect(screen.queryByTestId("camera-2")).toBeNull();
  });

it("分页返回恢复该页的焦点，首窗已关闭时单画面仍播放当前选中的设备",
  /** 翻页和分屏切换共享可见的焦点，已关闭的窗口继续留空。 */
  (): void => {
    render(<MonitorWall {...props(5)} />);
    click("选择窗口 测试-2");
    click("下一页");
    click("上一页");
    expect(screen.getByRole("button", { name: "选择窗口 测试-2" })).toHaveAttribute("aria-pressed", "true");
    closeCurrent("测试-0");
    click("选择窗口 测试-2");
    click("下一页");
    click("上一页");
    click("单画面");
    expect(screen.getByTestId("camera-2")).toBeVisible();
    click("四宫格");
    expect(screen.getByRole("button", { name: "空窗 1" })).toBeVisible();
    closeCurrent("测试-2");
    click("下一页");
    click("上一页");
    click("单画面");
    expect(screen.getByTestId("camera-1")).toBeVisible();
  });

it("桌面切换布局、临时放大与还原保留播放实例，隐藏窗口不抢焦点或热度",
  /** 监视真实组件的挂载边界，确保不同分屏只变更位置与可见性。 */
  (): void => {
    render(<MonitorWall {...props()} stream />);
    const first = screen.getByTestId("camera-0");
    const second = screen.getByTestId("camera-1");
    click("热力图");
    click("选择窗口 测试-1");
    for (const layout of ["四宫格", "一主七辅", "十六宫格"]) {
      click("单画面");
      expect(first).not.toBeVisible();
      expect(first).toHaveAttribute("data-parked", "true");
      expect(first).toHaveAttribute("data-active", "false");
      expect(first).toHaveTextContent("实景");
      expect(screen.queryByRole("button", { name: "选择窗口 测试-0" })).toBeNull();
      expect(second).toBeVisible();
      expect(second).toHaveTextContent("dwell/5m/auto/80");
      click(layout);
      expect(screen.getByTestId("camera-0")).toBe(first);
      expect(first).toHaveAttribute("data-parked", "false");
      expect(first).toBeVisible();
      expect(screen.getByTestId("camera-1")).toBe(second);
    }
    click("放大 测试-0");
    expect(second).not.toBeVisible();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(second).toBeVisible();
    closeCurrent("测试-1");
    click("单画面");
    click("四宫格");
    expect(screen.queryByTestId("camera-1")).toBeNull();
  });

it("单画面切换通道最多延续四路，优先可见窗口，跨多画面分页清空离页订阅",
  /** 从单画面冷启动，不能为从未打开过的通道占用网关额度。 */
  (): void => {
    window.localStorage.setItem("monitor.layout.shop-one", "1");
    render(<MonitorWall {...props(6)} stream />);
    const first = screen.getByTestId("camera-0");
    expect(screen.getAllByTestId(/^camera-/)).toHaveLength(1);
    click("下一页");
    const second = screen.getByTestId("camera-1");
    expect(first).not.toBeVisible();
    click(/^测试-0/);
    expect(first).toBeVisible();
    expect(second).not.toBeVisible();
    for (const id of [2, 3, 4]) click(new RegExp("^测试-" + id));
    expect(screen.getAllByTestId(/^camera-/)).toHaveLength(4);
    expect(screen.queryByTestId("camera-1")).toBeNull();
    const fifth = screen.getByTestId("camera-4");
    click("四宫格");
    expect(fifth).toBeVisible();
    expect(screen.getByTestId("camera-5")).toBeVisible();
    expect(screen.getAllByTestId(/^camera-/)).toHaveLength(4);
    click("上一页");
    expect(screen.getAllByTestId(/^camera-/)).toHaveLength(4);
    expect(screen.queryByTestId("camera-4")).toBeNull();
    expect(screen.queryByTestId("camera-5")).toBeNull();
    click("单画面");
    click("更多操作");
    click("关闭全部预览");
    expect(screen.queryAllByTestId(/^camera-/)).toHaveLength(0);
  });

it("隐藏机位版本变化、离线和撤权立即释放，目录再恢复不预先重连",
  /** 旧机位与新机位不得因通道号相同混用画面。 */
  (): void => {
    const wall = props(4);
    const [active, updated, offline] = wall.channels;
    const { rerender } = render(<MonitorWall {...wall} stream />);
    click("单画面");
    expect(screen.getAllByTestId(/^camera-/)).toHaveLength(4);
    rerender(<MonitorWall {...wall} stream channels={[active,
      { ...updated, version: "p1.1.0000000000000000" }, { ...offline, online: false }]} />);
    expect(screen.getAllByTestId(/^camera-/)).toHaveLength(1);
    rerender(<MonitorWall {...wall} stream />);
    expect(screen.getAllByTestId(/^camera-/)).toHaveLength(1);
    click("四宫格");
    expect(screen.getAllByTestId(/^camera-/)).toHaveLength(4);
  });

it("监控列表和布局不展示预留通道，停用和授权中断各自标明原因",
  /** 管理入口保留给可管理的门店，即便最后一台摄像头也已解除绑定。 */
  (): void => {
    const wall = props(4);
    const [active, free, disabled, denied] = wall.channels;
    free.online = disabled.online = denied.online = false;
    free.device = { state: "unbound", lastSeen: null, analysis: false };
    disabled.device = { state: "disabled", lastSeen: null, analysis: false };
    denied.device = { state: "auth_required", lastSeen: null, analysis: false };
    const { rerender } = render(<MonitorWall {...wall} canManage />);
    const list = within(screen.getByLabelText("摄像头列表"));
    expect(list.getByText("1/3 在线")).toBeVisible();
    expect(list.getByText(active.label)).toBeVisible();
    expect(screen.queryByText(free.label)).toBeNull();
    expect(list.getByText("已停用")).toBeVisible();
    expect(list.getByText("需重新授权")).toBeVisible();
    expect(screen.getAllByTestId(/^camera-/)).toHaveLength(1);
    rerender(<MonitorWall {...wall} canManage channels={[free]} />);
    expect(list.getByText("0/0 在线")).toBeVisible();
    expect(screen.queryByRole("button", { name: "热力图" })).toBeNull();
    expect(screen.getByRole("button", { name: "管理设备" })).toBeEnabled();
    expect(screen.queryAllByTestId(/^camera-/)).toHaveLength(0);
  });

it("移动端默认单画面，手工分组只改变设备筛选，重排与改名不改变正在播放的通道",
  /** 设备筛选独立于授权目录，桌面偏好不增加移动端订阅。 */
  (): void => {
    viewport(true);
    window.localStorage.setItem("monitor.layout.shop-one", "4");
    const wall = props();
    const [first, second] = wall.channels;
    first.group = "一层";
    const { rerender } = render(<MonitorWall {...wall} />);
    expect(screen.getAllByTestId(/^camera-/)).toHaveLength(1);
    click(/^测试-1/);
    fireEvent.change(screen.getByLabelText("设备分组"), { target: { value: first.group } });
    expect(screen.queryByRole("button", { name: /^测试-1/ })).toBeNull();
    const preview = screen.getByTestId(second.id);
    rerender(<MonitorWall {...wall} channels={[{ ...second, label: "后门" }, first]} />);
    expect(screen.getByTestId(second.id)).toBe(preview);
    expect(screen.getByRole("button", { name: "选择窗口 后门" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.queryByRole("button", { name: "十六宫格" })).toBeNull();
    click("四宫格");
    expect(screen.getAllByText("空窗")).toHaveLength(2);
    expect(window.localStorage.getItem("monitor.layout.mobile.shop-one")).toBe("4");
  });

it("管理员仅提交门店、通道号与手工展示字段，保存成功重新获取授权目录",
  /** jsdom 未实现原生对话框，仅模拟显示与关闭。 */
  async (): Promise<void> => {
    const wall = props();
    const request = vi.fn().mockResolvedValue({ ok: true, status: 200 });
    vi.stubGlobal("fetch", request);
    const prototype = HTMLDialogElement.prototype;
    const needsDialog = !prototype.showModal;
    if (needsDialog) {
      prototype.showModal = /** 显示对话框。 */ function (): void { this.open = true; };
      prototype.close = /** 关闭对话框。 */ function (): void { this.open = false; };
    }
    const view = render(<MonitorWall {...wall} canManage />);
    try {
      click("管理设备");
      const dialog = within(screen.getByRole("dialog"));
      click("上移 测试-1");
      fireEvent.change(dialog.getAllByLabelText("设备名称")[0], { target: { value: "  市集  " } });
      fireEvent.change(dialog.getAllByLabelText("分组")[0], { target: { value: " 后场 " } });
      click("保存设置");
      await waitFor(/** 等待异步保存并请求权威目录。 */ (): void => { expect(wall.onRefresh).toHaveBeenCalledOnce(); });
      expect(request).toHaveBeenCalledWith("/api/monitor/labels", expect.objectContaining({
        method: "POST", body: JSON.stringify({ shop: "shop-one", devices: [
          { id: "camera-1", label: "市集", group: "后场" },
          { id: "camera-0", label: "测试-0", group: "" },
        ] }),
      }));
      expect(screen.queryByRole("dialog")).toBeNull();
    } finally {
      view.unmount();
      if (needsDialog) {
        Reflect.deleteProperty(prototype, "showModal");
        Reflect.deleteProperty(prototype, "close");
      }
    }
  });

it("仅向可见且有分析权限的机位常驻行人框，焦点、热力和标线独立切换",
  /** 只改变同一视频墙的目录，模拟授权更新、回到分屏和机位分析停用。 */
  (): void => {
    const wall = props();
    const view = render(<MonitorWall {...wall} stream />);
    const north = screen.getByTestId("camera-0");
    const south = screen.getByTestId("camera-1");
    expect(screen.queryByRole("button", { name: "标线" })).toBeNull();
    expect(north).toHaveAttribute("data-tracking", "false");
    expect(south).toHaveAttribute("data-tracking", "false");
    view.rerender(<MonitorWall {...wall} canOverlay canAnalyze stream />);
    expect(screen.queryByRole("button", { name: /分析预览|实时跟踪|脚点/ })).toBeNull();
    expect(north).toHaveAttribute("data-lines", "brief");
    expect(south).toHaveAttribute("data-lines", "brief");
    expect(north).toHaveAttribute("data-tracking", "true");
    expect(south).toHaveAttribute("data-tracking", "true");
    click("热力图");
    expect(screen.getByRole("button", { name: "实时画面" })).toHaveAttribute("aria-pressed", "false");
    expect(north).toHaveAttribute("data-tracking", "true");
    click("实时画面");
    click("标线");
    expect(north).not.toHaveAttribute("data-lines");
    click("选择窗口 测试-1");
    expect(north).toHaveAttribute("data-tracking", "true");
    expect(south).toHaveAttribute("data-tracking", "true");
    click("标线");
    click("放大 测试-1");
    expect(south).toHaveAttribute("data-lines", "detail");
    expect(north).toHaveAttribute("data-parked", "true");
    expect(north).toHaveAttribute("data-tracking", "false");
    view.rerender(<MonitorWall {...wall} canOverlay canAnalyze stream channels={[wall.channels[0], {
      ...wall.channels[1], device: { state: "online", analysis: false, lastSeen: null },
    }]} />);
    expect(screen.getByText("分析未启用")).toBeVisible();
    expect(south).toHaveAttribute("data-tracking", "false");
    view.rerender(<MonitorWall {...wall} stream />);
    expect(south).toHaveAttribute("data-tracking", "false");
    expect(south).not.toHaveAttribute("data-lines");
    view.rerender(<MonitorWall {...wall} canAnalyze />);
    expect(screen.getByTestId("camera-1")).toHaveAttribute("data-tracking", "true");
  });

it("焦点切换时只向新机位订阅正式热度",
  /** 热层跟随选中的窗口，保留停留与经过指标。 */
  (): void => {
    const wall = props();
    render(<MonitorWall {...wall} />);
    click("热力图");
    expect(screen.getByRole("button", { name: "停留" })).toBeVisible();
    expect(screen.getByRole("button", { name: "经过" })).toBeVisible();
    expect(screen.getByTestId("camera-0")).toHaveTextContent("dwell/5m/auto/80");
    click("选择窗口 测试-1");
    expect(screen.getByTestId("camera-0")).toHaveTextContent("实景");
    expect(screen.getByTestId("camera-1")).toHaveTextContent("dwell/5m/auto/80");
  });
