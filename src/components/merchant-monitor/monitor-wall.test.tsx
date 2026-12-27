/** 视频墙专注于可见机位、清晰度和布局提交。播放器边界只记录实际请求的机位。 */
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { MonitorCamera, MonitorLayout } from "@/domain/monitor";
import type { ReportHeat } from "./analysis-overlay";
import { MonitorWall } from "./monitor-wall";

const draftKey = "monitor-layout:wall";
afterEach(/** 各用例使用同一标签页，清除未提交的测试布局。 */ () => sessionStorage.removeItem(draftKey));

const push = vi.hoisted(/** 记录切店目标，避免实际路由跳转。 */ () => vi.fn());
vi.mock("next/navigation", /** 门店范围选择器使用的路由。 */ () => ({
  useRouter: /** 以可观察的跳转替代浏览器导航。 */ () => ({ push }),
}));

vi.mock("./camera-player", () => ({
  /** 将浏览器播放会话替换为可断言的传参，测试不连接实际摄像头。 */
  CameraPlayer: ({ shopId, camera, quality, analysis }: {
    shopId: string; camera: MonitorCamera; quality: string; analysis: { wallId?: string; onHeatState: ReportHeat };
  }) => <>
    <span data-testid="channel" data-shop={shopId} data-source={camera.sourceId} data-wall={analysis.wallId}>{camera.id}/{quality}</span>
    <button onClick={() => analysis.onHeatState(analysis.wallId ?? camera.id, "available")}>开启分析{camera.id}</button>
    <button onClick={() => analysis.onHeatState(analysis.wallId ?? camera.id, "visible")}>显示热力{camera.id}</button>
    <button onClick={() => analysis.onHeatState(analysis.wallId ?? camera.id)}>关闭分析{camera.id}</button>
  </>,
}));

vi.mock("./analysis-editor", () => ({
  AnalysisEditor: ({ quality, onClose }: { quality: string; onClose: () => void }) =>
    <button onClick={() => onClose()}>关闭{quality}标定</button>,
}));

/** 平铺边缘清单中的启用机位，不使用测试分组。 */
function flat(cameras: MonitorCamera[]) {
  return {
    version: 0, groups: [],
    devices: cameras.filter(c => c.enabled).map(({ id, name }, i) => ({ id, name, groupId: null, hidden: false, number: i + 1 })),
  };
}

