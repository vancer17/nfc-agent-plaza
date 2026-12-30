/** 验证出片、内容工作台与旧剪辑入口的身份及返回路径。 */
import { describe, expect, it } from "vitest";
import {
  a2LibraryHref, a2ProjectHref, legacyTapHref, libraryHref, listProjectHref,
  newProjectHref, projectExit, readSource, workspaceContentScope, workspaceLocation, videoHref, locationScope, type StudioLocation,
} from "./navigation";

const card = "CARD3";
const context = {cardId:card, sourceJobId:"job-history"};
const tap = {surface:"tap",card} as const;
const desk = {surface:"workspace",card} as const;

describe("C1 双入口导航", () => {
  it("经营者从本店任务进入对话创作并返回同一账号的出片记录，顾客路径保持匿名", /** 身份与点位贯穿往返链接。 */ (): void => {
    const link = a2ProjectHref("workspace", card, "old-work", "movie", undefined, "shop", "merchant");
    expect(link).toBe("/agents/content-workspace?from=workspace-a2&contentScope=merchant&card=CARD3&shop=shop&job=movie");
    expect(a2LibraryHref("workspace", card, undefined, "shop", "movie", "merchant"))
      .toBe("/agents/content-workspace?contentScope=merchant&shop=shop&returnJob=movie&from=workspace-a2&card=CARD3");
    expect(videoHref("workspace", card, "movie", undefined, "shop", "merchant"))
      .toBe("/agents/tap-video?shop=shop&card=CARD3&job=movie&contentScope=merchant");
    expect(a2ProjectHref("tap", card, "old-work", "movie", undefined, "shop", "merchant"))
      .toBe("/t/CARD3/studio/projects/old-work?from=a2&job=movie");
    expect(videoHref("tap", card, "movie", undefined, "shop", "merchant")).toBe("/t/CARD3/video?job=movie");
    expect(libraryHref({surface:"workspace", contentScope:"merchant"})).toBe("/agents/content-workspace?view=library");
  });

  it("经营总览筛选随出片、项目库和原片剪辑往返，保留当前点位与任务", () => {
    const shop = "shop-selector";
    const parse = (href: string) => readSource(Object.fromEntries(new URL(href, "https://example.com").searchParams));
    const library = a2LibraryHref("workspace", card, undefined, shop);
    const location = workspaceLocation(parse(library));
    expect(location).toMatchObject({ returnShop: shop, card, contentScope: "customer" });
    const fromList = parse(listProjectHref(location, "work", true));
    expect(projectExit(workspaceLocation(fromList), context, fromList).href).toBe(library);
    const newProject = parse(newProjectHref(location, card, "blank", true));
    expect(libraryHref(workspaceLocation(newProject), true)).toBe(library);
    expect(videoHref("workspace", card, undefined, undefined, location.returnShop))
      .toBe("/agents/tap-video?shop=shop-selector&card=CARD3");
    const fromWork = parse(a2ProjectHref("workspace", card, "work", "job-history", undefined, shop));
    expect(projectExit(workspaceLocation(fromWork), context, fromWork).href)
      .toBe("/agents/tap-video?shop=shop-selector&card=CARD3&job=job-history");
  });

  it("顾客入口、普通工作台、重复或异常参数都不携带经营总览筛选", () => {
    const shop = "shop-selector";
    for (const base of ["/s/example", "/t/CARD3"]) {
      expect(a2LibraryHref("tap", card, base, shop)).toBe(base + "/studio?from=a2");
      expect(a2ProjectHref("tap", card, "work", "job", base, shop)).toBe(base + "/studio/projects/work?from=a2&job=job");
      expect(videoHref("tap", card, "job", base, shop)).toBe(base + "/video?job=job");
    }
    expect(workspaceLocation({card, shop}).returnShop).toBeUndefined();
    expect(workspaceLocation({card, shop, from:"a2"}).returnShop).toBeUndefined();
    expect(workspaceLocation({card, shop, from:"workspace-a2", contentScope:"merchant"}).returnShop).toBeUndefined();
    for (const value of [[shop, shop], "/merchant", "https://example.com"]) {
      expect(workspaceLocation(readSource({card, shop:value, from:"workspace-a2"})).returnShop).toBeUndefined();
    }
  });

  it.each([
    [desk, "workspace-a2", "/agents/content-workspace", "/agents/tap-video?card=CARD3&job=job-history"],
    [tap, "a2", "/t/CARD3/studio", "/t/CARD3/video?job=job-history"],
  ] as const)("从成片精剪，在相同入口返回已经核验的历史任务", (location, origin, base, back) => {
    const list = new URL(a2LibraryHref(location.surface, card), "https://example.com");
    expect(list.pathname).toBe(base);
    const project = new URL(a2ProjectHref(location.surface, card, "work-history", "job-history"), list);
    expect(project.pathname).toBe(base + "/projects/work-history");
    expect(project.searchParams.get("from")).toBe(origin);
    expect(projectExit(location, context, readSource(Object.fromEntries(project.searchParams)))).toEqual({label:"返回这条成片",href:back});
  });

  it("任务、点位、来源或生成结果不一致时返回当前布局的项目库", () => {
    expect(projectExit({...desk,card:"OTHER"}, context, {from:"workspace-a2", job:"job-history"}).href).toBe("/agents/content-workspace?view=library");
    expect(projectExit(tap, context, {from:"workspace-a2", job:"job-history"}).href).toBe("/t/CARD3/studio");
    expect(projectExit(tap, context, {from:"a2", job:"other"}).href).toBe("/t/CARD3/studio");
    expect(projectExit(desk, {...context,sourceJobId:null}, {from:"workspace-a2",job:"job-history"}).href).toBe("/agents/content-workspace?view=library");
  });

  it.each([desk, tap, {surface:"workspace"}] satisfies StudioLocation[])("从列表新建或复制，返回时恢复同一个项目库", location => {
    const fromA2 = !!("card" in location && location.card);
    const base = libraryHref(location, fromA2);
    const project = new URL(listProjectHref(location, "copy-id", fromA2), "https://example.com");
    expect(projectExit(location, context, readSource(Object.fromEntries(project.searchParams))).href).toBe(base);
    const create = new URL(newProjectHref(location, card, "library", fromA2), project);
    expect(create.pathname).toBe(project.pathname.replace("/projects/copy-id", "/new"));
    expect(create.searchParams.get("view")).toBe("library");
  });

  it("旧轻量链接按原点位和已知参数规范化，工作台新链接保持自身布局", () => {
    const source = readSource({card:"card3",from:"a2",job:"job-history"});
    expect(legacyTapHref(source, "/projects/work")).toBe("/t/CARD3/studio/projects/work?from=a2&job=job-history");
    expect(legacyTapHref(readSource({card,from:"list",origin:"a2"}), "/projects/old")).toBe("/t/CARD3/studio/projects/old?from=list&origin=a2");
    expect(legacyTapHref(readSource({card,origin:"a2",view:"library"}), "/new")).toBe("/t/CARD3/studio/new?origin=a2&view=library");
    expect(legacyTapHref({from:"workspace-a2",card})).toBeNull();
    expect(legacyTapHref({from:"list",card})).toBeNull();
    expect(legacyTapHref(readSource({from:"a2",card:[card,"OTHER"]}))).toBeNull();
  });
});


