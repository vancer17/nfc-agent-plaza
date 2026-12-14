/** 覆盖回执丢失和并发修改时顾客侧的恢复行为。 */
import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { memberRules, type MemberCard } from "@/domain/a3/member";
import { MemberFlow } from "./member-flow";

const rules = memberRules("restaurant");
const member: MemberCard = {
  id: "example", revision: 1, firstPointLabel: "临窗桌台",
  joinedAt: "2026-12-08T00:00:00.000Z", updatedAt: "2026-12-08T00:00:00.000Z",
  current: { frequency: rules.frequency.options[3], preference: rules.preference.options[0], ruleVersion: rules.version },
};
const props = { cardId: "CDEF23", shopId: "shop", shopName: "餐馆", pointLabel: "收银台", surface: "tap" as const };

afterEach(() => vi.unstubAllGlobals());

it("提交失败保留两项答案，重试得到回执后才显示会员卡", async () => {
  const http = vi.fn()
    .mockResolvedValueOnce(Response.json({ rules, member: null }))
    .mockRejectedValueOnce(new TypeError("offline"))
    .mockResolvedValueOnce(Response.json({ rules, member }));
  vi.stubGlobal("fetch", http);
  render(<MemberFlow {...props} />);
  fireEvent.click(await screen.findByRole("button", { name: member.current.frequency.label }));
  fireEvent.click(screen.getByRole("button", { name: member.current.preference.label }));
  fireEvent.click(screen.getByRole("button", { name: "确认加入" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("重试");
  expect(screen.queryByRole("heading", { name: "已加入这家店" })).toBeNull();
  expect(screen.getByRole("button", { name: member.current.preference.label })).toHaveAttribute("aria-pressed", "true");
  fireEvent.click(screen.getByRole("button", { name: "确认加入" }));
  expect(await screen.findByRole("heading", { name: "已加入这家店" })).toBeVisible();
  expect(http.mock.calls[1][1].body).toBe(http.mock.calls[2][1].body);
});

it("其他标签页已修改时，重读服务端的卡后才可继续编辑", async () => {
  const newer = { ...member, revision: 2, current: { ...member.current, preference: rules.preference.options[1] } };
  const http = vi.fn()
    .mockResolvedValueOnce(Response.json({ rules, member }))
    .mockResolvedValueOnce(Response.json({ error: "偏好在另一个页面已更新。" }, { status: 409 }))
    .mockResolvedValueOnce(Response.json({ rules, member: newer }));
  vi.stubGlobal("fetch", http);
  render(<MemberFlow {...props} />);
  fireEvent.click(await screen.findByRole("button", { name: "修改偏好" }));
  fireEvent.click(screen.getByRole("button", { name: member.current.frequency.label }));
  fireEvent.click(screen.getByRole("button", { name: rules.preference.options[2].label }));
  fireEvent.click(screen.getByRole("button", { name: "保存修改" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("已更新");
  expect(screen.queryByRole("button", { name: "保存修改" })).toBeNull();
  expect(JSON.parse(http.mock.calls[1][1].body).revision).toBe(1);
  fireEvent.click(screen.getByRole("button", { name: "重新读取会员卡" }));
  expect(await screen.findByText(newer.current.preference.label)).toBeVisible();
});