/** 八路机位中保留一路已禁用，首路同时具备主码流和子码流。 */
function setup(layout: MonitorLayout) {
  const cameras = Array.from({ length: 8 }, (_, index) => ({
    id: String(index), sourceId: `stream-${index}`, name: `机位${index}`,
    group: index % 2 === 0 ? "前厅" : "后场", enabled: index !== 1,
  }));
  const config = { version: 3, layout, cameras, order: cameras.map(camera => camera.id) };
  const sources = cameras.map(camera => ({ id: camera.sourceId, label: camera.name, hasSub: camera.id === "0" }));
  return { draftKey, config, sources, shops: [{ id: "shop", name: "门店" }], tree: flat(cameras),
    onSaveTree: vi.fn(), shopId: "shop", onSave: vi.fn().mockResolvedValue(true), onLocked: vi.fn() };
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
  it("单路按可见机位铺满，全部隐藏仍可恢复，未改动原分屏", () => {
    const props = setup(4);
    const hidden = props.tree.devices.map(device => ({ ...device, hidden: true }));
    const view = render(<MonitorWall {...props} tree={{ ...props.tree, devices: hidden }} />);
    expect(screen.getByText("所有机位均已隐藏")).toBeVisible();
    expect(screen.getByRole("button", { name: "设备管理" })).toBeVisible();
    expect(screen.getByRole("button", { name: "管理隐藏机位" })).toHaveAttribute("aria-haspopup", "dialog");
    view.rerender(<MonitorWall {...props} tree={{ ...props.tree, devices: [props.tree.devices[0], ...hidden.slice(1)] }} />);
    expect(channels()).toEqual(["0/main"]);
    expect(screen.getByRole("button", { name: "全屏" })).toBeVisible();
    expect(screen.queryByRole("group", { name: "分屏布局" })).not.toBeInTheDocument();
    click("更多操作");
    expect(screen.queryByText("客流详情")).not.toBeInTheDocument();
    expect(screen.queryByText(/本机不录像/)).not.toBeInTheDocument();
    expect(screen.queryByText("锁定监控")).not.toBeInTheDocument();
    view.rerender(<MonitorWall {...props} />);
    expect(screen.getByRole("button", { name: "四宫格" })).toHaveAttribute("aria-pressed", "true");
    expect(props.onSave).not.toHaveBeenCalled();
  });

  it("修改后切店需确认，暂停期间仍有保护，恢复原布局后可直接切换", /** 取消不应切店或丢弃草稿。 */ () => {
    const props = setup(2);
    const view = render(<MonitorWall {...props} />);
    push.mockClear();
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    /** 从单店切到所有门店。 */
    function switchScope(): void {
      fireEvent.change(screen.getByLabelText("门店范围"), { target: { value: "" } });
    }
    try {
      click("四宫格");
      switchScope();
      expect(push).not.toHaveBeenCalled();
      expect(screen.getByLabelText("门店范围")).toHaveValue("shop");
      expect(screen.getByRole("button", { name: "四宫格" })).toHaveAttribute("aria-pressed", "true");
      expect(window.dispatchEvent(new Event("beforeunload", { cancelable: true }))).toBe(false);
      view.rerender(<MonitorWall {...props} paused />);
      switchScope();
      expect(push).not.toHaveBeenCalled();
      confirm.mockReturnValue(true);
      switchScope();
      expect(push).toHaveBeenCalledWith("/merchant/monitor?scope=all");
      expect(sessionStorage.getItem(draftKey)).toBeNull();
      view.rerender(<MonitorWall {...props} />);
      expect(screen.getByRole("button", { name: "双路" })).toHaveAttribute("aria-pressed", "true");
      click("四宫格");
      click("还原布局");
      expect(sessionStorage.getItem(draftKey)).toBeNull();
      switchScope();
      expect(confirm).toHaveBeenCalledTimes(3);
      expect(push).toHaveBeenCalledTimes(2);
      expect(window.dispatchEvent(new Event("beforeunload", { cancelable: true }))).toBe(true);
      expect(props.onSave).not.toHaveBeenCalled();
    } finally {
      confirm.mockRestore();
    }
  });

  it("重进监控恢复本范围的分屏和换位，保存后清除，其他范围独立", /** 模拟前进、后退及刷新导致的组件重建。 */ async () => {
    const props = setup(2);
    const first = render(<MonitorWall {...props} />);
    click("四宫格");
    click("更多操作");
    click("交换画面");
    click("选择机位2换位");
    first.unmount();
    const order = ["2", "1", "0", ...props.config.order.slice(3)];
    expect(JSON.parse(sessionStorage.getItem(draftKey) ?? "null")).toEqual({ version: 3, layout: 4, order });
    const other = render(<MonitorWall {...props} draftKey="monitor-layout:other" />);
    expect(channels()).toEqual(["0/sub", "2/main"]);
    other.unmount();
    render(<MonitorWall {...props} />);
    expect(channels()).toEqual(["2/main", "0/sub", "3/main", "4/main"]);
    expect(screen.getByText("已恢复未保存的布局")).toBeVisible();
    expect(props.onSave).not.toHaveBeenCalled();
    click("保存布局");
    await waitFor(/** 等待成功回执清理备份。 */ () => expect(sessionStorage.getItem(draftKey)).toBeNull());
    expect(props.onSave).toHaveBeenCalledWith({ version: 3, layout: 4, order });
  });

  it("旧版只恢复未提交的修改，按新清单过滤过期机位，保存失败保留草稿", /** 旧版禁止自动写回。 */ async () => {
    const props = setup(4);
    props.onSave.mockRejectedValueOnce(new Error("布局已更新"));
    const draft = { version: 1, order: ["2", "old", "0", "1"] };
    sessionStorage.setItem(draftKey, JSON.stringify(draft));
    render(<MonitorWall {...props} />);
    expect(screen.getByText(/其他终端更新了布局/)).toBeVisible();
    expect(channels()).toEqual(["2/main", "0/sub", "3/main", "4/main"]);
    expect(props.onSave).not.toHaveBeenCalled();
    click("保存布局");
    expect(await screen.findByRole("alert")).toHaveTextContent("布局已更新");
    expect(props.onSave).toHaveBeenCalledWith({ version: 3, layout: 4, order: ["2", "0", "1", ...props.config.order.slice(3)] });
    expect(JSON.parse(sessionStorage.getItem(draftKey) ?? "null")).toEqual(draft);
    click("还原布局");
    expect(sessionStorage.getItem(draftKey)).toBeNull();
  });

  it("已被服务端保存的草稿不会在后续轮询时复活", /** 保存回执丢失后以重新读取的配置为准。 */ () => {
    const props = setup(4);
    sessionStorage.setItem(draftKey, JSON.stringify({ version: 2, layout: 4 }));
    const view = render(<MonitorWall {...props} />);
    expect(sessionStorage.getItem(draftKey)).toBeNull();
    view.rerender(<MonitorWall {...props} config={{ ...props.config, version: 4, layout: 2 }} />);
    expect(channels()).toEqual(["0/sub", "2/main"]);
    expect(screen.queryByRole("button", { name: "保存布局" })).toBeNull();
  });

  it.each(["{", '{"version":5,"layout":4}', '{"version":1,"layout":4,"url":"test"}',
    '{"version":3,"order":["2","2"]}', '{"version":3,"layout":9,"order":["other:camera"]}'])(
    "损坏、未来版本或跨范围的备份不能改变监控墙 %s", /** 非法备份会在授权后清除。 */ value => {
      sessionStorage.setItem(draftKey, value);
      render(<MonitorWall {...setup(2)} />);
      expect(channels()).toEqual(["0/sub", "2/main"]);
      expect(screen.queryByRole("button", { name: "保存布局" })).toBeNull();
      expect(sessionStorage.getItem(draftKey)).toBeNull();
    });

  it("树、底栏、菜单只显示一次默认机位编号", () => {
    const props = setup(2);
    props.tree.devices[0] = { ...props.tree.devices[0], name: "摄像头 08", number: 8 };
    render(<MonitorWall {...props} />);
    click("更多操作");
    expect(screen.getAllByTitle("摄像头 08")).toHaveLength(2);
    expect(screen.getByRole("button", { name: "摄像头 08" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.queryByText(/\d+\s+摄像头 08/)).not.toBeInTheDocument();
  });

  it("选择机位跨页定位，缩小到单路仍保留焦点，切换热力及设备树不更换播放器", () => {
    const props = setup(2);
    render(<MonitorWall {...props} />);
    click("选择机位2画面");
    expect(screen.getByRole("button", { name: "02 机位2" })).toHaveAttribute("aria-pressed", "true");
    const player = screen.getByText("2/main");
    expect(screen.queryByRole("button", { name: "热力图" })).not.toBeInTheDocument();
    click("开启分析2");
    click("热力图");
    click("近期经过");
    click("今日停留");
    expect(screen.getByRole("button", { name: "今日停留" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.queryByText(/今日停留\s*低/)).not.toBeInTheDocument();
    click("显示热力2");
    expect(screen.getByText(/今日停留\s*低/)).toBeVisible();
    click("关闭分析2");
    expect(screen.queryByRole("button", { name: "热力图" })).not.toBeInTheDocument();
    expect(screen.queryByText(/今日停留\s*低/)).not.toBeInTheDocument();
    click("收起设备树");
    click("展开设备树");
    expect(screen.getByText("2/main")).toBe(player);
    expect(screen.queryByRole("button", { name: "检测框" })).not.toBeInTheDocument();
    click("单路");
    expect(channels()).toEqual(["2/main"]);
    click("07 机位7");
    expect(channels()).toEqual(["7/main"]);
    click("1 大 5 小");
    expect(channels()).toEqual(["0/sub", "7/main"]);
    expect(screen.getByRole("button", { name: "07 机位7" })).toHaveAttribute("data-visible", "true");
    expect(props.onSave).not.toHaveBeenCalled();
    expect(props.onSaveTree).not.toHaveBeenCalled();
  });

  it("树重新排序和改名不换画格，隐藏机位保留布局中的位置", async () => {
    const props = setup(2);
    const view = render(<MonitorWall {...props} />);
    const player = screen.getByText("0/sub");
    const [first, second, ...rest] = props.tree.devices;
    const tree = { version: 1, groups: [], devices: [second, { ...first, name: "大门" }, ...rest] };
    view.rerender(<MonitorWall {...props} tree={tree} />);
    expect(screen.getByText("0/sub")).toBe(player);
    expect(screen.getByRole("button", { name: "01 大门" })).toHaveAttribute("aria-pressed", "true");
    view.rerender(<MonitorWall {...props} tree={{ ...tree, version: 2,
      devices: [{ ...second, hidden: true }, first, ...rest] }} />);
    expect(channels()).toEqual(["0/sub", "3/main"]);
    click("四宫格");
    click("保存布局");
    expect(props.onSave).toHaveBeenCalledWith({ version: 3, layout: 4, order: props.config.order });
    await waitFor(() => expect(screen.queryByRole("button", { name: "保存布局" })).not.toBeInTheDocument());
  });

  it("标定时远端切换分屏仍保持原码流，来源撤回时关闭标定", () => {
    const props = setup(2);
    const view = render(<MonitorWall {...props} />);
    click("更多操作");
    click("客流设置");
    view.rerender(<MonitorWall {...props} config={{ ...props.config, layout: 1, version: 4 }} />);
    expect(channels()).toEqual(["0/sub"]);
    click("关闭sub标定");
    expect(channels()).toEqual(["0/main"]);
    click("更多操作");
    click("客流设置");
    view.rerender(<MonitorWall {...props} sources={props.sources.slice(1)} />);
    expect(screen.queryByText("关闭main标定")).not.toBeInTheDocument();
  });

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
    click("更多操作");
    click("交换画面");
    click("选择机位2换位");
    const cameras = props.config.cameras.slice(0, 3);
    cameras.push({ ...cameras[0], id: "8", sourceId: "new", name: "新机位" });
    const config = { ...props.config, cameras, order: ["0", "1", "2", "8"] };
    const sources = [...props.sources.slice(0, 3), { id: "new", label: "新机位", hasSub: false }];
    view.rerender(<MonitorWall {...props} config={config} tree={flat(cameras)} sources={sources} />);
    expect(channels()).toEqual(["2/main", "0/sub", "8/main"]);
    expect(screen.queryByRole("button", { name: "管理机位" })).not.toBeInTheDocument();
    click("保存布局");
    expect(props.onSave).toHaveBeenCalledWith({ version: 3, layout: 4, order: ["2", "1", "0", "8"] });
    await waitFor(/** 保存后清空草稿。 */ () => expect(screen.queryByRole("button", { name: "保存布局" })).not.toBeInTheDocument());
  });

  it("固定主画面翻页，临时放大切主码流并恢复原分页", () => {
    render(<MonitorWall {...setup(6)} />);
    expect(channels()).toEqual(["0/sub", "2/main", "3/main", "4/main", "5/main", "6/main"]);
    click("下一页");
    expect(channels()).toEqual(["0/sub", "7/main"]);
    fireEvent.doubleClick(screen.getByRole("button", { name: "选择机位0画面" }));
    expect(channels()).toEqual(["0/main"]);
    click("返回分屏");
    expect(channels()).toEqual(["0/sub", "7/main"]);
    expect(screen.queryByRole("button", { name: "保存布局" })).not.toBeInTheDocument();
  });

  it("跨页换位只改目标通道，保留停用机位，版本冲突后允许还原", async () => {
    const props = setup(2);
    props.onSave.mockRejectedValueOnce(new Error("请重新载入配置"));
    render(<MonitorWall {...props} />);
    click("更多操作");
    click("交换画面");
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
    expect(screen.getByText("等待摄像头接入")).toBeInTheDocument();
    expect(channels()).toEqual(["2/main"]);
    const cameras = props.config.cameras.map(camera => ({ ...camera, enabled: false }));
    const onConnections = vi.fn();
    view.rerender(<MonitorWall {...props} tree={flat(cameras)} config={{ ...props.config, cameras, version: 4 }}
      onConnections={onConnections} />);
    expect(channels()).toEqual([]);
    expect(screen.getByRole("heading", { name: "等待摄像头接入" })).toBeVisible();
    expect(screen.queryByRole("group", { name: "分屏布局" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "全屏" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "更多操作" })).not.toBeInTheDocument();
    click("管理视频接入");
    expect(onConnections).toHaveBeenCalledOnce();
    view.rerender(<MonitorWall {...props} tree={flat([])} config={{ ...props.config, cameras: [], order: [], version: 4 }}
      onConnections={onConnections} />);
    click("添加设备");
    expect(onConnections).toHaveBeenCalledTimes(2);
  });
});

it("跨店同名机位定位、混排和分页只挂载当前九路，单店操作回到真实的门店和机位", () => {
  const shops = [{ id: "a", name: "一店" }, { id: "b", name: "二店" }];
  const cameras = Array.from({ length: 5 }, (_, index) => shops.map(shop => ({
    id: shop.id + ":cam" + index, sourceId: shop.id + ":src" + index, name: "设备" + index, group: "", enabled: true,
  }))).flat();
  const order = cameras.map(camera => camera.id);
  const tree = {
    version: 0, groups: shops.map(shop => ({ ...shop, parentId: null })),
    devices: cameras.map((camera, index) => ({ id: camera.id, name: camera.name, number: Math.floor(index / 2) + 1,
      hidden: false, groupId: camera.id.split(":")[0] })),
  };
  const sources = cameras.map(c => ({ id: c.sourceId, label: c.name, hasSub: false }));
  const onSave = vi.fn().mockResolvedValueOnce(true);
  render(<MonitorWall draftKey={draftKey} shops={shops} tree={tree} config={{ version: 0, layout: 9, order, cameras }} sources={sources}
    onSave={onSave} onSaveTree={vi.fn()} onLocked={vi.fn()} />);
  const players = () => screen.getAllByTestId("channel").map(el => [el.dataset.shop, el.dataset.source, el.dataset.wall]);
  expect(players()).toHaveLength(9);
  expect(players().slice(0, 2)).toEqual([["a", "src0", "a:cam0"], ["b", "src0", "b:cam0"]]);
  expect(screen.getByRole("link", { name: "一店设备管理" })).toHaveAttribute("href", "/merchant/monitor?shop=a&edit=tree");
  click("选择二店 · 设备0画面");
  click("更多操作");
  expect(screen.getByRole("link", { name: "前往门店设置客流" })).toHaveAttribute(
    "href", "/merchant/monitor?shop=b&camera=cam0&edit=analytics");
  click("交换画面");
  click("选择一店 · 设备0换位");
  expect(players().slice(0, 2)).toEqual([["b", "src0", "b:cam0"], ["a", "src0", "a:cam0"]]);
  fireEvent.change(screen.getByLabelText("搜索门店或机位"), { target: { value: "二店" } });
  click("05 设备4");
  expect(players()).toEqual([["b", "src4", "b:cam4"]]);
  click("保存布局");
  expect(onSave).toHaveBeenCalledWith({ version: 0, layout: 9, order: ["b:cam0", "a:cam0", ...order.slice(2)] });
});

it("跨店客流设置跳转只打开单店目标机位，不会误用首页第一台", async () => {
  render(<MonitorWall {...setup(2)} initialCamera="6" initialEdit="analytics" />);
  expect(channels()).toEqual(["5/main", "6/main"]);
  expect(screen.getByRole("button", { name: "选择机位6画面" })).toHaveAttribute("aria-pressed", "true");
  expect(await screen.findByRole("button", { name: "关闭main标定" })).toBeVisible();
});
