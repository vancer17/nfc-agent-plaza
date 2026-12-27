import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { StrictMode } from "react";
import type { ShopConfig, ShopPhoto } from "@/domain/shops";
import { Storefront } from "./storefront";
import { StorefrontPreview } from "./storefront-preview";

vi.mock("./storefront-map", () => ({
  StorefrontMap: ({ mode }: { mode: string }) => <div data-map-mode={mode} />,
}));

const photo: ShopPhoto = {
  id: "first", visible: true, itemId: null, caption: "门头", category: "exterior", takenOn: "",
  uploadedAt: "2026-01-01T12:00:00Z", cover: true, coverView: { fit: "cover", x: .3, y: .2, zoom: 2 },
};
const shop: ShopConfig = {
  merchant: { id: "store", name: "湘江春", category: "restaurant", categoryLabel: "餐饮", description: "",
    businessHours: "", address: "湖畔路 6 号", reviewTargets: [],
    mapPin: { lat: 30, lng: 120, crs: "wgs84", source: "manual", label: "入口" } },
  version: 1, status: "active", enabledApps: ["a1", "a2", "a3"], items: [], cards: [], facts: [], a2SamplePack: null,
  photos: [
    photo,
    { ...photo, id: "room", caption: "包间", category: "interior", cover: false },
    { ...photo, id: "hall", caption: "大厅", category: "interior", cover: false },
    { ...photo, id: "private", category: "kitchen", visible: false },
    { ...photo, id: "dish", category: "item", itemId: "food" },
  ],
};
const card = { cardId: "ABCDEF", pointLabel: "临窗桌台" };
const button = (name: string | RegExp) => screen.getByRole("button", { name });
const dialog = (name: string) => screen.getByRole("dialog", { name });
function click(name: string | RegExp) {
  const target = button(name);
  target.focus();
  fireEvent.click(target);
}
async function closed(name: string) {
  await waitFor(() => expect(screen.queryByRole("dialog", { name })).not.toBeInTheDocument());
}

const { showModal, close } = HTMLDialogElement.prototype;
beforeEach(() => {
  HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  HTMLDialogElement.prototype.close = function () { this.open = false; };
  history.replaceState({ route: "retained" }, "");
});
afterEach(() => {
  cleanup();
  Object.assign(HTMLDialogElement.prototype, { showModal, close });
});

it("服务地址按来源生成，商家体验优先使用指定路径，后台预览不能触发服务", () => {
  const { rerender } = render(<Storefront shop={shop} card={card} />);
  const hrefs = () => screen.getAllByRole("link").map(link => link.getAttribute("href"));
  expect(hrefs()).toEqual(["/t/ABCDEF/experience", "/t/ABCDEF/video", "/t/ABCDEF/member"]);
  rerender(<Storefront shop={shop} card={card} basePath="/s/store" />);
  expect(hrefs()).toEqual(["/s/store/experience", "/s/store/video", "/s/store/member"]);
  const path = "/merchant/stores/store/experience";
  const serviceHrefs = { a1: path + "/review", a2: path + "/video", a3: path + "/member" };
  rerender(<Storefront shop={shop} card={card} basePath={path} serviceHrefs={serviceHrefs} />);
  expect(hrefs()).toEqual(Object.values(serviceHrefs));
  rerender(<Storefront shop={shop} card={card} serviceHrefs={serviceHrefs} preview />);
  expect(screen.queryByRole("link")).not.toBeInTheDocument();
  expect(button("AI 帮我出片")).toBeDisabled();
});

it("封面按取景显示，点开只浏览这一张未裁剪原图，支持缩放、还原和 Esc 返回", async () => {
  render(<Storefront shop={shop} card={card} />);
  const image = screen.getByRole("img", { name: "湘江春门店封面" });
  expect(image).toHaveStyle({ objectFit: "cover", transform: "scale(2)" });
  expect(image).toHaveAttribute("src", "/api/shop-photos/store/first");
  click("查看完整封面");
  const viewer = dialog("完整封面");
  expect(within(viewer).queryByRole("button", { name: "下一张" })).not.toBeInTheDocument();
  const full = within(viewer).getByRole("img");
  expect(full).toHaveAttribute("src", "/api/shop-photos/store/first");
  click("放大图片");
  expect(full).toHaveStyle({ width: "150%" });
  click("还原图片");
  expect(full).toHaveStyle({ width: "100%" });
  fireEvent(viewer, new Event("cancel", { cancelable: true }));
  await closed("完整封面");
  expect(button("查看完整封面")).toHaveFocus();
});

