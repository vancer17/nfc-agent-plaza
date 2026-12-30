/** 顾客门店页和预览回归。验证照片可见性、主图取景与多层弹窗的返回交互。 */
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
beforeEach(/** 在 jsdom 提供原生弹窗和栏目导航所需的浏览器接口。 */ () => {
  vi.stubGlobal("ResizeObserver", class {
    /** 栏目实际尺寸由浏览器回归覆盖。 */
    observe(): void {}
    /** 允许导航在卸载时停止观测。 */
    disconnect(): void {}
  });
  HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  HTMLDialogElement.prototype.close = function () { this.open = false; };
  history.replaceState({ route: "retained" }, "");
});
afterEach(/** 恢复测试前的浏览器接口。 */ () => {
  cleanup();
  vi.unstubAllGlobals();
  Object.assign(HTMLDialogElement.prototype, { showModal, close });
});

it("服务地址按来源生成，商家体验优先使用指定路径，后台预览不能触发服务", () => {
  const { rerender } = render(<Storefront shop={shop} card={card} />);
  const hrefs = () => screen.getAllByRole("link").map(link => link.getAttribute("href"));
  expect(hrefs()).toEqual(["/t/ABCDEF/experience", "/t/ABCDEF/video", "/t/ABCDEF/member"]);
  rerender(<Storefront shop={shop} card={card} basePath="/s/store" />);
  expect(hrefs()).toEqual(["/s/store/experience", "/s/store/video", "/s/store/member"]);
  const path = "/merchant/stores/store/experience";
  const serviceHrefs = { a1: path + "/review", a2: path + "/video", a3: path + "/member", a5: path + "/manager" };
  rerender(<Storefront shop={shop} card={card} basePath={path} serviceHrefs={serviceHrefs} />);
  expect(hrefs()).toEqual([serviceHrefs.a1, serviceHrefs.a2, serviceHrefs.a3]);
  const withManager: ShopConfig = { ...shop, enabledApps: [...shop.enabledApps, "a5"] };
  rerender(<Storefront shop={withManager} card={card} serviceHrefs={serviceHrefs} />);
  expect(hrefs()).toEqual(Object.values(serviceHrefs));
  rerender(<Storefront shop={withManager} card={card} />);
  expect(screen.getByRole("link", { name: "和小禾聊聊" })).toHaveAttribute("href", "/t/ABCDEF/manager");
  rerender(<Storefront shop={withManager} card={card} basePath="/s/store" />);
  expect(screen.getByRole("link", { name: "和小禾聊聊" })).toHaveAttribute("href", "/s/store/manager");
  rerender(<Storefront shop={withManager} card={card} serviceHrefs={serviceHrefs} preview />);
  expect(button("和小禾聊聊")).toBeDisabled();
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
  expect(full.parentElement).toHaveAttribute("data-zoom", "150");
  click("还原图片");
  expect(full.parentElement).toHaveAttribute("data-zoom", "100");
  fireEvent(viewer, new Event("cancel", { cancelable: true }));
  await closed("完整封面");
  expect(button("查看完整封面")).toHaveFocus();
});

it("相册仅显示可见的门店照片，浏览器后退逐层恢复原分类、焦点和页面状态", /** 从封面进入分类相册。 */ async () => {
  render(<StrictMode><Storefront shop={shop} card={card} /></StrictMode>);
  expect(screen.getByRole("region", { name: "门店相册" })).toBeInTheDocument();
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
  expect(within(viewer).getByRole("img", { name: "大厅" }).parentElement).toHaveAttribute("data-zoom", "100");
  history.back();
  await closed("商家照片");
  expect(button(/查看包间大图/)).toHaveFocus();
  expect(button("店内环境")).toHaveAttribute("aria-pressed", "true");
  history.back();
  await closed("门店相册");
  expect(button("相册 3")).toHaveFocus();
  expect(history.state).toEqual({ route: "retained" });
});

