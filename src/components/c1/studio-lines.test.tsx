/** 工作台逐句编辑的确认边界。时长来自成片，提交只携带 ID 与意图。 */
import { fireEvent, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import type { StudioVersion } from "@/domain/c1/studio";
import { StudioLines } from "./studio-lines";

const version:StudioVersion = {
  version:1, url:"/film?v=1",downloadUrl:"/film?v=1&download=1",durationMs:5000,width:720,height:1280,
  parentVersion:null,createdAt:"2026-12-30",editable:true,clips:[],subtitles:[
    {id:"text-1",text:"书店开门了",startMs:200,endMs:1100},{id:"text-2",text:"来看看新书",startMs:1300,endMs:3000},
  ],
};

/** 每次独立记录按钮触发，不做真实渲染。 */
function fixture() {
  return {version, turns:[], issue:"", locked:false, ready:true, different:false,
    close:vi.fn(), seek:vi.fn(), branch:vi.fn(), run:vi.fn()};
}

it("修字不代表删片，删除可恢复且不得全删，明确确认后才提交", /** 同一条字幕编辑后仍可恢复。 */ () => {
  const props = fixture();
  render(<StudioLines {...props}/>);
  fireEvent.click(screen.getByLabelText("定位第 2 句"));
  expect(props.seek).toHaveBeenCalledWith(1300);
  fireEvent.change(screen.getByLabelText("第 1 句字幕"),{target:{value:"今天开门了"}});
  expect(screen.getByRole("status")).toHaveTextContent("原声与时长不变");
  fireEvent.click(screen.getAllByText("剪掉这句")[1]);
  expect(screen.getByRole("status")).toHaveTextContent("预计剩 3.3 秒");
  fireEvent.click(screen.getByText("剪掉这句"));
  expect(screen.getByText("确认剪掉并预览")).toBeDisabled();
  fireEvent.click(screen.getAllByText("恢复这句")[0]);
  expect(props.run).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText("确认剪掉并预览"));
  expect(props.run.mock.calls[0][0]).toEqual({action:"edit",lines:[
    {id:"text-1",text:"今天开门了"},{id:"text-2",text:"来看看新书",deleted:true},
  ]});
});

it("识别回执仅用于本版并要求从该稿继续才能保存", /** 独立转写结果无需重复发起识别。 */ () => {
  const props = fixture(), bare = {...version,subtitles:[]};
  const page = render(<StudioLines {...props} version={bare} different/>);
  fireEvent.click(screen.getByText("识别口播"));
  expect(props.run.mock.calls[0][0]).toEqual({action:"transcribe"});
  const transcribed = {...bare,transcript:version.subtitles};
  page.rerender(<StudioLines {...props} version={transcribed} different/>);
  expect(screen.queryByText("识别口播")).toBeNull();
  fireEvent.click(screen.getByText("从第 1 版继续"));
  expect(props.branch).toHaveBeenCalledOnce();
  page.rerender(<StudioLines {...props} version={transcribed}/>);
  expect(screen.getByText("添加字幕并预览")).toBeEnabled();
});
