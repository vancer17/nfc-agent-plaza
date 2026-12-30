/** 创作桌前端交互。仅替换请求边界，不发起真实创作任务。 */
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { studioActionSchema, type StudioAction, type StudioSource, type StudioState } from "@/domain/c1/studio";
import { CreativeStudio } from "./creative-studio";

vi.mock("next/navigation", /** 单元测试不执行页面导航。 */ () => ({
  useRouter: /** 测试中只验证本页交互。 */ () => ({ push: vi.fn() }),
}));

const shops = [{name: "北门书店", cardId: "BOOKS"}];
const sources = ["门口", "新书架", "窗边"].map(/** 按时间倒序的本店原片。 */ (name, i): StudioSource => ({
  jobId: "job" + i, workId: "work" + i, createdAt: "2026-12-29",
  asset: {id: "film" + i, name, kind: "video", width: 1280, height: 720, durationFrames: 240, url: "/film" + i},
}));
const initial: StudioState = {sources, session: null, sessions: [], ready: true};

afterEach(/** 恢复下一用例的真实环境。 */ () => { vi.unstubAllGlobals(); });

/** 记录真实提交报文，模拟响应丢失后的重新发送。 */
function recordSubmissions(): StudioAction[] {
  const actions: StudioAction[] = [];
  vi.stubGlobal("fetch", /** 服务端拒绝时用户输入和引用仍然保留。 */ async (_url: string, init?: RequestInit): Promise<Response> => {
    if (init?.method !== "POST") return Response.json(initial);
    actions.push(studioActionSchema.parse(JSON.parse(String(init.body))));
    return Response.json({error: "请重试"}, {status: 503});
  });
  return actions;
}

it("默认勾选最近两条；只预览不授权，取消后按输入框提交，重试复用请求编号", /** 验证选片、授权和请求幂等。 */ async () => {
  const actions = recordSubmissions();
  render(<CreativeStudio shops={shops} cardId="BOOKS"/>);
  const field = await screen.findByRole("textbox");
  expect(screen.getByLabelText("移除引用 门口")).toBeVisible();
  fireEvent.click(screen.getByRole("button", {name:"预览 窗边"}));
  expect(screen.queryByLabelText("移除引用 窗边")).toBeNull();
  fireEvent.click(screen.getByLabelText("移除引用 新书架"));
  fireEvent.change(field, {target:{value:"把这条片子剪短一些"}});
  const send = screen.getByLabelText("发送");
  fireEvent.click(send);
  await screen.findByText("请重试");
  expect(actions[0]).toMatchObject({action:"create", assetIds:["film0"], baseVersion:null});
  fireEvent.click(send);
  await waitFor(/** 确认重发时不是新的创作请求。 */ () => expect(actions).toHaveLength(2));
  expect(actions[1]).toEqual(actions[0]);
  expect(field).toHaveValue("把这条片子剪短一些");
});

it("从出片带入历史原片时只选对应任务；任务丢失时不能意外发送最近两条", /** 验证明确带入的优先级。 */ async () => {
  recordSubmissions();
  const {unmount} = render(<CreativeStudio shops={shops} cardId="BOOKS" jobId="job2"/>);
  expect(await screen.findByLabelText("移除引用 窗边")).toBeVisible();
  expect(screen.queryByLabelText("移除引用 门口")).toBeNull();
  unmount();
  render(<CreativeStudio shops={shops} cardId="BOOKS" jobId="gone"/>);
  fireEvent.change(await screen.findByRole("textbox"), {target:{value:"用这条片子"}});
  expect(screen.getByRole("alert")).toHaveTextContent("这条原片已不可用");
  expect(screen.getByLabelText("发送")).toBeDisabled();
});
