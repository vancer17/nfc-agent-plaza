import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import type { ShopPhoto } from "@/domain/shops";
import { CoverFrame, moveCrop, type CoverCrop } from "./cover-frame";
import { CoverEditor } from "./cover-editor";
import { ShopPhotoEditor } from "./photo-editor";

const center: CoverCrop = { fit: "cover", x: .5, y: .5, zoom: 1 };
const box = { width: 640, height: 360 };
const square = { width: 750, height: 750 };
const click = (name: string) => fireEvent.click(screen.getByRole("button", { name }));

describe("封面画框", () => {
  it("无取景数据时完整展示，铺满时按相同的百分比对齐和缩放", () => {
    const { rerender } = render(<CoverFrame src="/test.webp" alt="门头" />);
    const image = screen.getByRole("img", { name: "门头" });
    expect(image).toHaveStyle({ objectFit: "contain" });
    rerender(<CoverFrame src="/test.webp" alt="门头" view={{ ...center, x: .25, y: 1, zoom: 2 }} />);
    expect(image).toHaveStyle({ objectFit: "cover", objectPosition: "25% 100%", transformOrigin: "25% 100%", transform: "scale(2)" });
  });

  it("方图、横图、竖图沿溢出方向拖动，放大后两轴移动，始终不露边", () => {
    expect(moveCrop(center, square, box, 300, 70)).toMatchObject({ x: .5, y: .25 });
    expect(moveCrop(center, { width: 2560, height: 720 }, box, -160, 10)).toMatchObject({ x: .75, y: .5 });
    expect(moveCrop(center, { width: 300, height: 600 }, box, 120, -230)).toMatchObject({ x: .5, y: .75 });
    expect(moveCrop({ ...center, zoom: 2 }, square, box, 1000, -1000)).toMatchObject({ x: 0, y: 1 });
    expect(moveCrop(center, square, { width: 320, height: 180 }, 20, 35)).toMatchObject({ x: .5, y: .25 });
  });
});

describe("商家取景", () => {
  const { showModal, close } = HTMLDialogElement.prototype;
  beforeEach(() => {
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
    HTMLDialogElement.prototype.showModal = function () { this.open = true; };
    HTMLDialogElement.prototype.close = function () { this.open = false; };
  });
  afterEach(() => {
    cleanup();
    Object.assign(HTMLDialogElement.prototype, { showModal, close });
    vi.unstubAllGlobals();
  });

  function open() {
    click("调整封面取景");
    const image = screen.getByRole("img", { name: "门店封面取景" });
    Object.defineProperties(image, { naturalWidth: { value: 750 }, naturalHeight: { value: 750 } });
    fireEvent.load(image);
    return image;
  }

  it("取消放弃临时调整，预览隐藏辅助线，键盘微调后应用；重置回完整展示", () => {
    const onApply = vi.fn();
    const { rerender } = render(<CoverEditor src="/cover" photoCount={4} hasPin onApply={onApply} />);
    open();
    click("铺满裁剪");
    fireEvent.change(screen.getByRole("slider"), { target: { value: "2" } });
    click("取消");
    expect(onApply).not.toHaveBeenCalled();
    const image = open();
    expect(image).toHaveStyle({ objectFit: "contain" });
    click("电脑");
    click("铺满裁剪");
    fireEvent.change(screen.getByRole("slider"), { target: { value: "2" } });
    const frame = screen.getByRole("group", { name: /调整封面位置/ });
    vi.spyOn(frame, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 640, 360));
    fireEvent.keyDown(frame, { key: "ArrowLeft" });
    click("预览取景");
    expect(frame).not.toHaveAttribute("data-editing");
    expect(screen.getByRole("status")).toHaveTextContent("不够清晰");
    click("应用取景");
    expect(onApply).toHaveBeenCalledWith({ ...center, zoom: 2, x: .5125 });
    rerender(<CoverEditor src="/cover" photoCount={4} hasPin view={onApply.mock.calls[0][0]} onApply={onApply} />);
    open();
    click("重置");
    click("应用取景");
    expect(onApply).toHaveBeenLastCalledWith({ fit: "contain" });
  });

  it("自动封面优先使用外观图，取消指定后提示实际封面，单独取景不会公开私有照片", () => {
    const photo: ShopPhoto = { id: "1", visible: true, itemId: null, caption: "", category: "interior",
      takenOn: "", uploadedAt: "2026-01-01T12:00:00Z", cover: true };
    function Album() {
      const [photos, setPhotos] = useState<ShopPhoto[]>([photo,
        { ...photo, id: "2", cover: false, category: "exterior" },
        { ...photo, id: "3", cover: false, visible: false }]);
      return <ShopPhotoEditor shopId="a" itemId={null} photos={photos} onChange={setPhotos} />;
    }
    render(<Album />);
    click("编辑第 1 张门店照片");
    expect(screen.getByText(/取消指定后将自动使用第 2 张/)).toBeInTheDocument();
    fireEvent.click(screen.getByLabelText(/设为封面/));
    click("完成");
    expect(screen.getByText("当前封面 · 自动").closest("button")).toHaveAttribute("aria-label", "编辑第 2 张门店照片");
    click("编辑第 3 张门店照片");
    open();
    click("铺满裁剪");
    click("应用取景");
    expect(screen.getByLabelText(/可见范围/)).toHaveValue("private");
    expect(screen.getByLabelText(/设为封面/)).not.toBeChecked();
    expect(screen.getByLabelText(/允许顾客用于碰卡出片/)).not.toBeChecked();
  });
});