it("主页相册仅列公开门店图，点缩略图直达对应原图，完整入口仍可按分类浏览", /** 核对两个入口的返回目标。 */ async () => {
  render(<Storefront shop={shop} card={card} />);
  const album = within(screen.getByRole("region", { name: "门店相册" }));
  const thumbnails = album.getAllByRole("button", { name: /浏览第/ });
  expect(thumbnails).toHaveLength(3);
  expect(album.getByRole("button", { name: "查看完整相册" })).toHaveTextContent("全部 3 张");
  const second = "浏览第 2 张门店照片，包间";
  expect(thumbnails[0]).toHaveAccessibleName(second);
  expect(thumbnails[2]).toHaveAccessibleName("浏览第 1 张门店照片，门头");
  expect(button(second).querySelector("img")).toHaveAttribute("src", "/api/shop-photos/store/room?size=thumb");
  click(second);
  const viewer = dialog("商家照片");
  expect(within(viewer).getByRole("img")).toHaveAttribute("src", "/api/shop-photos/store/room");
  fireEvent.keyDown(viewer, { key: "ArrowLeft" });
  expect(within(viewer).getByRole("img")).toHaveAttribute("src", "/api/shop-photos/store/first");
  history.back();
  await closed("商家照片");
  expect(button(second)).toHaveFocus();
  click("查看完整相册");
  expect(within(dialog("门店相册")).getByRole("button", { name: "店内环境" })).toBeVisible();
  click("关闭相册");
  await closed("门店相册");
  expect(button("查看完整相册")).toHaveFocus();
});

it("单张可见门店图只保留原图及可用地图入口", /** 隐藏照片与项目照片不计入门店图数量。 */ () => {
  const single = { ...shop, photos: [photo, ...shop.photos.slice(3)] };
  const { rerender } = render(<Storefront shop={single} card={card} />);
  expect(screen.queryByRole("button", { name: /相册/ })).not.toBeInTheDocument();
  expect(screen.queryByRole("region", { name: "门店相册" })).not.toBeInTheDocument();
  click("地图");
  expect(button("展开地图")).toBeVisible();
  click("封面");
  expect(button("查看完整封面")).toBeVisible();
  rerender(<Storefront shop={{ ...single, merchant: { ...shop.merchant, mapPin: null } }} card={card} />);
  expect(screen.queryByRole("group", { name: "门店图片与位置" })).not.toBeInTheDocument();
  expect(button("查看完整封面")).toBeVisible();
});

it("项目主图沿用取景，按原始顺序浏览，主图隐藏后使用同项目首张可见图", /** 同时验证无图项目不生成图片。 */ async () => {
  const items: ShopConfig["items"] = [
    { id: "food", merchantId: shop.merchant.id, type: "product", name: "牛肉面", mainPhotoId: "main", description: "" },
    { id: "tea", merchantId: shop.merchant.id, type: "product", name: "热茶", description: "" },
  ];
  const main: ShopPhoto = { ...photo, id: "main", caption: "汤底", category: "item", itemId: "food", cover: false };
  const photos = [...shop.photos, main, { ...main, id: "last", caption: "配菜" }];
  const { rerender } = render(<Storefront shop={{ ...shop, items, photos }} card={card} />);
  expect(screen.getByText("热茶")).toBeVisible();
  expect(screen.queryByRole("button", { name: /热茶/ })).not.toBeInTheDocument();
  const image = button(/牛肉面/).querySelector("img");
  expect(image).toHaveAttribute("src", "/api/shop-photos/store/main?size=thumb");
  expect(image).toHaveStyle({ objectFit: "cover", objectPosition: "30% 20%", transform: "scale(2)" });
  click(/牛肉面/);
  const viewer = dialog("牛肉面");
  expect(within(viewer).getByRole("img")).toHaveAttribute("src", "/api/shop-photos/store/main");
  expect(viewer).toHaveTextContent("2 / 3");
  fireEvent.keyDown(viewer, { key: "ArrowRight" });
  expect(within(viewer).getByRole("img")).toHaveAttribute("src", "/api/shop-photos/store/last");
  click("关闭项目详情");
  await closed("牛肉面");
  const hidden = [...shop.photos, { ...main, visible: false }];
  rerender(<Storefront shop={{ ...shop, items, photos: hidden }} card={card} preview />);
  expect(button(/牛肉面/).querySelector("img")).toHaveAttribute("src", "/api/merchant/shops/store/photos/dish?size=thumb");
  expect(button(/浏览第 1 张/).querySelector("img")).toHaveAttribute("src", "/api/merchant/shops/store/photos/first?size=thumb");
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
  expect(screen.queryByRole("group", { name: "项目类型" })).not.toBeInTheDocument();
  expect(screen.queryByRole("navigation", { name: "本店栏目" })).not.toBeInTheDocument();
  expect(screen.getByText("餐品")).toBeInTheDocument();
  expect(screen.getAllByText("空间").length).toBeGreaterThan(0);
  expect(screen.queryByText("菜品")).not.toBeInTheDocument();
  expect(screen.queryByText("包厢")).not.toBeInTheDocument();
});

