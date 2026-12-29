import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AccountMenu } from "./account-menu";
import { AccountSettings } from "./account-settings";
import { LoginForm } from "./login-form";
import { clearWorkspaceData, loginDestination } from "./session";

const user = { id: "account-id", username: "shop_one", displayName: "一号店" };
const login = { setup: false, canSetup: false, expired: false, next: "/merchant" };
const password = "Test-password-123";

function enter(label: string, value: string) {
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
}

const { showModal, close } = HTMLDialogElement.prototype;
afterEach(() => {
  vi.unstubAllGlobals();
  Object.assign(HTMLDialogElement.prototype, { showModal, close });
});

describe("经营端身份", () => {
  it("只允许回到站内工作台或账号页面，保留监控深链接", () => {
    for (const target of ["//external.example", "/\\external.example", "/login", "/api/auth/session",
      "/merchant/..//external.example", "https://external.example", ["a", "b"], undefined]) {
      expect(loginDestination(target)).toBe("/merchant");
    }
    const path = "/merchant/monitor?shop=demo&camera=2#details";
    expect(loginDestination(path)).toBe(path);
    expect(loginDestination("/account")).toBe("/account");
    expect(loginDestination("/agents/tap-video?from=workspace")).toBe("/agents/tap-video?from=workspace");
  });

  it("退出只清除经营端草稿，保留匿名顾客创作", () => {
    const merchantKeys = ["shop-edit:v1:shop", "monitor-layout:v1:shop", "b1:chat:v1:shop",
      "b2:unsaved-draft:task", "a2:cutout:merchant:record"];
    for (const key of [...merchantKeys, "store-visit:card", "a2:cutout:customer:record"]) sessionStorage.setItem(key, "demo");
    clearWorkspaceData();
    for (const key of merchantKeys) expect(sessionStorage.getItem(key)).toBeNull();
    expect(sessionStorage.getItem("store-visit:card")).toBe("demo");
    expect(sessionStorage.getItem("a2:cutout:customer:record")).toBe("demo");
  });

  it("游客只显示登录入口，已登录账号可打开、关闭菜单", () => {
    const view = render(<AccountMenu user={null} />);
    expect(screen.getByRole("link", { name: "登录" })).toHaveAttribute("href", "/login");
    view.rerender(<AccountMenu user={user} />);
    const trigger = screen.getByRole("button", { name: /账号菜单/ });
    fireEvent.click(trigger);
    expect(screen.getByRole("link", { name: "账号与安全" })).toHaveAttribute("href", "/account");
    fireEvent.keyDown(document, { key: "Escape" });
    expect(trigger).toHaveFocus();
    expect(screen.queryByText("退出登录")).not.toBeInTheDocument();
  });

  it("退出当前设备时暂停会话监听，避免与其他标签页同时跳转", async () => {
    const close = vi.fn();
    vi.stubGlobal("BroadcastChannel", class extends EventTarget { close = close; });
    const logout = Promise.withResolvers<Response>();
    vi.stubGlobal("fetch", vi.fn().mockReturnValue(logout.promise));
    render(<AccountMenu user={user} />);
    fireEvent.click(screen.getByRole("button", { name: /账号菜单/ }));
    fireEvent.click(screen.getByText("退出登录"));
    expect(close).toHaveBeenCalledOnce();
    logout.resolve(Response.json({ error: "请稍后重试。" }, { status: 503 }));
    expect(await screen.findByRole("alert")).toHaveTextContent("请稍后重试。");
    expect(screen.getByText("退出登录")).toBeEnabled();
  });

  it("未获首次开户权限的浏览器只提示刷新", () => {
    render(<LoginForm {...login} setup />);
    expect(screen.getByText("工作台尚未初始化")).toBeInTheDocument();
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
  });

  it("局域网空站直接显示创建账号，不提示认领已有门店", () => {
    render(<LoginForm {...login} setup canSetup lanSetup />);
    expect(screen.getByRole("button", { name: "创建账号" })).toBeEnabled();
    expect(screen.queryByText(/已有门店/)).not.toBeInTheDocument();
  });

  it("登录失败保留表单，错误可读，不在地址中传递口令", async () => {
    const request = vi.fn().mockResolvedValue(Response.json({ error: "账号或密码不正确。" }, { status: 401 }));
    vi.stubGlobal("fetch", request);
    render(<LoginForm {...login} expired />);
    expect(screen.getByRole("status")).toHaveTextContent("登录已失效");
    enter("用户名", user.username);
    enter("密码", password);
    fireEvent.click(screen.getByLabelText("保持登录 30 天"));
    fireEvent.click(screen.getByRole("button", { name: "登录" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("账号或密码不正确。");
    expect(request).toHaveBeenCalledWith("/api/auth/login", expect.objectContaining({
      method: "POST", body: JSON.stringify({ username: user.username, password, remember: true }),
    }));
    expect(screen.getByLabelText("用户名")).toHaveValue(user.username);
  });

  it.each(["setup", "register", "recover"])("%s 需要确认保存恢复码才能继续", async mode => {
    const request = vi.fn().mockResolvedValue(Response.json({ user, recoveryCode: "SAVE-ME" }));
    vi.stubGlobal("fetch", request);
    render(<LoginForm {...login} setup={mode === "setup"} canSetup />);
    if (mode === "recover") {
      fireEvent.click(screen.getByText("忘记密码？"));
      enter("恢复码", "OLD-CODE");
    } else {
      if (mode === "register") fireEvent.click(screen.getByText("注册账号"));
      enter("显示名称", user.displayName);
    }
    enter("用户名", user.username);
    enter("新密码", password);
    enter("确认新密码", password + "a");
    const submit = screen.getByRole("button", { name: /注册并登录|创建账号并绑定门店|重设密码并登录/ });
    fireEvent.click(submit);
    expect(screen.getByRole("alert")).toHaveTextContent("不一致");
    expect(request).not.toHaveBeenCalled();
    enter("确认新密码", password);
    fireEvent.click(submit);
    expect(await screen.findByText("SAVE-ME")).toBeInTheDocument();
    expect(request.mock.calls[0][0]).toBe(mode === "recover" ? "/api/auth/recover" : "/api/auth/register");
    expect(JSON.parse(request.mock.calls[0][1].body).setup).toBe(mode === "setup" ? true : undefined);
    const next = screen.getByRole("button", { name: "继续" });
    expect(next).toBeDisabled();
    fireEvent.click(screen.getByLabelText("我已保存恢复码"));
    expect(next).toBeEnabled();
  });

  it("列出当前设备并确认撤销其他设备，当前会话不受影响", async () => {
    HTMLDialogElement.prototype.showModal = function () { this.open = true; };
    HTMLDialogElement.prototype.close = function () { this.open = false; };
    const device = { lastActiveAt: 1, createdAt: 1, expiresAt: 2 };
    const request = vi.fn().mockResolvedValueOnce(Response.json({ user, devices: [
      { ...device, id: "current", name: "电脑", current: true },
      { ...device, id: "phone", name: "手机", current: false },
    ] })).mockResolvedValueOnce(Response.json({ ok: true }));
    vi.stubGlobal("fetch", request);
    render(<AccountSettings user={user} />);
    expect(await screen.findByText("当前设备")).toBeInTheDocument();
    fireEvent.click(screen.getByText("退出其他所有设备"));
    expect(request).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "确认退出" }));
    await waitFor(() => expect(screen.queryByText("手机")).not.toBeInTheDocument());
    expect(request).toHaveBeenLastCalledWith("/api/auth/revoke", expect.objectContaining({
      method: "POST", body: JSON.stringify({ id: "others" }),
    }));
    expect(screen.getByText("电脑")).toBeInTheDocument();
  });

  it("改密时校验当前密码和新密码，成功后显示新恢复码", async () => {
    const request = vi.fn().mockResolvedValueOnce(Response.json({ user, devices: [] }))
      .mockResolvedValueOnce(Response.json({ error: "当前密码不正确。" }, { status: 403 }))
      .mockResolvedValueOnce(Response.json({ user, recoveryCode: "NEW-CODE" }));
    vi.stubGlobal("fetch", request);
    render(<AccountSettings user={user} />);
    fireEvent.click(screen.getByText("修改密码"));
    enter("当前密码", "wrong");
    enter("新密码", password);
    enter("确认新密码", password);
    fireEvent.click(screen.getByText("保存新密码"));
    expect(await screen.findByRole("alert")).toHaveTextContent("当前密码不正确");
    enter("当前密码", "old-password");
    fireEvent.click(screen.getByText("保存新密码"));
    expect(await screen.findByText("NEW-CODE")).toBeInTheDocument();
    expect(request).toHaveBeenLastCalledWith("/api/auth/password", expect.objectContaining({
      method: "POST", body: JSON.stringify({ password, currentPassword: "old-password" }),
    }));
  });
});
