/** 匿名生成任务过期后停止轮询；暂时网络故障仍使用现有重连流程。 */
import { act, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { A2GenerationJob } from "@/domain/a2/generation";
import { GenerationStudio } from "./generation-studio";
import { VideoStudio } from "./video-studio";

vi.mock("./generation-form", () => ({ GenerationForm: () => null }));
vi.mock("./generation-plan", () => ({ ReviewPlan: () => null, SavedPlan: () => null }));

const job: A2GenerationJob = {
  id: "existing-job", cardId: "CARD3", intent: "到店短片", mode: "auto",
  status: "rendering", plan: null, error: null, asset: null, workId: null,
  createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z",
};
beforeEach(() => vi.useFakeTimers());
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

it("经营出片从读取、轮询、下载到继续创作均使用经营范围，切换为顾客体验时清空旧成片", /** 同点位切换范围时组件重新读取。 */ async (): Promise<void> => {
  const url = "/api/a2/assets/gen_movie?contentScope=merchant";
  const fetcher = vi.fn(/** 服务端返回授权后的可播放原片。 */ async (path: string): Promise<Response> => {
    if (path.includes("/library")) return Response.json({ assets: [], works: [] });
    if (path.includes("/generations/")) return Response.json({ job: {
      ...job, status: "succeeded", workId: "removed-work", asset: { id: "gen_movie", kind: "video", url },
    } });
    return Response.json({ jobs: path.includes("contentScope=merchant") ? [job] : [], merchantPhotos: [], logos: [] });
  });
  vi.stubGlobal("fetch", fetcher);
  const props = {cardId: "CARD3", merchantId: "shop", merchantName: "测试店"};
  const view = render(<VideoStudio {...props} surface="workspace" contentScope="merchant" initialJobId={job.id}/>);
  await act(/** 等待初始素材与任务列表。 */ async (): Promise<void> => { await vi.advanceTimersByTimeAsync(0); });
  await act(/** 等待首轮任务更新。 */ async (): Promise<void> => { await vi.advanceTimersByTimeAsync(900); });
  expect(fetcher.mock.calls.map(/** 所有请求保留相同归属。 */ ([path]): string => path)).toEqual([
    "/api/a2/library?cardId=CARD3&contentScope=merchant",
    "/api/a2/generations?cardId=CARD3&contentScope=merchant",
    "/api/a2/generations/existing-job?cardId=CARD3&contentScope=merchant",
    "/api/a2/library?cardId=CARD3&contentScope=merchant",
  ]);
  expect(screen.getByRole("link", {name: "下载 MP4"})).toHaveAttribute("href", url);
  expect(screen.getByRole("link", {name: "去内容工作台创作"})).toHaveAttribute("href",
    "/agents/content-workspace?from=workspace-a2&contentScope=merchant&card=CARD3&job=existing-job");
  await act(/** 模拟经营者在本店顾客页重新打开。 */ async (): Promise<void> => {
    view.rerender(<VideoStudio {...props} surface="tap" contentScope="merchant"/>);
  });
  expect(fetcher).toHaveBeenLastCalledWith("/api/a2/generations?cardId=CARD3", expect.any(Object));
  expect(screen.queryByRole("link", {name: "下载 MP4"})).toBeNull();
});

async function mount(poll: () => Promise<Response>) {
  const onFinish = vi.fn();
  const fetcher = vi.fn((url: string) => url.includes("/generations/")
    ? poll() : Promise.resolve(Response.json({ jobs: [job], merchantPhotos: [], logos: [] })));
  vi.stubGlobal("fetch", fetcher);
  await act(async () => {
    render(<GenerationStudio surface="workspace" cardId="CARD3" merchantId="shop" merchantName="测试店"
      initialJobId={job.id} ready assets={[]} works={new Set()} onUpload={vi.fn()} onFinish={onFinish}/>);
  });
  return { fetcher, onFinish };
}

it("401 停止自动轮询并提供不携带旧任务的新入口", async () => {
  const poll = vi.fn().mockResolvedValue(Response.json({ error: "本次匿名会话已结束，请重新打开入口后再试。" }, { status: 401 }));
  const { fetcher, onFinish } = await mount(poll);
  await act(async () => { await vi.advanceTimersByTimeAsync(900); });
  expect(screen.getByRole("alert")).toHaveTextContent("本次匿名会话已结束");
  expect(screen.getByRole("link", { name: "重新打开入口" })).toHaveAttribute("href", "/agents/tap-video?card=CARD3");
  await act(async () => { await vi.advanceTimersByTimeAsync(30000); });
  expect(poll).toHaveBeenCalledTimes(1);
  expect(fetcher).toHaveBeenCalledTimes(2);
  expect(onFinish).not.toHaveBeenCalled();
  expect(screen.queryByRole("button", { name: "创作另一条" })).toBeNull();
});

it.each(["http", "network"])("暂时 %s 故障仍自动重连同一个任务", async (kind) => {
  const poll = vi.fn();
  if (kind === "http") poll.mockResolvedValueOnce(Response.json({ error: "暂时不可用" }, { status: 503 }));
  else poll.mockRejectedValueOnce(new TypeError("network unavailable"));
  poll.mockResolvedValue(Response.json({ job: { ...job, status: "succeeded" } }));
  const { onFinish } = await mount(poll);
  await act(async () => { await vi.advanceTimersByTimeAsync(900); });
  expect(screen.getByText("暂时无法更新进度，稍后会自动重连。")).toBeInTheDocument();
  expect(onFinish).not.toHaveBeenCalled();
  await act(async () => { await vi.advanceTimersByTimeAsync(3500); });
  expect(poll).toHaveBeenCalledTimes(2);
  expect(screen.queryByText("本次匿名会话已结束")).toBeNull();
  expect(onFinish).toHaveBeenCalledTimes(1);
});


it.each(["catalog", "detail"] as const)("顾客从门店入口恢复同店旧卡任务，%s 读取仍携带当前入口校验", async source => {
  const previous: A2GenerationJob = {
    ...job, cardId:"OLDPOINT", status:"succeeded", workId:"old-work",
    asset:{id:"film",name:"旧入口成片",kind:"video",url:"/private-film.mp4",durationFrames:90,width:540,height:960},
  };
  const fetcher = vi.fn((url: string) => Promise.resolve(Response.json(url.includes("/generations/")
    ? {job:previous} : {jobs:source === "catalog" ? [previous] : [],merchantPhotos:[],logos:[]})));
  vi.stubGlobal("fetch", fetcher);
  await act(async () => {
    render(<GenerationStudio surface="tap" cardId="ONLINE1" merchantId="shop" merchantName="测试店"
      basePath="/s/shop" initialJobId={previous.id} ready assets={[]} works={new Set(["old-work"])} onUpload={vi.fn()} onFinish={vi.fn()} />);
  });
  expect(fetcher).toHaveBeenCalledWith("/api/a2/generations?cardId=ONLINE1",expect.any(Object));
  if (source === "detail") expect(fetcher).toHaveBeenCalledWith("/api/a2/generations/" + previous.id + "?cardId=ONLINE1",expect.any(Object));
  expect(screen.getByText("短片已完成")).toBeInTheDocument();
  expect(screen.getByRole("link", {name:"继续剪辑"})).toHaveAttribute("href","/s/shop/studio/projects/old-work?from=a2&job=" + previous.id);
  expect(screen.queryByText(/本店找不到这条生成记录/)).toBeNull();
});
