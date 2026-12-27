/** 门店与项目相册交互测试，覆盖选图、取景、上传重试、大图预览、显隐和批量调整。 */
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, afterEach, expect, it, vi } from "vitest";
import type { ShopPhoto } from "@/domain/shops";
import { ShopPhotoEditor } from "./photo-editor";

const photo: ShopPhoto = { id: "p1", visible: true, itemId: null, caption: "门头", category: "exterior",
  uploadedAt: "2026-01-01T12:00:00Z", takenOn: "", cover: true, a2Role: "logo", a2Enabled: true };
const photos: ShopPhoto[] = [
  photo, { ...photo, id: "p2", caption: "环境", category: "interior", cover: false },
  { ...photo, id: "p3", caption: "项目", itemId: "one", category: "item", cover: false },
];
const { showModal, close } = HTMLDialogElement.prototype;
/** 模拟 jsdom 尚未支持的模态框打开、关闭。 */
beforeEach((): void => {
  vi.stubGlobal("ResizeObserver", class {
    /** 测试使用初始取景尺寸。 */
    observe(): void {}
    /** 取景器销毁时释放模拟监听。 */
    disconnect(): void {}
  });
  HTMLDialogElement.prototype.showModal = /** 展示对话框。 */ function (): void { this.open = true; };
  HTMLDialogElement.prototype.close = /** 退出对话框。 */ function (): void { this.open = false; };
});
/** 先卸载模态框再还原浏览器对象。 */
afterEach((): void => {
  cleanup();
  Object.assign(HTMLDialogElement.prototype, { showModal, close });
  vi.unstubAllGlobals();
});

/** 操作指定按钮。 */
function click(name: string): void {
  fireEvent.click(screen.getByRole("button", { name }));
}

/** 编辑指定字段。 */
function fill(name: string, value: string): void {
  fireEvent.change(screen.getByLabelText(name), { target: { value } });
}

/** 取景确认必须等待当前候选照片的原图成功加载。 */
function loadPhoto(title: "门店封面" | "项目主图"): void {
  const image = screen.getByRole("img", { name: title + "取景" });
  Object.defineProperties(image, { naturalWidth: { value: 900 }, naturalHeight: { value: 600 } });
  fireEvent.load(image);
}

/** 一次拖入多张照片，成功项只追加一次，失败项单独重试。 */
it("拖入多张文件后显示进度，重试仅上传失败项", async (): Promise<void> => {
  const first = new File(["a"], "a.png", { type: "image/png" });
  const second = new File(["b"], "b.png", { type: "image/png" });
  const upload = vi.fn().mockResolvedValueOnce(Response.json({ photo }))
    .mockResolvedValueOnce(Response.json({ error: "请重试" }, { status: 503 }))
    .mockResolvedValueOnce(Response.json({ photo: photos[1] }));
  vi.stubGlobal("fetch", upload);
  const onChange = vi.fn<(photos: ShopPhoto[]) => void>();
  const { rerender } = render(<ShopPhotoEditor shopId="shop" itemId={null} photos={[]} onChange={onChange} />);
  const target = screen.getByRole("button", { name: /点击或拖放上传照片/ });
  expect(screen.getByLabelText("上传门店照片")).toHaveAttribute("multiple");
  fireEvent.drop(target, { dataTransfer: { files: [first, second] } });
  expect(screen.getByRole("status")).toHaveTextContent("正在上传 1/2");
  expect(await screen.findByRole("alert")).toHaveTextContent("b.png · 请重试");
  const pending: ShopPhoto = { ...photo, category: "other", cover: false, a2Enabled: false };
  expect(onChange).toHaveBeenCalledWith([pending]);
  rerender(<ShopPhotoEditor shopId="shop" itemId={null} photos={[pending]} onChange={onChange} />);
  click("重试失败照片");
  await waitFor(/** 两次成功写入上层。 */ (): void => { expect(onChange).toHaveBeenCalledTimes(2); });
  expect(upload).toHaveBeenCalledTimes(3);
  expect(upload.mock.calls[2][1].body.get("file").name).toBe("b.png");
  expect(onChange.mock.calls[1][0].map(/** 核对追加的照片编号。 */ (entry: ShopPhoto): string => entry.id)).toEqual(["p1", "p2"]);
  expect(screen.queryByRole("alert")).toBeNull();
});

