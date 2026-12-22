/** 账户页面导航、授权草稿及角色展示的边界。真实会话与数据隔离由服务端集成测试另行验证。 */
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { accountHome, workspaceGroups } from "@/components/merchant-shell/navigation-items";
import type { AccountDashboard, AccountIdentity, AccountUser } from "@/domain/account";
import { nextPage } from "./client";
import { Members, Roles } from "./members";
import { Profile } from "./profile";
import { constrain } from "./user-editor";

const staff: AccountIdentity = {
  username: "值班店员", userId: "staff", owner: "owner", contentOwner: "owner", sessionId: "current", expiresAt: 100,
  shopIds: ["east"], cameraScopes: { east: ["entrance"] }, role: "staff", permissions: ["monitor.view"],
};
const shops = [
  { id: "east", name: "东店" },
  { id: "west", name: "西店" },
];
const admin: AccountIdentity = { ...staff, role: "admin", userId: "admin", username: "管理员", shopIds: null };
const member: AccountUser = {
  id: "staff", username: staff.username, role: "staff", enabled: true, permissions: staff.permissions,
  shopIds: ["east"], limitedCameras: true,
};
const data: AccountDashboard = {
  account: admin, users: [
    { ...member, id: "original", username: "原管理员", role: "admin", founder: true },
    { ...member, id: admin.userId, username: admin.username, role: "admin" },
    member,
  ],
  sessions: [
    { id: "current", userId: "staff", username: staff.username, device: "手机", createdAt: 1, lastSeen: 2, expiresAt: 3, trusted: true },
    { id: "another", userId: "admin", username: admin.username, device: "电脑", createdAt: 1, lastSeen: 2, expiresAt: 3, trusted: false },
  ],
  shops, audit: [],
};

describe("工作台登录落点和菜单", /** 新登录身份不得复用旧用户的门店或管理链接。 */ (): void => {
  it("仅监控的店员可从工作台直接预览，其他功能无菜单", /** 只显示当前授权并提供可用入口。 */ (): void => {
    expect(accountHome(staff)).toBe("/merchant/monitor");
    expect(workspaceGroups(staff)).toMatchObject([{ label: "经营管理", items: [{ label: "门店监控" }] }]);
    expect(accountHome({ ...staff, permissions: [] })).toBe("/merchant/system?tab=profile");
    expect(accountHome({ ...staff, permissions: ["diagnosis.view"] })).toBe("/agents/operation-diagnosis");
    expect(workspaceGroups(admin).at(-1)?.label).toEqual("系统管理");
    expect(workspaceGroups().at(-1)?.label).toEqual("经营管理");
  });

  it.each([
    "//outside.invalid", "/./\/outside.invalid", "/\t/outside.invalid", "https://outside.invalid",
    "/merchant/monitor?shop=west", "/merchant/monitor?shop=east&shop=west", "/merchant/system?tab=users",
    "/merchant/reviews", "/api/account/dashboard", "/agents/operation-diagnosis", "/login",
  ])("拒绝不在店员权限内的返回地址 %s", /** 多个同名参数不得被解释成已授权的单店。 */ (path): void => {
    expect(nextPage(staff, path)).toBe("/merchant/monitor");
  });

  it("支持本店回跳及本人资料，管理角色可以返回用户管理", /** 允许保留合法的工作范围。 */ (): void => {
    for (const path of ["/merchant/monitor?shop=east", "/merchant/system?tab=profile"]) expect(nextPage(staff, path)).toBe(path);
    expect(nextPage(admin, "/merchant/system?tab=users")).toBe("/merchant/system?tab=users");
    expect(nextPage({ ...staff, permissions: ["store.view", "store.manage"] }, "/merchant/stores/west?shop=east")).toBe("/merchant");
  });

  it.each([
    "/merchant/federation?invite=private",
    "/merchant/system?tab=services&code=private",
    "/merchant/stores?tab=federation&shop=west&card=private#private",
  ])("互联书签 %s 只为管理员恢复固定入口",
    /** 店员即便获准编辑门店也没有互联授权。 */
    (path: string): void => {
      expect(nextPage(admin, path)).toBe("/merchant/stores?tab=federation");
      expect(nextPage(staff, path)).toBe("/merchant/monitor");
      expect(nextPage({ ...staff, permissions: ["store.view", "store.manage"] }, path)).toBe("/merchant");
    },
  );

  it.each([
    "/merchant/federation?tab=a&tab=b",
    "/merchant/system?tab=services&tab=profile",
    "/merchant/stores?tab=federation&tab=federation",
  ])("登录时不从歧义书签 %s 选择共享标签",
    /** 同名参数即使取值相同也不代表用户明确选择了某个页面。 */
    (path: string): void => { expect(nextPage(admin, path)).toBe("/merchant"); },
  );
});

