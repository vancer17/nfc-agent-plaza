/** 内容工作台发布准备。覆盖只读生成、保留手改、渠道独立和并发保护。 */
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { StudioPublication, StudioTurn, StudioVersion } from "@/domain/c1/studio";
import { PublicationDialog } from "./studio-publication";

const version: StudioVersion = {
  version:2, parentVersion:1, clips:[], editable:true, createdAt:"2026-12-30",
  url:"/film?version=2",downloadUrl:"/film?version=2&download=1",durationMs:9000,width:720,height:1280,
  subtitles:[{id:"text1",text:"周末",startMs:0,endMs:3000}],
};
const draft: StudioPublication = {title:"周末的书店",xhs:"新书推荐",moments:"门口的窗",coverMs:1000,candidates:[1000,3000],showTitle:true};
const suggestion: StudioTurn = {
  requestId:"reply",createdAt:"2026-12-30",prompt:"写文案",reply:"已经写好",status:"completed",assetIds:[],baseVersion:1,
  version:null,previewVersion:2,readOnly:true,publish:true,publication:{...draft,title:"窗前读一本书",coverMs:3000},
};

beforeEach(/** 模拟平台原生模态能力，不替代控件状态。 */ () => {
  Object.defineProperty(HTMLDialogElement.prototype,"showModal",{configurable:true,value: /** 在 jsdom 中显示对话框。 */ function(this: HTMLDialogElement) {
    this.open = true;
  }});
});
afterEach(/** 清理请求和浏览器桩。 */ () => { Reflect.deleteProperty(HTMLDialogElement.prototype,"showModal"); vi.unstubAllGlobals(); });

/** 模拟草稿读写回执，记录保存的数据与目标版本。 */
function fixture(conflict = false) {
  const requests: {url:string;body:unknown}[] = [];
  vi.stubGlobal("fetch", /** 只替换 HTTP 返回值。 */ async (url:string, init?:RequestInit): Promise<Response> => {
    if (init?.method === "PUT") {
      requests.push({url,body:JSON.parse(String(init.body))});
      if (conflict) return Response.json({error:"版本已更新"},{status:409});
    }
    return Response.json({revision:3,draft});
  });
  const props = {card:"LIB",session:"session",version,busy:false,ready:true,issue:"",atMs:4000,
    generate:vi.fn(),close:vi.fn(),turns:[] as StudioTurn[]};
  const view = render(<PublicationDialog {...props}/>);
  return {props,requests,view};
}

it("正在看的版本供封面、下载和保存使用，查看助手建议不会丢失手改或其他渠道文本", /** 复现先手改再到达建议。 */ async () => {
  const {props,requests,view} = fixture();
  const field = await screen.findByLabelText("发布文案");
  expect(screen.getByRole("link",{name:"字幕 SRT"})).toHaveAttribute("href","/film?version=2&format=srt");
  expect(screen.getByRole("link",{name:"MP4"})).toHaveAttribute("href",version.downloadUrl);
  fireEvent.change(field,{target:{value:"新书到啦"}});
  fireEvent.click(screen.getByText("朋友圈"));
  expect(field).toHaveValue("门口的窗");
  fireEvent.change(field,{target:{value:"周末见"}});
  fireEvent.click(screen.getByText("重新生成"));
  expect(props.generate).toHaveBeenCalledOnce();
  view.rerender(<PublicationDialog {...props} turns={[suggestion]}/>);
  expect(field).toHaveValue("周末见");
  fireEvent.click(screen.getByText("查看助手建议"));
  expect(screen.getByLabelText("标题")).toHaveValue("窗前读一本书");
  expect(screen.getByText("保存到这版")).toBeDisabled();
  fireEvent.click(screen.getByText("返回我的草稿"));
  fireEvent.click(screen.getByText("小红书"));
  expect(field).toHaveValue("新书到啦");
  fireEvent.click(screen.getByText("用当前画面 · 00:04"));
  fireEvent.click(screen.getByText("保存到这版"));
  await waitFor(/** 保存完成后返回。 */ () => expect(props.close).toHaveBeenCalledOnce());
  expect(requests).toEqual([{url:"/api/c1/studio/publication?cardId=LIB&sessionId=session&version=2",
    body:{revision:3,draft:{...draft,xhs:"新书到啦",moments:"周末见",coverMs:4000}}}]);
});

it("版本冲突保留编辑，不自动覆盖，也不丢弃关闭前未保存的草稿", /** 模拟另一窗口先行写入。 */ async () => {
  const {props,requests} = fixture(true);
  fireEvent.change(await screen.findByLabelText("标题"),{target:{value:"我的新标题"}});
  fireEvent.click(screen.getByText("保存到这版"));
  await screen.findByText("放弃本地编辑并重载");
  expect(screen.getByLabelText("标题")).toHaveValue("我的新标题");
  expect(screen.getByText("保存到这版")).toBeDisabled();
  fireEvent.click(screen.getByLabelText("关闭发布准备"));
  fireEvent.click(screen.getByText("继续编辑"));
  expect(props.close).not.toHaveBeenCalled();
  expect(requests).toHaveLength(1);
});
