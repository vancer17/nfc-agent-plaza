import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ReactElement } from "react";
import type { ShopConfig } from "@/domain/shops";

const mocks = vi.hoisted(() => ({
  read: vi.fn(),
  issue: vi.fn(),
  metadata: vi.fn(),
}));
vi.mock("@/server/shops/customer-entry", () => ({
  getStorefrontShop: mocks.read,
  getShopStorefrontEntry: mocks.issue,
}));
vi.mock("@/server/customer-site", () => ({ customerPageMetadata: mocks.metadata }));
vi.mock("next/navigation", () => ({ notFound: () => { throw new Error("NOT_FOUND"); } }));
vi.mock("@/components/customer/customer-service-frame", () => ({
  CustomerServiceFrame: function Frame() { return null; },
  CustomerServiceUnavailable: function Unavailable() { return null; },
}));
vi.mock("@/components/a1/experience-flow", () => ({ ExperienceFlow: () => null }));
vi.mock("@/components/a2/video-studio", () => ({ VideoStudio: () => null }));
vi.mock("@/components/a3/member-flow", () => ({ MemberFlow: () => null }));
vi.mock("@/components/a5/call/xiaohe-call", /** 仅检查通话入口签发。 */ () => ({ XiaoheCall: () => null }));
vi.mock("@/components/c1/project-library", () => ({ ProjectLibrary: () => null }));
vi.mock("@/components/c1/new-project", () => ({ NewProject: () => null }));
vi.mock("@/components/c1/project-page", () => ({ ProjectPage: () => null }));

import { CustomerServiceFrame, CustomerServiceUnavailable } from "./customer-service-frame";
import experience, { generateMetadata as experienceMetadata } from "@/app/s/[storeId]/experience/page";
import video, { generateMetadata as videoMetadata } from "@/app/s/[storeId]/video/page";
import member, { generateMetadata as memberMetadata } from "@/app/s/[storeId]/member/page";
import manager, { generateMetadata as managerMetadata } from "@/app/s/[storeId]/manager/page";
import studioLayout, { generateMetadata as studioMetadata } from "@/app/s/[storeId]/studio/layout";
import studio from "@/app/s/[storeId]/studio/page";
import newProject from "@/app/s/[storeId]/studio/new/page";
import project from "@/app/s/[storeId]/studio/projects/[workId]/page";

const pages = [experience, video, member, manager, studioLayout, studio, newProject, project];
const metadataFunctions = [experienceMetadata, videoMetadata, memberMetadata, managerMetadata, studioMetadata];
const card = { cardId:"ONLINE1", merchantId:"shop-one", pointId:"online-point", pointType:"online" as const, pointLabel:"线上入口" };
function shop(): ShopConfig {
  return {
    merchant:{id:"shop-one",name:"门店名称",category:"restaurant",categoryLabel:"餐饮",address:"",description:"",businessHours:"",reviewTargets:[]},
    status:"active",enabledApps:["a1","a2","a3","a5"],a2SamplePack:null,version:1,items:[],cards:[],facts:[],photos:[],
  };
}
function input() {
  return { params:Promise.resolve({storeId:"shop-one",workId:"work-one"}),searchParams:Promise.resolve({}),children:null };
}
beforeEach(() => {
  mocks.read.mockReset();
  mocks.issue.mockReset();
  mocks.metadata.mockReset().mockResolvedValue({title:"页面标题"});
});

describe("门店服务入口的只读门禁", () => {
  it("所有服务和剪辑台metadata只读取公开归属配置，不签发线上卡", async () => {
    for (const state of ["draft","paused","active"] as const) {
      const configured = {...shop(),status:state};
      mocks.read.mockReturnValue(configured);
      for (const metadata of metadataFunctions) {
        await metadata(input());
        expect(mocks.metadata).toHaveBeenLastCalledWith(configured,expect.stringMatching(/^\/s\/shop-one\//),expect.any(String));
      }
    }
    expect(mocks.issue).not.toHaveBeenCalled();
  });

  it.each(["draft","paused","closed"] as const)("%s 门店的服务、layout和直接studio子页均不签发入口", async state => {
    const configured = shop();
    if (state === "closed") configured.enabledApps = [];
    else configured.status = state;
    mocks.read.mockReturnValue(configured);
    for (const [index,page] of pages.entries()) {
      const result = await page(input());
      if (index < 5) expect((result as ReactElement).type).toBe(CustomerServiceUnavailable);
      else expect(result).toBeNull();
    }
    expect(mocks.issue).not.toHaveBeenCalled();
  });

  it("单项服务关闭时，即使其他服务开放也不签发该服务入口", async () => {
    for (const [app, routes] of [
      ["a1",[experience]],["a2",[video,studioLayout,studio,newProject,project]],["a3",[member]],["a5",[manager]],
    ] as const) {
      const configured = shop();
      configured.enabledApps = configured.enabledApps.filter(open => open !== app);
      mocks.read.mockReturnValue(configured);
      for (const page of routes) await page(input());
    }
    expect(mocks.issue).not.toHaveBeenCalled();
  });

  it("无主或不存在门店由只读查询返回空，不签发入口且metadata接收空值", async () => {
    mocks.read.mockReturnValue(null);
    for (const page of pages) await expect(page(input())).rejects.toThrow("NOT_FOUND");
    for (const metadata of metadataFunctions) {
      await metadata(input());
      expect(mocks.metadata).toHaveBeenLastCalledWith(null,expect.any(String),expect.any(String));
    }
    expect(mocks.issue).not.toHaveBeenCalled();
  });

  it("仅开放服务在只读门禁通过后解析线上入口，保留顾客服务界面", async () => {
    const configured = shop();
    mocks.read.mockReturnValue(configured);
    mocks.issue.mockReturnValue({shop:{...configured,cards:[card]},card});
    for (const [index,page] of pages.entries()) {
      const result = await page(input());
      expect(mocks.issue).toHaveBeenLastCalledWith("shop-one");
      expect(mocks.read.mock.invocationCallOrder[index]).toBeLessThan(mocks.issue.mock.invocationCallOrder[index]);
      if (index < 5) expect((result as ReactElement).type).toBe(CustomerServiceFrame);
    }
    expect(mocks.issue).toHaveBeenCalledTimes(pages.length);
  });
});