describe("工作台管理范围", /** 管理员操作草稿仅在已授权门店范围内生效。 */ (): void => {
  it("去掉门店或前置权限后不会保留跨店内容和从属操作", /** 重新选中时要求明确授权。 */ (): void => {
    const scope = constrain({
      permissions: ["store.manage", "monitor.view", "monitor.heatmap", "content.manage", "system.audit.view"],
      shopIds: ["east", "closed"],
    }, shops);
    expect(scope).toEqual({ permissions: ["monitor.view", "monitor.heatmap"], shopIds: ["east"] });
    const reduced = constrain({ ...scope, permissions: ["monitor.heatmap", "store.view"] }, shops);
    expect(reduced).toEqual({ permissions: ["store.view"], shopIds: ["east"] });
    expect(constrain({ ...reduced, permissions: ["monitor.view"] }, shops).permissions).toEqual(["monitor.view"]);
  });

  it("初始管理员和当前用户没有危险编辑按钮", /** 页面只为可编辑的指定成员提供操作。 */ (): void => {
    render(<Members data={data} refresh={vi.fn()} />);
    expect(screen.getByRole("link", { name: "个人中心" })).toBeVisible();
    expect(screen.getByText("受保护")).toBeVisible();
    expect(screen.getByRole("button", { name: "删除" })).toBeVisible();
    expect(screen.getByRole("button", { name: "编辑" })).toBeVisible();
  });

  it("角色权限对照表跟随当前所选店员更新", /** 登录用户名作为成员选择项的重要识别信息。 */ (): void => {
    const user: AccountUser = { ...member, id: "new", username: "运营店员", permissions: ["store.view"] };
    render(<Roles data={{ ...data, users: [...data.users, user] }} refresh={vi.fn()} />);
    const row = within(screen.getByRole("row", { name: /查看实时监控/ }));
    expect(row.getAllByLabelText("已授权")).toHaveLength(2);
    fireEvent.change(screen.getByRole("combobox", { name: "选择店员" }), { target: { value: "new" } });
    expect(row.getAllByLabelText("已授权")).toHaveLength(1);
  });

  it("个人中心仅显示自己的登录终端且不同密码不会提交", /** 表单交互在浏览器校验阶段中止。 */ (): void => {
    render(<Profile data={{ ...data, account: staff }} refresh={vi.fn()} />);
    expect(screen.getByText("手机")).toBeVisible();
    expect(screen.queryByText("电脑")).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("新密码"), { target: { value: "mismatch-test" } });
    fireEvent.submit(screen.getByRole("button", { name: "保存新密码" }));
    expect(screen.getByRole("alert")).toHaveTextContent("两次输入的新密码不一致");
  });
});