/** 网格内拖放与按钮共用上传入口，封面角标只标识当前图，不新增操作。 */
it("单分类隐藏筛选，整张缩略图可接收多图拖放，批量管理期间禁用上传", async (): Promise<void> => {
  const fetch = vi.fn().mockResolvedValueOnce(Response.json({ photo: photos[1] }))
    .mockResolvedValueOnce(Response.json({ photo: { ...photos[1], id: "extra" } }));
  vi.stubGlobal("fetch", fetch);
  const change = vi.fn();
  render(<ShopPhotoEditor shopId="shop" itemId={null} photos={[photo]} onChange={change} />);
  expect(screen.queryByLabelText("按照片分类筛选")).toBeNull();
  expect(screen.getByRole("button", { name: "添加照片" })).toBeVisible();
  expect(screen.queryByRole("button", { name: /点击或拖放/ })).toBeNull();
  const thumbnail = screen.getByRole("button", { name: "查看第 1 张门店照片" });
  expect(thumbnail).toHaveAccessibleDescription("封面");
  const dataTransfer = { types: ["Files"], files: [new File(["a"], "a.png"), new File(["b"], "b.png")] };
  fireEvent.dragOver(thumbnail, { dataTransfer });
  fireEvent.drop(thumbnail, { dataTransfer });
  await waitFor(/** 多图仅写入一次相册。 */ (): void => { expect(change).toHaveBeenCalledOnce(); });
  expect(change.mock.calls[0][0]).toHaveLength(3);
  click("批量管理");
  expect(screen.queryByRole("button", { name: "添加照片" })).toBeNull();
  fireEvent.drop(screen.getByRole("button", { name: "选择第 1 张门店照片" }), { dataTransfer });
  expect(fetch).toHaveBeenCalledTimes(2);
});

/** 选中分类的最后一张图移走后，不让用户困在空列表里。 */
it("筛选后只剩单一分类仍可清除筛选，自动封面跟随剩余公开图", (): void => {
  const props = { shopId: "shop", itemId: null, onChange: vi.fn() };
  const { rerender } = render(<ShopPhotoEditor {...props} photos={photos} />);
  fill("按照片分类筛选", "exterior");
  rerender(<ShopPhotoEditor {...props} photos={photos.slice(1)} />);
  expect(screen.getByLabelText("按照片分类筛选")).toHaveValue("exterior");
  click("清除筛选");
  expect(screen.queryByLabelText("按照片分类筛选")).toBeNull();
  expect(screen.getByRole("button", { name: "查看第 1 张门店照片" })).toHaveAccessibleDescription("封面");
});

/** 普通上传只让新增图在草稿可见，不补公开同一相册的历史私有图。 */
it("首张公开项目照片自动成为主图，旧隐藏图和出片授权不变", async (): Promise<void> => {
  const hidden = { ...photos[2], visible: false };
  const all = [photo, hidden];
  const arriving = { ...photo, id: "new", visible: false, cover: false };
  vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(Response.json({ photo: arriving })));
  const change = vi.fn<(next: ShopPhoto[]) => void>();
  const pin = vi.fn();
  const props = { shopId: "shop", itemId: "one", onChange: change, onMainPhotoChange: pin };
  const { rerender } = render(<ShopPhotoEditor {...props} photos={all} />);
  expect(screen.queryByRole("region", { name: "项目主图" })).toBeNull();
  expect(screen.queryByRole("button", { name: "主图设置" })).toBeNull();
  fireEvent.change(screen.getByLabelText("上传项目照片"), { target: { files: [new File(["a"], "a.png")] } });
  await waitFor(/** 上传完成后交给项目局部草稿。 */ (): void => { expect(change).toHaveBeenCalledOnce(); });
  expect(change).toHaveBeenCalledWith([...all, { ...arriving, category: "item", itemId: "one", visible: true, a2Enabled: false }]);
  expect(pin).not.toHaveBeenCalled();
  rerender(<ShopPhotoEditor {...props} photos={change.mock.calls[0][0]} />);
  expect(screen.getAllByRole("button", { name: "主图设置" })).toHaveLength(1);
  expect(screen.getByRole("button", { name: "查看第 1 张项目照片" })).toHaveTextContent("已隐藏");
  expect(screen.getByRole("button", { name: "查看第 2 张项目照片" }).querySelector("[data-cover-frame]")).toBeInTheDocument();
});

