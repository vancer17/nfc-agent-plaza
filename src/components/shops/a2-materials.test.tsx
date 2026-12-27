/**
 * 门店应用与出片素材集成测试，覆盖授权边界、旧照片兼容和标识暂存。
 * 只替代浏览器弹窗与上传接口，使用真实整店草稿回调。
 */
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SHOP_CATALOG_LIMITS, type ShopConfig, type ShopPhoto } from "@/domain/shops";
import { EntryEditor } from "./entry-editor";

const entrance: ShopPhoto = {
  id: "gate", itemId: null, category: "exterior", caption: "门头", visible: true, cover: true,
  coverView: { fit: "cover", x: .3, y: .6, zoom: 1.5 }, takenOn: "", uploadedAt: "2026-01-01T12:00:00Z",
};
const room: ShopPhoto = { ...entrance, id: "room", itemId: "work", category: "item", caption: "工作台", cover: false };
const brand: ShopPhoto = { ...entrance, id: "brand", category: "other", visible: false, cover: false, a2Enabled: true, a2Role: "logo" };
const legacy: ShopPhoto = { ...room, id: "legacy", itemId: "art", visible: false, a2Enabled: true };
const shop: ShopConfig = {
  merchant: { id: "store", name: "工作室", category: "other", categoryLabel: "其他", address: "", description: "",
    businessHours: "", reviewTargets: [] },
  status: "draft", enabledApps: [], a2SamplePack: null, version: 1, cards: [], facts: [],
  items: [
    { id: "work", merchantId: "store", type: "space", name: "手工坊", description: "", mainPhotoId: room.id },
    { id: "art", merchantId: "store", type: "space", name: "画室", description: "" },
  ],
  photos: [entrance, room, brand, legacy],
};
const { showModal, close } = HTMLDialogElement.prototype;
beforeEach(/** 模拟原生对话框打开与收起。 */ (): void => {
  HTMLDialogElement.prototype.showModal = /** 打开抽屉。 */ function (): void { this.open = true; };
  HTMLDialogElement.prototype.close = /** 关闭抽屉。 */ function (): void { this.open = false; };
});
afterEach(/** 先卸载抽屉，再恢复浏览器接口。 */ (): void => {
  cleanup();
  Object.assign(HTMLDialogElement.prototype, { showModal, close });
  vi.unstubAllGlobals();
});

/** 点击指定的无障碍按钮。 */
function click(name: string): void {
  fireEvent.click(screen.getByRole("button", { name }));
}

/** 经真实字段修改用途、说明与筛选。 */
function change(name: string, value: string): void {
  fireEvent.change(screen.getByLabelText(name), { target: { value } });
}

/** 使用品牌标识专用文件入口。 */
function upload(): void {
  fireEvent.change(screen.getByLabelText("选择品牌标识文件"), {
    target: { files: [new File(["logo"], "logo.png", { type: "image/png" })] },
  });
}

it("在应用关闭时选择门店和项目参考图，撤销旧标识不改变主页范围、封面和相册顺序",
  /** 验证按来源筛选后仍按原始位置写入整店草稿。 */ (): void => {
    const onChange = vi.fn();
    render(<EntryEditor shop={shop} saved={shop} onChange={onChange} onEditTags={vi.fn()} />);
    click("出片素材");
    const drawer = screen.getByRole("dialog", { name: "出片素材" });
    expect(within(drawer).getByLabelText("第 4 张照片的出片用途")).toHaveValue("reference");
    expect(drawer.querySelector("img")).toHaveAttribute("src", "/api/merchant/shops/store/photos/gate?size=thumb");
    change("筛选素材来源", "store");
    expect(screen.queryByLabelText("第 2 张照片的出片用途")).toBeNull();
    change("第 1 张照片的出片用途", "reference");
    change("第 3 张照片的出片用途", "off");
    change("筛选素材来源", "item:work");
    change("第 2 张照片的出片用途", "reference");
    change("第 2 张照片的素材说明", "  木工作品  ");
    change("筛选素材来源", "selected");
    expect(screen.queryByLabelText("第 3 张照片的出片用途")).toBeNull();
    click("查看第 4 张素材照片");
    const viewer = screen.getByRole("dialog", { name: "查看素材" });
    expect(within(viewer).getByRole("img")).toHaveAttribute("src", "/api/merchant/shops/store/photos/legacy");
    click("关闭大图");
    expect(screen.getByLabelText("筛选素材来源")).toHaveValue("selected");
    expect(screen.getByLabelText("第 1 张照片的素材说明")).toHaveValue(entrance.caption);
    expect(onChange).not.toHaveBeenCalled();
    click("应用到草稿");
    expect(onChange).toHaveBeenCalledExactlyOnceWith({ ...shop, photos: [
      { ...entrance, a2Enabled: true, a2Role: "reference" },
      { ...room, a2Enabled: true, a2Role: "reference", caption: "木工作品" },
      { ...brand, a2Enabled: false }, legacy,
    ] });
  });

