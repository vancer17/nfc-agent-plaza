/** 评价项目编辑交互：空默认、显式模板、通用类型与选填统计维度。 */
import { useState } from "react";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { ShopConfig } from "@/domain/shops";
import { EvaluationEditor } from "./evaluation-editor";

const initial: ShopConfig = {
  merchant: {
    id: "shop-review", name: "通用门店", category: "other", categoryLabel: "其他/综合",
    address: "", description: "", businessHours: "", reviewTargets: [], mapPin: null,
  },
  status: "draft", enabledApps: [], a2SamplePack: null, version: 1, cards: [], photos: [], items: [], facts: [],
};

let latest = initial;

/** 用真实受控状态承接组件 onChange，验证连续编辑后的项目与评价项。 */
function Harness({ start = initial }: { start?: ShopConfig }) {
  const [shop, setShop] = useState(start);
  return <EvaluationEditor shop={shop} uploading={false} onUploadingChange={() => undefined}
    onChange={(next) => { latest = next; setShop(next); }} onPhotosChange={(photos) => setShop((current) => ({ ...current, photos }))} />;
}

const { showModal, close } = HTMLDialogElement.prototype;
beforeEach(() => {
  latest = initial;
  HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  HTMLDialogElement.prototype.close = function () { this.open = false; };
});
afterEach(() => {
  cleanup();
  Object.assign(HTMLDialogElement.prototype, { showModal, close });
});

it("新店保持空白，评价模板只有显式导入后才写入通用评价项", () => {
  render(<Harness />);
  expect(screen.getByRole("heading", { name: /评价项目/ })).toBeInTheDocument();
  expect(screen.getByText("尚未添加评价项目")).toBeInTheDocument();
  expect(screen.getByText(/尚未启用通用评价项/)).toBeInTheDocument();
  expect(screen.queryByText(/面条|汤底|葱油/)).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "添加或导入通用评价项" }));
  const drawer = screen.getByRole("dialog", { name: "通用评价项" });
  fireEvent.change(within(drawer).getByLabelText("评价模板（可选）"), { target: { value: "restaurant-general" } });
  fireEvent.click(within(drawer).getByRole("button", { name: "导入所选模板" }));
  expect(within(drawer).getAllByText("口味满意").length).toBeGreaterThan(0);
  expect(screen.queryByText(/面条|汤底|葱油/)).not.toBeInTheDocument();
  expect(latest.facts.every((fact) => fact.itemId === null)).toBe(true);
});

it("项目类型使用通用选项并允许自定义显示名，统计维度可以留空", () => {
  render(<Harness />);
  fireEvent.click(screen.getByRole("button", { name: "添加评价项目" }));
  const drawer = screen.getByRole("dialog", { name: "添加评价项目" });
  fireEvent.change(within(drawer).getByLabelText("项目名称"), { target: { value: "上门护理" } });
  fireEvent.change(within(drawer).getByLabelText("项目类型"), { target: { value: "service" } });
  fireEvent.change(within(drawer).getByLabelText("类型显示名称（选填）"), { target: { value: "护理项目" } });
  fireEvent.click(within(drawer).getByRole("button", { name: "添加评价项" }));
  fireEvent.change(within(drawer).getByLabelText("顾客可勾选描述"), { target: { value: "服务过程专业" } });
  fireEvent.click(within(drawer).getByRole("button", { name: "完成" }));
  expect(screen.getByText("护理项目")).toBeInTheDocument();
  expect(latest.items[0]).toMatchObject({ type: "service", typeLabel: "护理项目", name: "上门护理" });
  expect(latest.facts.find((fact) => fact.label === "服务过程专业")).toMatchObject({ dimension: "", itemId: latest.items[0].id });
  expect(screen.queryByRole("textbox", { name: "搜索评价项目" })).not.toBeInTheDocument();
});

it("旧版菜品和房间标识以通用名称展示，不继续暴露特定行业文案", () => {
  const legacy: ShopConfig = {
    ...initial,
    items: [
      { id: "legacy-dish", merchantId: initial.merchant.id, type: "dish", name: "牛肉面", description: "" },
      { id: "legacy-room", merchantId: initial.merchant.id, type: "room", name: "安静包间", description: "" },
    ],
  };
  render(<Harness start={legacy} />);
  expect(screen.getByText("商品")).toBeInTheDocument();
  expect(screen.getByText("空间")).toBeInTheDocument();
  expect(screen.queryByText("菜品")).not.toBeInTheDocument();
  expect(screen.queryByText("包厢")).not.toBeInTheDocument();
});