/** 专属上传保留分类和旧封面照片，新增照片不再要求确认取景。 */
it("重试上传封面沿用原分类，上传成功后直接在草稿替换，原图仍可见", async (): Promise<void> => {
  const incoming = { ...photo, id: "new" };
  const upload = vi.fn().mockResolvedValueOnce(Response.json({ error: "上传中断" }, { status: 503 }))
    .mockResolvedValueOnce(Response.json({ photo: incoming }));
  vi.stubGlobal("fetch", upload);
  const change = vi.fn();
  render(<ShopPhotoEditor shopId="shop" itemId={null} photos={photos} onChange={change} />);
  fill("按照片分类筛选", "interior");
  click("更换封面");
  const input = screen.getByLabelText("上传门店封面");
  expect(input).not.toHaveAttribute("multiple");
  fireEvent.change(input, { target: { files: [new File(["a"], "a.png", { type: "image/png" })] } });
  expect(await screen.findByRole("alert")).toHaveTextContent("a.png · 上传中断");
  fill("按照片分类筛选", "exterior");
  click("重试上传封面");
  await waitFor(/** 无需中途强制取景。 */ (): void => { expect(change).toHaveBeenCalledOnce(); });
  expect(change).toHaveBeenCalledWith([{ ...photo, cover: false }, ...photos.slice(1),
    { ...incoming, category: "interior", a2Enabled: false }]);
  expect(screen.queryByRole("dialog")).toBeNull();
});

/** 恢复自动仅撤销门店封面标记，其他应用的授权和原图不受影响。 */
it("只展示一个门店封面入口，隐藏图须确认公开，恢复自动收在更多操作", (): void => {
  const hidden = { ...photos[1], visible: false };
  const change = vi.fn<(next: ShopPhoto[]) => void>();
  const { rerender } = render(<ShopPhotoEditor shopId="shop" itemId={null} photos={[photo, hidden, photos[2]]} onChange={change} />);
  expect(screen.queryByRole("button", { name: /设为封面|恢复自动/ })).toBeNull();
  click("更换封面");
  const picker = within(screen.getByRole("dialog", { name: "更换门店封面" }));
  expect(picker.getAllByRole("button", { name: /选择第/ })).toHaveLength(2);
  click("选择第 2 张照片 · 环境 · 已隐藏");
  fireEvent.click(within(screen.getByRole("dialog", { name: /公开照片/ })).getByRole("button", { name: "取消" }));
  expect(change).not.toHaveBeenCalled();
  click("选择第 2 张照片 · 环境 · 已隐藏");
  click("公开并设为封面");
  expect(change).toHaveBeenCalledWith([{ ...photo, cover: false }, { ...photos[1], cover: true }, photos[2]]);
  rerender(<ShopPhotoEditor shopId="shop" itemId={null} photos={change.mock.calls[0][0]} onChange={change} />);
  click("封面更多操作");
  click("恢复自动");
  expect(change).toHaveBeenLastCalledWith([{ ...photo, cover: false }, ...photos.slice(1)]);
});

