/** 纯界面交互。设备树只保存显示偏好，搜索和展开不触发取流。 */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MonitorTree } from "@/domain/monitor-tree";
import { CameraTree, TreeEditor } from "./camera-tree";

function initial(): MonitorTree {
  return {
    version: 1, groups: [],
    devices: [
      { id: "a", name: "前门", groupId: null, hidden: false },
      { id: "b", name: "前厅", groupId: null, hidden: false },
    ],
  };
}
function props(tree = initial()) {
  return {
    tree, open: true, visibleIds: ["a", "b"], selectedId: "a",
    onClose: vi.fn(), onSelect: vi.fn(), onManage: vi.fn(),
  };
}

function button(name: string) {
  return screen.getByRole("button", { name });
}
function change(name: string, value: string) {
  fireEvent.change(screen.getByLabelText(name), { target: { value } });
}

describe("设备树", () => {
  it("默认名称只展示一次编号，搜索使用持久化编号，排序不改变编号", () => {
    const tree = initial();
    tree.devices[0] = { ...tree.devices[0], number: 9, name: "摄像头 09" };
    tree.devices[1].number = 17;
    tree.groups.push({ id: "floor", name: "一楼", parentId: null });
    const setup = props(tree);
    const view = render(<CameraTree {...setup} />);
    expect(button("摄像头 09")).toHaveTextContent(/^摄像头 09$/);
    expect(button("17 前厅")).toBeVisible();
    view.rerender(<CameraTree {...setup} tree={{...tree, version: 2, devices: [...tree.devices].reverse()}} />);
    expect(button("17 前厅")).toBeVisible();
    change("搜索机位名称或编号", "09");
    expect(button("摄像头 09")).toBeVisible();
    expect(screen.queryByText("前厅")).toBeNull();
  });

  it("默认平铺，两路显示、一项选中，筛选和收起不更改播放机位", () => {
    const setup = props();
    const view = render(<CameraTree {...setup} />);
    expect(screen.getByRole("complementary", { name: "设备树" })).toBeVisible();
    expect(screen.queryByTitle("折叠所有分组")).not.toBeInTheDocument();
    expect(screen.getAllByRole("list")).toHaveLength(1);
    expect(button("01 前门")).toHaveAttribute("aria-pressed", "true");
    expect(button("02 前厅")).toHaveAttribute("data-visible", "true");
    expect(button("02 前厅")).toHaveAttribute("aria-pressed", "false");
    expect(screen.queryByLabelText("搜索机位名称或编号")).not.toBeInTheDocument();
    expect(screen.queryByText("2 / 2")).not.toBeInTheDocument();
    expect(setup.onSelect).not.toHaveBeenCalled();
    fireEvent.click(button("02 前厅"));
    expect(setup.onSelect).toHaveBeenCalledWith("b");
    view.rerender(<CameraTree {...setup} selectedId="b" visibleIds={["b"]} />);
    expect(screen.getByText("1 / 2")).toBeVisible();
    expect(button("01 前门")).toHaveAttribute("data-visible", "false");
    expect(button("02 前厅")).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(button("设备管理"));
    expect(setup.onManage).toHaveBeenCalledOnce();
    fireEvent.click(button("收起设备树"));
    expect(setup.onClose).toHaveBeenCalledOnce();
    view.rerender(<CameraTree {...setup} open={false} />);
    expect(screen.queryByRole("complementary")).not.toBeInTheDocument();
  });

  it("平铺列表放不下时提供搜索，筛选后仍可清除，恢复空间后自动收起", () => {
    let resize!: () => void;
    vi.stubGlobal("ResizeObserver", class {
      constructor(callback: () => void) { resize = callback; }
      observe() {}
      disconnect() {}
    });
    try {
      render(<CameraTree {...props()} />);
      const content = screen.getByRole("list");
      let height = 50;
      Object.defineProperty(content, "offsetHeight", { value: 100 });
      Object.defineProperty(content.parentElement, "clientHeight", { get: () => height });
      act(() => resize());
      change("搜索机位名称或编号", "02");
      expect(screen.queryByText("前门")).not.toBeInTheDocument();
      expect(button("02 前厅")).toBeVisible();
      fireEvent.click(button("清除搜索"));
      height = 120;
      act(() => resize());
      expect(button("01 前门")).toBeVisible();
      expect(screen.queryByLabelText("搜索机位名称或编号")).not.toBeInTheDocument();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("支持子分组检索与折叠，选中画面变化可定位被过滤的同组设备", () => {
    const tree = initial();
    tree.groups = [{ id: "f", name: "一楼", parentId: null }, { id: "s", name: "大堂", parentId: "f" }];
    tree.devices.forEach(device => { device.groupId = "s"; });
    const setup = props(tree);
    const view = render(<CameraTree {...setup} />);
    fireEvent.click(button("折叠所有分组"));
    expect(screen.queryByText("前厅")).not.toBeInTheDocument();
    change("搜索机位名称或编号", "大堂");
    expect(button("01 前门")).toBeVisible();
    expect(button("02 前厅")).toBeVisible();
    change("搜索机位名称或编号", "前门");
    expect(screen.queryByText("前厅")).not.toBeInTheDocument();
    fireEvent.click(screen.getByTitle("一楼"));
    view.rerender(<CameraTree {...setup} selectedId="b" />);
    expect(button("02 前厅")).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByLabelText("搜索机位名称或编号")).toHaveValue("");
  });

  it("隐藏机位时保留恢复入口，空清单可等待新的边缘来源", () => {
    const tree = initial();
    tree.devices.forEach(device => { device.hidden = true; });
    const setup = props(tree);
    const view = render(<CameraTree {...setup} visibleIds={[]} selectedId={null} />);
    expect(screen.getByRole("status")).toHaveTextContent("均已隐藏");
    expect(button("设备管理")).toBeVisible();
    view.rerender(<CameraTree {...setup} tree={{ ...tree, devices: [] }} visibleIds={[]} selectedId={null} />);
    expect(screen.getByRole("status")).toHaveTextContent("等待摄像头接入");
  });
});

describe("设备管理", () => {
  const prototype = HTMLDialogElement.prototype;
  const { showModal, close } = prototype;
  beforeEach(() => {
    prototype.showModal = function () { this.open = true; };
    prototype.close = function () { this.open = false; };
  });
  afterEach(() => {
    cleanup();
    Object.assign(prototype, { showModal, close });
  });

  it("有设备设置未保存时禁止切换到视频接入", () => {
    const onConnections = vi.fn();
    render(<TreeEditor tree={initial()} onClose={vi.fn()} onSave={vi.fn()} onConnections={onConnections} />);
    fireEvent.click(button("视频接入"));
    expect(onConnections).toHaveBeenCalledOnce();
    fireEvent.click(button("新建分组"));
    expect(button("视频接入")).toBeDisabled();
    expect(button("视频接入")).toHaveAttribute("title", "请先保存设备设置");
  });

  it("调序改名后仍对原设备提交持久化编号", async () => {
    const tree = initial();
    tree.devices[0] = { ...tree.devices[0], number: 2, name: "摄像头 02" };
    tree.devices[1].number = 9;
    const onSave = vi.fn(), onClose = vi.fn();
    render(<TreeEditor tree={tree} onClose={onClose} onSave={onSave} />);
    expect(screen.queryByRole("combobox")).not.toBeInTheDocument();
    fireEvent.click(button("下移设备 2"));
    expect(screen.getByLabelText("设备 2 名称")).toHaveValue("摄像头 02");
    change("设备 2 名称", "正门");
    fireEvent.click(button("保存"));
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    expect(onSave).toHaveBeenCalledWith({
      ...tree, devices: [tree.devices[1], { ...tree.devices[0], name: "正门" }],
    });
  });

  it("建组、同级换位、嵌套、归组、改名和隐藏仅更新设备树", async () => {
    const tree = initial();
    const onSave = vi.fn<(tree: MonitorTree) => Promise<void>>().mockResolvedValue(undefined);
    const onClose = vi.fn();
    render(<TreeEditor tree={tree} onClose={onClose} onSave={onSave} />);
    expect(button("保存")).toBeDisabled();
    fireEvent.click(button("新建分组"));
    change("分组 1 名称", "一楼");
    fireEvent.click(button("新建分组"));
    change("分组 2 名称", "前场");
    fireEvent.click(button("上移分组 2"));
    expect(screen.getByLabelText("分组 1 名称")).toHaveValue("前场");
    const floor = screen.getByLabelText("分组 1 上级");
    const parentId = (within(floor).getByRole("option", { name: "一楼" }) as HTMLOptionElement).value;
    change("分组 1 上级", parentId);
    expect(within(screen.getByLabelText("分组 2 上级")).getAllByRole("option")).toHaveLength(1);
    fireEvent.click(button("下移设备 1"));
    change("设备 2 名称", " 东门 ");
    const groupId = (within(screen.getByLabelText("设备 2 分组")).getByRole("option", {
      name: "一楼 / 前场",
    }) as HTMLOptionElement).value;
    change("设备 2 分组", groupId);
    expect(button("上移设备 2")).toBeDisabled();
    fireEvent.click(screen.getByLabelText("显示设备 2"));
    fireEvent.click(button("保存"));
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    expect(onSave).toHaveBeenCalledWith({
      version: 1,
      groups: [{ id: groupId, parentId, name: "前场" }, { id: parentId, name: "一楼", parentId: null }],
      devices: [tree.devices[1], { id: "a", name: "东门", groupId, hidden: true }],
    });
    expect(tree).toEqual(initial());
  });

  it("删除父级提升子组与直属机位，允许重新显示隐藏机位", async () => {
    const tree = initial();
    tree.groups = [{ id: "f", name: "一楼", parentId: null }, { id: "s", name: "大堂", parentId: "f" }];
    tree.devices[0] = { ...tree.devices[0], groupId: "f", hidden: true };
    tree.devices[1].groupId = "s";
    const onSave = vi.fn(), onClose = vi.fn();
    render(<TreeEditor tree={tree} onClose={onClose} onSave={onSave} />);
    fireEvent.click(button("删除分组 1"));
    fireEvent.click(screen.getByLabelText("显示设备 1"));
    fireEvent.click(button("保存"));
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    expect(onSave).toHaveBeenCalledWith({
      version: 1, groups: [{ id: "s", name: "大堂", parentId: null }],
      devices: [initial().devices[0], tree.devices[1]],
    });
  });

  it("验证重名，提交冲突后保留草稿并禁止覆盖新版本", async () => {
    const tree = initial();
    const onSave = vi.fn().mockRejectedValue(new Error("版本已变更"));
    const onClose = vi.fn();
    const view = render(<TreeEditor tree={tree} onSave={onSave} onClose={onClose} />);
    fireEvent.click(button("新建分组"));
    change("分组 1 名称", "Front");
    fireEvent.click(button("新建分组"));
    change("分组 2 名称", " front ");
    fireEvent.click(button("保存"));
    expect(screen.getByRole("alert")).toHaveTextContent("不可重复");
    expect(onSave).not.toHaveBeenCalled();
    change("分组 2 名称", "Back");
    fireEvent.click(button("保存"));
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("版本已变更"));
    view.rerender(<TreeEditor tree={{ ...tree, version: 2 }} onSave={onSave} onClose={onClose} />);
    expect(screen.getByLabelText("分组 2 名称")).toHaveValue("Back");
    expect(button("保存")).toBeDisabled();
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.click(button("取消"));
    expect(onClose).toHaveBeenCalledOnce();
  });
});