it("顾客从工作台A2进入剪辑后，新建、复制和返回仍保持匿名内容范围", () => {
  const list = new URL(a2LibraryHref("workspace", card), "https://example.com");
  const project = new URL(a2ProjectHref("workspace", card, "film", "job"), list);
  expect(list.searchParams.get("contentScope")).toBe("customer");
  expect(project.searchParams.get("contentScope")).toBe("customer");
  const location = {...desk, contentScope:"customer" as const};
  for (const href of [newProjectHref(location,card,"blank",true),listProjectHref(location,"copy",true),libraryHref(location)]) {
    expect(new URL(href,list).searchParams.get("contentScope")).toBe("customer");
  }
  expect(new URL(libraryHref(desk),list).searchParams.has("contentScope")).toBe(false);
});


it("旧A2深链按来源恢复顾客范围，显式合法选择优先", () => {
  expect(workspaceContentScope({from:"workspace-a2"})).toBe("customer");
  expect(workspaceContentScope({from:"list",origin:"workspace-a2"})).toBe("customer");
  expect(workspaceContentScope({origin:"workspace-a2",contentScope:"merchant"})).toBe("merchant");
  expect(workspaceContentScope({contentScope:"customer"})).toBe("customer");
  expect(workspaceContentScope({from:"workspace-a2",contentScope:"invalid"})).toBe("customer");
  expect(workspaceContentScope({})).toBe("merchant");
  expect(locationScope({surface:"tap",card,contentScope:"merchant"})).toBe("customer");
});


