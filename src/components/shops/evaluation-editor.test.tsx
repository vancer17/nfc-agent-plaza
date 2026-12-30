/** 验证全店标签与项目独立维护、局部校验和嵌套照片的撤销边界。 */
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ShopConfig, ShopFact } from "@/domain/shops";
import { EvaluationEditor, StoreTagEditor } from "./evaluation-editor";

const initial: ShopConfig = {
  merchant: {
    id: "shop-review", name: "通用门店", category: "other", categoryLabel: "其他/综合",
    address: "", description: "", businessHours: "", reviewTargets: [], mapPin: null,
  },
  status: "draft", enabledApps: [], a2SamplePack: null, version: 1, cards: [], photos: [], items: [], facts: [],
};
const original: ShopConfig = {
  ...initial,
  items: [
    { id: "dish", merchantId: initial.merchant.id, type: "dish", name: "牛肉面", description: "" },
    { id: "room", merchantId: initial.merchant.id, type: "room", name: "安静包间", description: "" },
  ],
  facts: [
    { id: "a", label: "环境整洁", dimension: "环境", itemId: null, enabled: true },
    { id: "b", label: "服务友好", dimension: "服务", itemId: null, enabled: false },
    { id: "a", label: "安静", dimension: "环境", itemId: "room", enabled: true },
  ],
  photos: [{ id: "sample", visible: true, itemId: "dish", caption: "原图", category: "item",
    takenOn: "", uploadedAt: "2026-01-01T12:00:00Z", cover: false }],
};

const { showModal, close } = HTMLDialogElement.prototype;
/** 为 jsdom 提供原生对话框的打开与关闭方法。 */
beforeEach((): void => {
  HTMLDialogElement.prototype.showModal = /** 展示对话框。 */ function (): void { this.open = true; };
  HTMLDialogElement.prototype.close = /** 关闭对话框。 */ function (): void { this.open = false; };
});
/** 还原对话框实现。 */
afterEach((): void => { cleanup(); Object.assign(HTMLDialogElement.prototype, { showModal, close }); });

/** 只关注组件向整店提交的结果。 */
function mount(shop: ShopConfig = initial, openItemId?: string) {
  const change = vi.fn<(shop: ShopConfig) => void>();
  render(<EvaluationEditor shop={shop} uploading={false} onUploadingChange={vi.fn()} onChange={change} openItemId={openItemId} />);
  return change;
}

/** 按控件可访问名称操作。 */
function click(name: string, scope: Pick<typeof screen, "getByRole"> = screen): void {
  fireEvent.click(scope.getByRole("button", { name }));
}

/** 输入指定字段内容。 */
function fill(name: string, value: string): void {
  fireEvent.change(screen.getByLabelText(name), { target: { value } });
}

/** 确保项目清单只有单一入口，全店标签集中于应用设置。 */
it("空项目列表没有重复的全店标签卡片", (): void => {
  const change = mount();
  expect(screen.getByRole("heading", { name: /本店项目/ })).toBeVisible();
  expect(screen.queryByText(/通用评价|全店标签/)).toBeNull();
  click("添加项目");
  click("应用到草稿");
  expect(screen.getByRole("alert")).toHaveTextContent("请填写项目名称");
  expect(screen.getByLabelText("项目名称")).toHaveFocus();
  click("取消");
  expect(change).not.toHaveBeenCalled();
});

/** 手工维护标签不会启用或重建旧标签。 */
it("不提供行业模板，手动添加维度时停用及专属标签均保留", (): void => {
  const change = vi.fn<(shop: ShopConfig) => void>();
  render(<StoreTagEditor shop={original} onChange={change} onDismiss={vi.fn()} />);
  expect(screen.queryByText("导入模板")).toBeNull();
  click("添加标签");
  fill("标签内容", "等位");
  fill("统计维度（选填）", "效率");
  expect(change).not.toHaveBeenCalled();
  click("应用到草稿");
  const next = change.mock.calls[0][0];
  expect(next.facts.slice(0, original.facts.length)).toEqual(original.facts);
  expect(next.facts.filter(/** 仅保留原停用标签。 */ (fact: ShopFact): boolean => fact.label === "服务友好")).toEqual([original.facts[1]]);
  expect(next.facts.slice(3).every(/** 新增的是全店标签。 */ (fact: ShopFact): boolean => fact.itemId === null)).toBe(true);
});

/** 项目与标签真正提交前不能污染外部草稿。 */
it("项目支持自定义类型，空白或重名标签在抽屉中修正后再应用", (): void => {
  const change = mount();
  click("添加项目");
  fill("项目名称", "上门护理");
  fill("项目类型", "service");
  fill("类型显示名称（选填）", "护理项目");
  click("添加标签");
  click("应用到草稿");
  expect(screen.getByRole("alert")).toHaveTextContent("请填写标签内容");
  expect(screen.getByLabelText("标签内容")).toHaveFocus();
  fill("标签内容", "服务过程专业");
  click("添加标签");
  fill("标签内容", " 服务过程专业 ");
  click("应用到草稿");
  expect(screen.getByRole("alert")).toHaveTextContent("重复");
  expect(change).not.toHaveBeenCalled();
  click("移除标签");
  click("应用到草稿");
  const next = change.mock.calls[0][0];
  expect(next.items[0]).toMatchObject({ type: "service", typeLabel: "护理项目", name: "上门护理" });
  expect(next.facts[0]).toMatchObject({ label: "服务过程专业", dimension: "", itemId: next.items[0].id });
});

