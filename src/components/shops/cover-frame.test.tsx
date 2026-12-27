/** 取景、缩略图加载与相册公开范围。 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { CoverFrame, moveCrop, type CoverCrop } from "./cover-frame";
import { CoverEditor } from "./cover-editor";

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

  /** 背景图也需要遵守浏览器的懒加载时机。 */
  it("缩略图加载完成后才展示对应的柔化背景，更换图片时不会沿用旧图", (): void => {
    const { container, rerender } = render(<CoverFrame src="/first" alt="照片" loading="lazy" />);
    expect(container.querySelector("[aria-hidden]")).toBeNull();
    fireEvent.load(screen.getByRole("img"));
    expect(container.querySelector("[aria-hidden]")?.getAttribute("style")).toContain("/first");
    rerender(<CoverFrame src="/second" alt="照片" loading="lazy" />);
    expect(container.querySelector("[aria-hidden]")).toBeNull();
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

  /** 项目取景不能覆盖无法加载的图片。 */
  it("项目主图不展示门店工具，图片未加载和失败时均不能应用取景", (): void => {
    const apply = vi.fn();
    const cancel = vi.fn();
    render(<CoverEditor src="/item" kind="item" photoCount={4} hasPin autoOpen onApply={apply}
      onDismiss={cancel} />);
    const submit = screen.getByRole("button", { name: "确定" });
    expect(submit).toBeDisabled();
    expect(screen.queryByText("地图")).toBeNull();
    expect(screen.queryByText("电脑")).toBeNull();
    fireEvent.error(screen.getByRole("img", { name: "项目主图取景" }));
    expect(screen.getByRole("alert")).toHaveTextContent("照片无法加载");
    expect(submit).toBeDisabled();
    click("取消");
    expect(apply).not.toHaveBeenCalled();
    expect(cancel).toHaveBeenCalledOnce();
  });

  it("取消放弃取景，键盘微调后确认，切回完整展示时清除裁剪", () => {
    const onApply = vi.fn();
    const { rerender } = render(<CoverEditor src="/cover" photoCount={4} hasPin onApply={onApply} />);
    open();
    click("铺满裁剪");
    fireEvent.change(screen.getByRole("slider"), { target: { value: "2" } });
    click("取消");
    expect(onApply).not.toHaveBeenCalled();
    const image = open();
    expect(image).toHaveStyle({ objectFit: "contain" });
    expect(screen.queryByRole("group", { name: "预览尺寸" })).toBeNull();
    click("铺满裁剪");
    fireEvent.change(screen.getByRole("slider"), { target: { value: "2" } });
    const frame = screen.getByRole("group", { name: /调整封面位置/ });
    vi.spyOn(frame, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 640, 360));
    fireEvent.keyDown(frame, { key: "ArrowLeft" });
    click("确定");
    expect(onApply).toHaveBeenCalledWith({ ...center, zoom: 2, x: .5125 });
    rerender(<CoverEditor src="/cover" photoCount={4} hasPin view={onApply.mock.calls[0][0]} onApply={onApply} />);
    open();
    click("完整展示");
    click("确定");
    expect(onApply).toHaveBeenLastCalledWith({ fit: "contain" });
  });
});