it("相册摘要可用键盘遍历全部照片，自动封面排在最后，原图按原顺序打开", /** 摘要仅改变浏览入口的顺序。 */ async () => {
  const photos: ShopPhoto[] = Array.from({ length: 9 }, /** 由外观图自动补位，验证无显式封面的兼容行为。 */ (_, index) => ({
    ...photo, id: "image-" + index, caption: "实景" + index, category: index === 2 ? "exterior" : "interior", cover: false,
  }));
  render(<Storefront shop={{ ...shop, photos }} card={card} />);
  const album = within(screen.getByRole("region", { name: "门店相册" }));
  const buttons = album.getAllByRole("button", { name: /浏览第/ });
  expect(buttons).toHaveLength(photos.length);
  const sources = buttons.map(/** 验证相册不重复照片，所有入口只请求缩略图。 */ entry => {
    const image = entry.querySelector("img");
    expect(image).toHaveAttribute("loading", "lazy");
    return image?.getAttribute("src");
  });
  expect(new Set(sources).size).toEqual(photos.length);
  expect(sources.at(-1)).toBe("/api/shop-photos/store/image-2?size=thumb");
  buttons[0].focus();
  fireEvent.keyDown(buttons[0], { key: "ArrowRight" });
  expect(buttons[1]).toHaveFocus();
  fireEvent.keyDown(buttons[1], { key: "End" });
  expect(buttons[8]).toHaveFocus();
  fireEvent.click(buttons[8]);
  expect(dialog("商家照片")).toHaveTextContent("3 / 9");
  click("关闭大图");
  await closed("商家照片");
  expect(buttons[8]).toHaveFocus();
});

it("短简介并入门店资料，分段或长简介进入独立门店信息，均只出现一次", /** 少量项目和短相册无需额外导航。 */ () => {
  const short = "午餐营业至两点，晚餐请提前预约。";
  const { rerender } = render(<Storefront shop={{ ...shop, merchant: { ...shop.merchant, description: short } }} card={card} />);
  expect(screen.getByText(short).closest("header")).toBeInTheDocument();
  expect(screen.queryByRole("heading", { name: "门店信息" })).not.toBeInTheDocument();
  expect(screen.queryByRole("navigation", { name: "本店栏目" })).not.toBeInTheDocument();
  for (const description of [short.repeat(4), "周一至周五营业\n周末接受预约"]) {
    rerender(<Storefront shop={{ ...shop, merchant: { ...shop.merchant, description } }} card={card} />);
    const details = screen.getByRole("region", { name: "门店信息" });
    expect(details.textContent).toContain(description);
    expect(screen.getByRole("link", { name: "门店信息" })).toHaveAttribute("href", "#store-details");
  }
});

it("多类型项目超过默认行数后可筛选、展开，文字项目不打开空详情", /** 目录收起与分类互不遮挡少量结果。 */ () => {
  const items: ShopConfig["items"] = Array.from({ length: 7 }, /** 最后一项属于不同分类。 */ (_, index) => ({
    id: "item-" + index, merchantId: shop.merchant.id, name: "体验" + index, description: "",
    type: index === 6 ? "space" : "service",
  }));
  render(<Storefront shop={{ ...shop, items }} card={card} />);
  expect(screen.getByRole("navigation", { name: "本店栏目" })).toBeVisible();
  expect(screen.queryByText("体验6")).not.toBeInTheDocument();
  click("查看全部 7 项");
  expect(screen.getByText("体验6")).toBeVisible();
  click("空间");
  expect(screen.queryByText("体验0")).not.toBeInTheDocument();
  expect(screen.getByText("体验6")).toBeVisible();
  expect(screen.queryByRole("button", { name: /体验6/ })).not.toBeInTheDocument();
  click("全部");
  expect(screen.queryByText("体验6")).not.toBeInTheDocument();
});