/** 菜单退出不影响表单，只有真正更改分类才重写历史分类。 */
it("Esc 收起菜单并归还焦点，单图分类保持历史值和既有出片授权", (): void => {
  const legacy: ShopPhoto = { ...photos[1], category: "kitchen", takenOn: "2025-12-15", visible: false };
  const change = vi.fn();
  render(<ShopPhotoEditor shopId="shop" itemId={null} photos={[photo, legacy, photos[2]]} onChange={change} />);
  const label = "第 2 张门店照片更多操作";
  click(label);
  fireEvent.keyDown(screen.getByRole("button", { name: "更改分类" }), { key: "Escape" });
  expect(screen.getByRole("button", { name: label })).toHaveFocus();
  expect(screen.queryByRole("button", { name: "更改分类" })).toBeNull();
  click(label);
  click("更改分类");
  expect(screen.getByLabelText("照片分类")).toHaveValue("facility");
  fill("照片分类", "exterior");
  fill("照片分类", "facility");
  click("应用到草稿");
  expect(change).not.toHaveBeenCalled();
  click(label);
  click("更改分类");
  fill("照片分类", "interior");
  click("应用到草稿");
  expect(change).toHaveBeenCalledWith([photo, { ...legacy, category: "interior" }, photos[2]]);
});

/** 单张项目图从角标直接换图或独立取景，保留项目原图及门店封面。 */
it("单张主图调整取景不自动指定，上传替代图后保留旧图", async (): Promise<void> => {
  const change = vi.fn<(next: ShopPhoto[]) => void>();
  const pin = vi.fn();
  const props = { shopId: "shop", itemId: "one", onChange: change, onMainPhotoChange: pin };
  const { rerender } = render(<ShopPhotoEditor {...props} photos={photos} />);
  click("主图设置");
  click("调整主图取景");
  loadPhoto("项目主图");
  click("铺满裁剪");
  fill("等比缩放", "1.8");
  click("确定");
  const adjusted = change.mock.calls[0][0];
  expect(adjusted).toEqual([photo, photos[1], { ...photos[2], coverView: { fit: "cover", zoom: 1.8, x: .5, y: .5 } }]);
  expect(pin).not.toHaveBeenCalled();
  rerender(<ShopPhotoEditor {...props} photos={adjusted} />);
  const incoming = { ...photo, id: "new" };
  vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(Response.json({ photo: incoming })));
  const input = screen.getByLabelText("上传项目主图");
  const select = vi.spyOn(input, "click");
  click("主图设置");
  click("更换主图");
  expect(select).toHaveBeenCalledOnce();
  fireEvent.change(input, { target: { files: [new File(["a"], "a.png")] } });
  await waitFor(/** 上传后只指定新图。 */ (): void => { expect(pin).toHaveBeenCalledWith("new"); });
  expect(change).toHaveBeenLastCalledWith([...adjusted,
    { ...incoming, itemId: "one", category: "item", cover: false, a2Enabled: false }]);
});

/** 主图与其他项目、门店照片分开选取，指定与恢复均不调整照片的排列。 */
it("多张项目照片只有一个主图设置入口，公开选图立即指定并允许恢复自动", (): void => {
  const another = { ...photos[2], id: "p4", caption: "新项目图" };
  const all = [...photos, another, { ...photos[2], id: "p5", itemId: "two" }];
  const change = vi.fn();
  const pin = vi.fn();
  const props = { shopId: "shop", itemId: "one", onChange: change, onMainPhotoChange: pin, photos: all };
  const { rerender } = render(<ShopPhotoEditor {...props} />);
  click("主图设置");
  click("更换主图");
  const picker = within(screen.getByRole("dialog", { name: "更换项目主图" }));
  expect(picker.getAllByRole("button", { name: /选择第/ })).toHaveLength(2);
  click("选择第 2 张照片 · 新项目图");
  expect(pin).toHaveBeenCalledWith("p4");
  rerender(<ShopPhotoEditor {...props} mainPhotoId="p4" />);
  click("主图设置");
  click("恢复自动");
  expect(pin).toHaveBeenLastCalledWith(null);
  expect(change).not.toHaveBeenCalled();
});