/** 验证报价切换、控件显隐和人民币精度，非法输入不能污染门店项目。 */
it("新项目默认未标价，区间价校验上下限并以整数分提交，公开介绍独立保存", (): void => {
  const change = mount();
  click("添加项目");
  fill("项目名称", "场地预约");
  fill("对外介绍（选填）", "  可使用投影设备  ");
  fill("到店评价项目说明（选填）", "按使用体验评价");
  expect(screen.getByLabelText("价格")).toHaveValue("none");
  expect(screen.queryByLabelText("计价单位")).toBeNull();
  fill("价格", "range");
  fill("最高价（元）", "25.5");
  click("应用到草稿");
  expect(screen.getByRole("alert")).toHaveTextContent("请填写计价单位");
  fill("计价单位", " 小时 ");
  for (const bad of ["0", "-1", "1e1", "1.999", ""]) {
    fill("最低价（元）", bad);
    click("应用到草稿");
    expect(screen.getByRole("alert")).toHaveTextContent("最多两位小数");
  }
  fill("最低价（元）", "26");
  click("应用到草稿");
  expect(screen.getByRole("alert")).toHaveTextContent("最高价不能低于最低价");
  expect(change).not.toHaveBeenCalled();
  fill("最低价（元）", "19.99");
  click("应用到草稿");
  expect(change.mock.calls[0][0].items[0]).toMatchObject({
    description: "按使用体验评价", publicDescription: "可使用投影设备",
    price: { kind: "range", fen: 1999, maxFen: 2550, unit: "小时" },
  });
});

/** 已有报价可以撤销修改或显式清空，改为面议或免费后不保留数值。 */
it("已有项目正确回填起价，取消不更新，切换非金额报价不会带入旧金额和单位", (): void => {
  const change = mount({ ...original, items: [{ ...original.items[1], price: { kind: "from", fen: 101, unit: "次" } }] });
  expect(screen.getByText("1.01 元起 / 次")).toBeVisible();
  click("管理安静包间");
  expect(screen.getByLabelText("金额（元）")).toHaveValue("1.01");
  fill("价格", "fixed");
  fill("金额（元）", "999");
  click("取消");
  expect(change).not.toHaveBeenCalled();
  for (const kind of ["none", "negotiable", "free"]) {
    click("管理安静包间");
    expect(screen.getByLabelText("价格")).toHaveValue("from");
    fill("价格", kind);
    expect(screen.queryByLabelText("金额（元）")).toBeNull();
    expect(screen.queryByLabelText("计价单位")).toBeNull();
    click("应用到草稿");
    expect(change.mock.lastCall?.[0].items[0].price).toEqual({ kind });
  }
});

/** 嵌套照片应用只写入外层项目暂存。 */
it("取消项目会撤销已应用的子照片，未修改的已有项目不触发更新", (): void => {
  const change = mount(original);
  expect(screen.getByText("商品")).toBeVisible();
  expect(screen.getByText("空间")).toBeVisible();
  click("管理牛肉面");
  expect(screen.getByText("环境整洁")).toBeVisible();
  expect(screen.queryByText("服务友好")).toBeNull();
  click("第 1 张项目照片更多操作");
  click("隐藏照片");
  expect(screen.getByText("已隐藏")).toBeVisible();
  click("取消");
  click("管理牛肉面");
  expect(screen.queryByText("已隐藏")).toBeNull();
  expect(screen.getByRole("button", { name: "查看第 1 张项目照片" })).toBeVisible();
  click("应用到草稿");
  expect(change).not.toHaveBeenCalled();
});

/** 校验只定位当前范围，不要求一次修好多个旧项目。 */
it("恢复旧草稿时定位错误项目并允许逐个修正", (): void => {
  const change = mount({ ...original, items: original.items.map(/** 模拟未填写名称的旧草稿。 */ item => ({ ...item, name: "" })) }, "room");
  expect(screen.getByLabelText("项目名称")).toHaveFocus();
  fill("项目名称", "包间");
  click("应用到草稿");
  expect(change.mock.calls[0][0].items[0].name).toBe("");
  expect(change.mock.calls[0][0].items[1]).toMatchObject({ name: "包间", type: "room", id: "room" });
});

/** 校验移除确认范围，不影响全店和不同项目同编号的标签。 */
it("移除项目需确认，取消确认会保留编辑", (): void => {
  const change = mount(original);
  click("管理安静包间");
  click("移除项目");
  click("取消", within(screen.getByRole("dialog", { name: "移除项目" })));
  expect(change).not.toHaveBeenCalled();
  click("移除项目");
  click("确认移除");
  expect(change.mock.calls[0][0].facts).toEqual(original.facts.slice(0, 2));
});

/** 打开全店标签时，相册上传可能在后台结束。 */
it("编辑标签期间新完成的相册上传仍会保留", (): void => {
  const change = vi.fn<(shop: ShopConfig) => void>();
  const dismiss = vi.fn();
  const { rerender } = render(<StoreTagEditor shop={initial} onChange={change} onDismiss={dismiss} />);
  click("添加标签");
  fill("标签内容", "位置便利");
  const photos: ShopConfig["photos"] = [{ ...original.photos[0], itemId: null, category: "interior" }];
  rerender(<StoreTagEditor shop={{ ...initial, photos }} onChange={change} onDismiss={dismiss} />);
  click("应用到草稿");
  expect(change.mock.calls[0][0].photos).toEqual(photos);
  expect(change.mock.calls[0][0].facts[0].label).toBe("位置便利");
});