it("取消、恢复旧用途及原说明都不回写，旧参考图改为标识时保留隐藏状态",
  /** 旧版缺省角色与未授权字段不应在无操作时被补写。 */ (): void => {
    const onChange = vi.fn();
    render(<EntryEditor shop={shop} saved={shop} onChange={onChange} onEditTags={vi.fn()} />);
    click("出片素材");
    change("第 1 张照片的出片用途", "logo");
    click("取消");
    click("出片素材");
    expect(screen.getByLabelText("第 1 张照片的出片用途")).toHaveValue("off");
    change("第 1 张照片的出片用途", "reference");
    change("第 1 张照片的素材说明", "不提交");
    change("第 1 张照片的出片用途", "off");
    change("第 4 张照片的出片用途", "logo");
    change("第 4 张照片的出片用途", "reference");
    click("应用到草稿");
    expect(onChange).not.toHaveBeenCalled();
    click("出片素材");
    change("第 4 张照片的出片用途", "logo");
    click("应用到草稿");
    expect(onChange).toHaveBeenCalledExactlyOnceWith({ ...shop, photos: [
      entrance, room, brand, { ...legacy, a2Role: "logo" },
    ] });
  });

it("上传品牌标识时锁定抽屉，失败可重试，应用只追加一张隐藏标识",
  /** 暂存成功不会直接公开或改变已有照片授权。 */ async (): Promise<void> => {
    const onChange = vi.fn();
    const onUploadingChange = vi.fn();
    const logo = { ...entrance, id: "new", caption: "", coverView: undefined };
    const request = vi.fn().mockResolvedValueOnce(Response.json({ error: "图片格式错误" }, { status: 400 }))
      .mockResolvedValueOnce(Response.json({ photo: logo }));
    vi.stubGlobal("fetch", request);
    render(<EntryEditor shop={shop} saved={shop} onChange={onChange} onEditTags={vi.fn()} onUploadingChange={onUploadingChange} />);
    click("出片素材");
    upload();
    expect(screen.getByRole("button", { name: "应用到草稿" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "取消" })).toBeDisabled();
    expect(await screen.findByRole("alert")).toHaveTextContent("logo.png · 图片格式错误");
    click("重试上传");
    expect(await screen.findByText("本次上传 · 主页隐藏")).toBeVisible();
    expect(onUploadingChange.mock.calls).toEqual([[true], [false], [true], [false]]);
    expect(request).toHaveBeenCalledTimes(2);
    expect(request).toHaveBeenCalledWith("/api/merchant/shops/store/photos", expect.objectContaining({ method: "POST" }));
    expect(onChange).not.toHaveBeenCalled();
    click("应用到草稿");
    expect(onChange).toHaveBeenCalledExactlyOnceWith({ ...shop, photos: [
      ...shop.photos, { ...logo, visible: false, cover: false, category: "other", a2Enabled: true, a2Role: "logo" },
    ] });
  });

it("全店照片配额包含项目和本次新标识，撤回后释放额度且不写入草稿",
  /** 避免旧数据接近容量上限时提交无法保存的草稿。 */ async (): Promise<void> => {
    const initial: ShopConfig = { ...shop, photos: Array.from({ length: SHOP_CATALOG_LIMITS.photos - 1 },
      /** 用项目照片占用门店共享额度。 */ (_, index: number): ShopPhoto => ({ ...room, id: "p" + index })) };
    const onChange = vi.fn();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ photo: brand })));
    render(<EntryEditor shop={initial} saved={initial} onChange={onChange} onEditTags={vi.fn()} />);
    click("出片素材");
    change("筛选素材来源", "selected");
    upload();
    expect(await screen.findByText(/照片已达全店上限/)).toBeVisible();
    expect(screen.getByRole("button", { name: "上传品牌标识" })).toBeDisabled();
    click("移除第 1 个新标识");
    expect(screen.getByRole("button", { name: "上传品牌标识" })).toBeEnabled();
    click("应用到草稿");
    expect(onChange).not.toHaveBeenCalled();
  });
