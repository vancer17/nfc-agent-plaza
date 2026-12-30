/** C1 创作回复的时间定位。直接渲染回复，检查用户能点击的版本、毫秒值和未解析的原文。 */
import { fireEvent, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import type { StudioTurn, StudioVersion } from "@/domain/c1/studio";
import { StudioReply } from "./studio-reply";

const versions: StudioVersion[] = [1,2,3,4].map(/** 各版时长不同，便于发现误用其他版本的边界。 */ version => ({
  version, parentVersion:null, createdAt:"2026-12-0" + version, url:"/v"+version, downloadUrl:"/d"+version,
  width:720, height:1280, durationMs:version === 3 ? 4000 : 8000, clips:[], subtitles:[], editable:true,
}));

/** 默认从第二版剪出第三版。逐一点击实际按钮，返回播放器收到的定位参数。 */
function jumps(reply: string, overrides: Partial<StudioTurn> = {}): number[][] {
  const turn: StudioTurn = {
    requestId:"job",createdAt:"2026-12-03",prompt:"改片",reply,status:"completed",assetIds:[],
    version:3, baseVersion:2, previewVersion:2, ...overrides,
  };
  const view = vi.fn<(version: number, ms: number) => void>();
  const page = render(<StudioReply turn={turn} versions={versions} view={view}/>);
  for (const button of screen.queryAllByRole("button")) fireEvent.click(button);
  if (!view.mock.calls.length) expect(page.container.textContent).toBe(reply);
  return view.mock.calls;
}

it("第一次成片没有预览版也能定位", /** 新稿以交付的版本为准。 */ () => {
  expect(jumps("开场 [00:01.025]，收尾 [6.5秒]。", {version:1,baseVersion:null,previewVersion:undefined}))
    .toEqual([[1,1025],[1,6500]]);
});

it("说明中的时间可定位，成片信息单独显示，回看点评不重复说明", /** 换版和重新渲染都按原来的交付轮次显示。 */ () => {
  const turn: StudioTurn = {
    requestId:"film",createdAt:"2026-12-03",prompt:"缩短开场并说说原因",reply:"1 个镜头 · 无独立配乐",
    status:"completed",assetIds:[],version:3,baseVersion:2,previewVersion:2,
  };
  const films = versions.map(/** 只有第三版来自含创作说明的剪辑任务。 */ item =>
    item.version === 3 ? {...item,creativeNote:"新稿 [00:02] 开始介绍商品。"} : item);
  const view = vi.fn<(version: number, ms: number) => void>();
  const page = render(<StudioReply turn={turn} versions={films} view={view}/>);
  expect(screen.getByText("AI 创作说明")).toBeVisible();
  expect(screen.getByText("成片信息").parentElement).toHaveTextContent("00:04 · 1 个镜头 · 无独立配乐");
  fireEvent.click(screen.getByRole("button",{name:"定位第 3 版 00:02"}));
  expect(view).toHaveBeenCalledWith(3,2000);
  page.rerender(<StudioReply turn={{...turn,version:null,previewVersion:3,reply:"开头可以再短些。"}} versions={films} view={view}/>);
  expect(page.container.textContent).toBe("开头可以再短些。");
});

it("点评只默认当前预览，不借用基础版或之后生成的版本", /** 只读点评可以指明已存在的其他版本。 */ () => {
  expect(jumps("[00:06]。第 1 版 [2s]。第 4 版 [00:02]。新稿 [00:01]", {version:null,baseVersion:1,readOnly:true}))
    .toEqual([[2,6000],[1,2000]]);
});

it("对照旧稿区间和新稿时分别检查时长，换句、换行后恢复本轮默认", /** 区间两端和同一句中改换对象均可定位。 */ () => {
  expect(jumps("原稿 [00:05]–[00:06.25] 调到新稿 [00:02]。旧稿 00:07\n[00:03]，成片 [00:04]。"))
    .toEqual([[2,5000],[2,6250],[3,2000],[2,7000],[3,3000]]);
});

it("只在标注唯一时跳转，显式版号可与同一稿的称谓并用", /** 冲突和不存在的对象保留文字，不回退到默认版。 */ () => {
  expect(jumps("第 2 版（原稿）[00:01]，第 9 版 [00:02]。原稿或新稿 [00:03]。第 1 版 [00:02]（新稿）。"))
    .toEqual([[2,1000]]);
  expect(screen.getByText(/第 9 版 \[00:02\]。原稿或新稿 \[00:03\]/)).toBeVisible();
});

it("仅本轮素材不恢复旧稿引用，原片也不能当成稿件", /** 已保存的其他版本不属于本轮范围。 */ () => {
  expect(jumps("第 1 版 [00:01]，原稿 [00:02]，原片 [00:02]，新稿 [00:01]。", {onlySelected:true,previewVersion:undefined}))
    .toEqual([[3,1000]]);
});

it("不把多个版号和没有明确数字标注的时间指向新稿", /** 只将单个明确数字版号作为跳转目标。 */ () => {
  expect(jumps("第 1、2 版 [00:01]，第 1 / 2 版 [00:02]，第二版 [00:03]。")).toEqual([]);
});

it.each<Partial<StudioTurn>>([
  {status:"failed"}, {status:"stopped"}, {version:null,previewVersion:undefined}, {version:99},
])("未完成或没有可定位成片时保持原文 %o", /** 即使正文提到历史版也不能凭空创建预览。 */ turn => {
  expect(jumps("第 1 版 [00:02]，另看 [00:03]。", turn)).toEqual([]);
});

it("不把错误格式和超界时间截短成可点击的合法片段", /** 边界使用半开区间。 */ () => {
  expect(jumps("[00:04]、00:01.1234、[00:02、00:03]、00:00:01、[00:60]、[9s]")).toEqual([]);
});