describe("独立门店顾客导航", () => {
  const location = {surface:"tap", card:"ONLINE1", basePath:"/s/shop-123"} as const;
  it("门店入口到剪辑台、新建、复制和任务返回始终保持门店地址", () => {
    expect(a2LibraryHref("tap", location.card, location.basePath)).toBe("/s/shop-123/studio?from=a2");
    const project = new URL(a2ProjectHref("tap", location.card, "work-one", "job-one", location.basePath), "https://example.com");
    expect(project.pathname).toBe("/s/shop-123/studio/projects/work-one");
    expect(projectExit(location, {cardId:location.card,sourceJobId:"job-one"}, readSource(Object.fromEntries(project.searchParams)))).toEqual({
      label:"返回这条成片", href:"/s/shop-123/video?job=job-one",
    });
    expect(new URL(newProjectHref(location, location.card, "library", true), project).pathname).toBe("/s/shop-123/studio/new");
    const copied = new URL(listProjectHref(location, "work-copy", true), project);
    expect(copied.pathname).toBe("/s/shop-123/studio/projects/work-copy");
    expect(projectExit(location, {cardId:location.card,sourceJobId:null}, readSource(Object.fromEntries(copied.searchParams))).href)
      .toBe("/s/shop-123/studio?from=a2");
  });
  it("门店路径不会改变匿名内容范围，也不会覆盖工作台导航", () => {
    expect(locationScope({...location, contentScope:"merchant"})).toBe("customer");
    expect(a2LibraryHref("workspace", location.card, location.basePath)).toBe("/agents/content-workspace?contentScope=customer&from=workspace-a2&card=ONLINE1");
    expect(projectExit(location, {cardId:"OTHER",sourceJobId:"job"}, {from:"a2",job:"job"}).href).toBe("/s/shop-123/studio");
  });
});

it("工作台出片选择全部点位、切换项目或遇到失配作品时，返回的任务与经营范围独立保留", () => {
  const parse = (href: string) => readSource(Object.fromEntries(new URL(href, "https://example.com").searchParams));
  const original = workspaceLocation(parse(a2LibraryHref("workspace", card, undefined, "store", "movie")));
  const all = workspaceLocation(parse(libraryHref({...original, card:undefined}, true)));
  expect(all.card).toBeUndefined();
  expect(all).toMatchObject({returnCard:card, returnShop:"store", returnJob:"movie", contentScope:"customer"});
  const another = workspaceLocation(parse(libraryHref({...all, card:"ANOTHER"}, true)));
  const source = parse(listProjectHref(another, "work", true));
  const fallback = projectExit(workspaceLocation(source), context, source);
  const back = workspaceLocation(parse(fallback.href));
  expect(back).toMatchObject({returnCard:card, returnShop:"store", returnJob:"movie"});
  expect(back.card).toBeUndefined();
  expect(videoHref("workspace", back.returnCard!, back.returnJob, undefined, back.returnShop))
    .toBe("/agents/tap-video?shop=store&card=CARD3&job=movie");
  expect(workspaceLocation({contentScope:"merchant",returnCard:card,returnJob:"movie",from:"workspace-a2"}).returnCard).toBeUndefined();
});