/** 隐藏图仍在授权管理界面可见，不再自动打开文字、出片、日期等编辑项。 */
it("缩略图按需加载，点击直接查看授权原图，保留当前分类和隐藏标记", (): void => {
  const change = vi.fn();
  render(<ShopPhotoEditor shopId="shop" itemId={null} photos={[photo, { ...photos[1], visible: false }, photos[2]]} onChange={change} />);
  for (const image of screen.getAllByRole("img")) {
    expect(image).toHaveAttribute("loading", "lazy");
    expect(image.getAttribute("src")).toMatch(/\?size=thumb$/);
  }
  expect(screen.queryByText(/碰卡出片/)).toBeNull();
  fill("按照片分类筛选", "interior");
  click("查看第 2 张门店照片");
  const viewer = within(screen.getByRole("dialog", { name: "门店相册" }));
  expect(viewer.getByRole("img")).toHaveAttribute("src", "/api/merchant/shops/shop/photos/p2");
  expect(viewer.getByText("已隐藏")).toBeVisible();
  expect(viewer.queryByRole("button", { name: "下一张" })).toBeNull();
  click("关闭大图");
  expect(screen.getByLabelText("按照片分类筛选")).toHaveValue("interior");
  expect(change).not.toHaveBeenCalled();
});

/** 分类与显隐只修改选中的照片，保留历史取景、日期、说明和额外用途。 */
it("批量选择可同时更改分类、隐藏并取消指定封面，不触碰出片授权", (): void => {
  const change = vi.fn();
  render(<ShopPhotoEditor shopId="shop" itemId={null} photos={photos} onChange={change} />);
  fill("按照片分类筛选", "exterior");
  click("批量管理");
  fireEvent.click(screen.getByLabelText("全选当前列表"));
  click("批量编辑");
  fill("照片分类", "facility");
  fill("可见范围", "private");
  expect(screen.getByText(/隐藏指定封面后/)).toBeVisible();
  click("应用到草稿");
  expect(change).toHaveBeenCalledWith([{ ...photo, visible: false, cover: false, category: "facility" }, ...photos.slice(1)]);
});

/** 切换筛选解除选择，移除已授权素材时提示影响，保留其他项目照片。 */
it("切换分类不保留选择，批量移除需确认出片影响", (): void => {
  const change = vi.fn();
  render(<ShopPhotoEditor shopId="shop" itemId={null} photos={photos} onChange={change} />);
  click("批量管理");
  click("选择第 1 张门店照片");
  fill("按照片分类筛选", "interior");
  click("批量管理");
  expect(screen.getByRole("button", { name: "移除所选" })).toBeDisabled();
  click("选择第 2 张门店照片");
  click("移除所选");
  expect(screen.getByRole("dialog")).toHaveTextContent("碰卡出片");
  click("取消");
  expect(change).not.toHaveBeenCalled();
  click("移除所选");
  click("确认移除");
  expect(change).toHaveBeenCalledWith([photos[0], photos[2]]);
});

/** 所有隐藏和删除入口都同步清除指定编号，回退到公开候选图。 */
it.each([
  { mode: "单张", action: "隐藏" }, { mode: "单张", action: "移除" },
  { mode: "批量", action: "隐藏" }, { mode: "批量", action: "移除" },
])("$mode$action 指定主图后回退自动，保留其余照片", ({ mode, action }): void => {
  const fallback = { ...photos[2], id: "p4" };
  const change = vi.fn();
  const pin = vi.fn();
  render(<ShopPhotoEditor shopId="shop" itemId="one" photos={[...photos, fallback]} mainPhotoId="p3"
    onChange={change} onMainPhotoChange={pin} />);
  const batch = mode === "批量";
  if (batch) {
    click("批量管理");
    click("选择第 1 张项目照片");
  } else click("第 1 张项目照片更多操作");
  if (action === "移除") {
    click(batch ? "移除所选" : "移除照片");
    expect(pin).not.toHaveBeenCalled();
    click("确认移除");
    expect(change).toHaveBeenCalledWith([photo, photos[1], fallback]);
  } else {
    if (batch) {
      click("批量编辑");
      expect(screen.queryByLabelText("照片分类")).toBeNull();
      fill("可见范围", "private");
      click("应用到草稿");
    } else click("隐藏照片");
    expect(change).toHaveBeenCalledWith([photo, photos[1], { ...photos[2], visible: false }, fallback]);
  }
  expect(pin).toHaveBeenCalledWith(null);
});