it("相册仅显示可见的门店照片，浏览器后退逐层恢复原分类、焦点和页面状态", async () => {
  render(<StrictMode><Storefront shop={shop} card={card} /></StrictMode>);
  expect(screen.queryByRole("heading", { name: "门店相册" })).not.toBeInTheDocument();
  click("相册 3");
  const album = dialog("门店相册");
  expect(within(album).getAllByRole("button", { name: /大图/ })).toHaveLength(3);
  expect(within(album).queryByRole("button", { name: "后厨" })).not.toBeInTheDocument();
  click("店内环境");
  expect(within(album).getAllByRole("button", { name: /大图/ })).toHaveLength(2);
  click(/查看包间大图/);
  const viewer = dialog("商家照片");
  click("放大图片");
  click("下一张");
  expect(within(viewer).getByRole("img", { name: "大厅" })).toHaveStyle({ width: "100%" });
  history.back();
  await closed("商家照片");
  expect(button(/查看包间大图/)).toHaveFocus();
  expect(button("店内环境")).toHaveAttribute("aria-pressed", "true");
  history.back();
  await closed("门店相册");
  expect(button("相册 3")).toHaveFocus();
  expect(history.state).toEqual({ route: "retained" });
});

it("地址一次打开大地图，关闭回到此前的封面或小地图，图库也不切换底图", async () => {
  const { container } = render(<Storefront shop={shop} card={card} />);
  const hero = container.querySelector("[data-media-mode]");
  expect(container.querySelector("[data-map-mode]")).toBeNull();
  click("湖畔路 6 号");
  expect(hero).toHaveAttribute("data-media-mode", "expanded");
  expect(dialog("门店位置")).toHaveTextContent("湖畔路 6 号");
  click("关闭地图");
  await closed("门店位置");
  expect(hero).toHaveAttribute("data-media-mode", "album");
  expect(button("湖畔路 6 号")).toHaveFocus();
  click("地图");
  click("相册 3");
  click("关闭相册");
  await closed("门店相册");
  expect(hero).toHaveAttribute("data-media-mode", "compact");
  click("展开地图");
  history.back();
  await closed("门店位置");
  expect(button("展开地图")).toHaveFocus();
  expect(hero).toHaveAttribute("data-media-mode", "compact");
});

it("缺图显示小地图，缺坐标保留地址文本，未开通服务时不预留空栏目", () => {
  const empty = { ...shop, photos: [], enabledApps: [] };
  const { container, rerender } = render(<Storefront shop={empty} card={card} />);
  expect(container.querySelector("[data-map-mode=compact]")).not.toBeNull();
  expect(screen.queryByRole("button", { name: /相册/ })).not.toBeInTheDocument();
  rerender(<Storefront shop={{ ...empty, merchant: { ...shop.merchant, mapPin: null } }} card={card} />);
  expect(container.querySelector("[data-store-media]")).toBeNull();
  expect(screen.getByText("湖畔路 6 号").closest("button")).toBeNull();
  expect(screen.queryByText("到店服务")).not.toBeInTheDocument();
});

it("预览使用商家照片地址，关闭内层弹窗不退出预览", async () => {
  const onClose = vi.fn();
  render(<StorefrontPreview shop={shop} statusNote="预览" onClose={onClose} />);
  click("查看完整封面");
  expect(within(dialog("完整封面")).getByRole("img")).toHaveAttribute("src", "/api/merchant/shops/store/photos/first");
  click("关闭大图");
  await closed("完整封面");
  expect(onClose).not.toHaveBeenCalled();
  click("关闭预览");
  await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
});

it("门店项目类型使用通用名称和商户自定义显示名，不按行业改写为菜品或包厢", () => {
  const withItems = {
    ...shop,
    items: [
      { id: "food", merchantId: shop.merchant.id, type: "product" as const, typeLabel: "餐品", name: "招牌面", description: "" },
      { id: "space", merchantId: shop.merchant.id, type: "space" as const, name: "安静空间", description: "" },
    ],
  };
  render(<Storefront shop={withItems} card={card} />);
  expect(screen.getByText("餐品")).toBeInTheDocument();
  expect(screen.getAllByText("空间").length).toBeGreaterThan(0);
  expect(screen.queryByText("菜品")).not.toBeInTheDocument();
  expect(screen.queryByText("包厢")).not.toBeInTheDocument();
});