describe("门店授权与保存复核", /** 实际浏览器入口与权限由独立集成测试核验，此处模拟服务端选择的复核步骤。 */ (): void => {
  const { showModal, close } = HTMLDialogElement.prototype;
  beforeAll(/** jsdom 环境补足原生模态框的打开状态。 */ (): void => {
    HTMLDialogElement.prototype.showModal ??= /** 打开测试弹窗。 */ function (this: HTMLDialogElement): void { this.open = true; };
    HTMLDialogElement.prototype.close ??= /** 隐藏测试弹窗。 */ function (this: HTMLDialogElement): void { this.open = false; };
  });
  afterAll(/** 仅还原当前测试补充的方法。 */ (): void => {
    if (!showModal) Reflect.deleteProperty(HTMLDialogElement.prototype, "showModal");
    if (!close) Reflect.deleteProperty(HTMLDialogElement.prototype, "close");
  });
  afterEach(/** 仅当前测试使用模拟的服务端响应。 */ (): void => { vi.unstubAllGlobals(); });

  it("未选门店时先校验，勾选监控只启用子权限，保存不需要摄像头或密码",
    /** 在近期已验证的情况下，提交门店和功能后一次完成。 */ async (): Promise<void> => {
      const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({ ok: true }));
      vi.stubGlobal("fetch", fetcher);
      const refresh = vi.fn();
      render(<Members data={data} refresh={refresh} />);
      fireEvent.click(screen.getByRole("button", { name: "添加用户" }));
      const form = within(screen.getByRole("dialog"));
      fireEvent.change(form.getByLabelText("用户名"), { target: { value: "值班用户" } });
      fireEvent.change(form.getByLabelText("初始密码"), { target: { value: "staff-test-password" } });
      const monitor = form.getByLabelText("查看实时监控");
      const heatmap = form.getByLabelText("查看热力图");
      expect(heatmap).toBeDisabled();
      const before = form.getAllByRole("checkbox").length;
      fireEvent.click(monitor);
      expect(heatmap).toBeEnabled();
      expect(form.getAllByRole("checkbox")).toHaveLength(before);
      expect(form.queryByText("可查看的摄像头")).not.toBeInTheDocument();
      expect(form.queryByLabelText("当前管理员密码")).not.toBeInTheDocument();
      fireEvent.click(form.getByRole("button", { name: "保存" }));
      expect(form.getByRole("alert")).toHaveTextContent("请至少选择一家门店");
      expect(fetcher).not.toHaveBeenCalled();
      fireEvent.click(form.getByLabelText("东店"));
      fireEvent.click(heatmap);
      fireEvent.click(monitor);
      expect(heatmap).not.toBeChecked();
      fireEvent.click(monitor);
      fireEvent.click(form.getByRole("button", { name: "保存" }));
      await waitFor(/** 更新成功后刷新用户列表。 */ (): void => { expect(refresh).toHaveBeenCalledOnce(); });
      expect(JSON.parse(String(fetcher.mock.calls[0][1]?.body))).toEqual({
        username: "值班用户", password: "staff-test-password", role: "staff", enabled: true,
        shopIds: ["east"], permissions: ["monitor.view"],
      });
    },
  );

  it("删除用户直接复核且仅提交用户标识与当前管理员密码", /** 避免把表单草稿带入删除请求。 */ async (): Promise<void> => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({ ok: true }));
    vi.stubGlobal("fetch", fetcher);
    const refresh = vi.fn();
    render(<Members data={data} refresh={refresh} />);
    fireEvent.click(screen.getByRole("button", { name: "删除" }));
    const form = within(screen.getByRole("dialog", { name: "删除用户" }));
    expect(form.getByText(/确认删除用户「值班店员」/)).toBeVisible();
    expect(fetcher).not.toHaveBeenCalled();
    fireEvent.change(form.getByLabelText("当前管理员密码"), { target: { value: "confirm-delete" } });
    fireEvent.click(form.getByRole("button", { name: "确认删除" }));
    await waitFor(/** 删除成功后刷新。 */ (): void => { expect(refresh).toHaveBeenCalledOnce(); });
    expect(JSON.parse(String(fetcher.mock.calls[0][1]?.body))).toEqual({ id: member.id, currentPassword: "confirm-delete" });
  });

  it("旧账号提示保留摄像头限制，身份复核可返回编辑，错误密码不能再次复用",
    /** 模拟两次保存、取消复核、输入错误密码及再次确认。 */ async (): Promise<void> => {
      const challenge = { error: "请确认你的管理员身份。" };
      const fetcher = vi.fn<typeof fetch>()
        .mockResolvedValueOnce(Response.json(challenge, { status: 428 }))
        .mockResolvedValueOnce(Response.json(challenge, { status: 428 }))
        .mockResolvedValueOnce(Response.json({ error: "密码不正确" }, { status: 403 }))
        .mockResolvedValueOnce(Response.json({ ok: true }));
      vi.stubGlobal("fetch", fetcher);
      const refresh = vi.fn();
      render(<Members data={data} refresh={refresh} />);
      fireEvent.click(screen.getByRole("button", { name: "编辑" }));
      const form = within(screen.getByRole("dialog"));
      expect(form.getByText(/原有的摄像头范围限制将保留/)).toBeVisible();
      fireEvent.change(form.getByLabelText("用户名"), { target: { value: "新的店员" } });
      fireEvent.change(form.getByLabelText("重置密码"), { target: { value: "staff-reset-password" } });
      fireEvent.click(form.getByLabelText("西店"));
      fireEvent.click(form.getByRole("button", { name: "保存" }));
      const first = await form.findByLabelText("当前管理员密码");
      expect(form.getByText("修改店员「新的店员」")).toBeVisible();
      expect(form.getByText(/2 家门店.*重置密码/)).toBeVisible();
      expect(form.getByText(challenge.error)).toBeVisible();
      expect(screen.getAllByRole("dialog")).toHaveLength(1);
      fireEvent.change(first, { target: { value: "not-submitted" } });
      fireEvent.click(form.getByRole("button", { name: "返回编辑" }));
      expect(form.getByLabelText("用户名")).toHaveValue("新的店员");
      expect(form.getByLabelText("重置密码")).toHaveValue("staff-reset-password");
      expect(form.getByLabelText("西店")).toBeChecked();
      fireEvent.click(form.getByRole("button", { name: "保存" }));
      const second = await form.findByLabelText("当前管理员密码");
      expect(second).toHaveValue("");
      fireEvent.change(second, { target: { value: "wrong" } });
      fireEvent.click(form.getByRole("button", { name: "确认保存" }));
      expect(await form.findByRole("alert")).toHaveTextContent("密码不正确");
      expect(second).toHaveValue("");
      fireEvent.change(second, { target: { value: "correct" } });
      fireEvent.click(form.getByRole("button", { name: "确认保存" }));
      await waitFor(/** 正确复核后才能刷新。 */ (): void => { expect(refresh).toHaveBeenCalledOnce(); });
      const original = JSON.parse(String(fetcher.mock.calls[0][1]?.body));
      expect(original).not.toHaveProperty("currentPassword");
      expect(original).not.toHaveProperty("limitedCameras");
      expect(original).not.toHaveProperty("cameraScopes");
      expect(JSON.parse(String(fetcher.mock.calls[3][1]?.body))).toEqual({ ...original, currentPassword: "correct" });
    },
  );
});
