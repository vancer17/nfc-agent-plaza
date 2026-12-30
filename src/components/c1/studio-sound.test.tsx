/** 声音调节的前端授权、移除和回执边界。上传测试仅使用虚构的文本占位字节。 */
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { StudioSoundPanel } from "./studio-sound";
import type { StudioMusic, StudioVersion } from "@/domain/c1/studio";

const version:StudioVersion = {version:2,parentVersion:1,createdAt:"2026-12-30",url:"/video",downloadUrl:"/out",
  durationMs:6000,width:720,height:1280,subtitles:[],clips:[],editable:true};
const music:StudioMusic = {id:"music_" + crypto.randomUUID(),name:"自有伴奏",url:"/private-track",durationMs:3000};

/** 仅模拟上传回执，保留用户选曲及提交操作。 */
function fixture() {
  return {card:"BOOKS",session:"session",ready:true,locked:false,issue:"",different:false,version,
    preview:vi.fn(),compare:vi.fn(),listening:false,music:[music],close:vi.fn(),pause:vi.fn(),branch:vi.fn(),added:vi.fn(),apply:vi.fn()};
}

afterEach(/** 恢复网络接口。 */ () => vi.unstubAllGlobals());

it("新文件不能沿用上次授权，上传后不会自动提交混音", /** 授权只针对选中的文件。 */ async () => {
  const send = vi.fn(/** 不上传真实音频。 */ async () => Response.json(music));
  vi.stubGlobal("fetch",send);
  const props = fixture();
  render(<StudioSoundPanel {...props}/>);
  const file = screen.getByLabelText("选择配乐文件");
  const consent = "我有权在这件作品中使用该配乐";
  fireEvent.change(file,{target:{files:[new File(["sample"],"first.wav")]}});
  expect(screen.getByText("上传配乐")).toBeDisabled();
  fireEvent.click(screen.getByLabelText(consent));
  fireEvent.change(file,{target:{files:[new File(["sample"],"another.wav")]}});
  expect(screen.getByText("上传配乐")).toBeDisabled();
  expect(send).not.toHaveBeenCalled();
  fireEvent.click(screen.getByLabelText(consent));
  fireEvent.click(screen.getByText("上传配乐"));
  await waitFor(/** 只有服务器回执内的音乐可供试听。 */ () => expect(props.added).toHaveBeenCalledWith(music));
  expect(screen.getByLabelText("试听配乐原件")).toHaveAttribute("src","/private-track");
  expect(send).toHaveBeenCalledWith("/api/c1/studio/music?cardId=BOOKS&sessionId=session",
    expect.objectContaining({body:expect.any(FormData),method:"POST"}));
  expect(props.apply).not.toHaveBeenCalled();
  fireEvent.click(screen.getByLabelText("说话时压低配乐"));
  fireEvent.click(screen.getByText("保存为新版本"));
  expect(props.apply).toHaveBeenCalledWith({denoise:false,normalize:false,volume:25,musicId:music.id,duck:true});
});

it("配乐调为零移除背景轨，保留原声处理状态", /** 显式禁用应能从历史设置中恢复。 */ () => {
  const props = fixture();
  render(<StudioSoundPanel {...props} version={{...version,sound:{denoise:true,normalize:false,duck:true,musicId:music.id,volume:40}}}/>);
  expect(screen.getByLabelText("配乐音量")).toHaveValue("40");
  expect(screen.getByText("保存为新版本")).toBeDisabled();
  fireEvent.change(screen.getByLabelText("配乐音量"),{target:{value:"0"}});
  expect(screen.getByText("新版本会移除配乐。")).toBeVisible();
  fireEvent.click(screen.getByText("保存为新版本"));
  expect(props.apply.mock.calls[0][0]).toEqual({denoise:true,normalize:false,duck:false,volume:0});
});

it("无原声或配音的作品仍能配乐，不提供无效的前景声处理", /** 有独立背景声不代表存在前景声。 */ () => {
  render(<StudioSoundPanel {...fixture()} version={{...version,hasForeground:false}}/>);
  expect(screen.queryByLabelText("减轻环境噪声")).toBeNull();
  fireEvent.change(screen.getByLabelText("配乐"),{target:{value:music.id}});
  expect(screen.queryByLabelText("说话时压低配乐")).toBeNull();
  expect(screen.getByLabelText("试听配乐原件")).toBeVisible();
  expect(screen.getByText("保存为新版本")).toBeEnabled();
});

it("试听和保存分别提交，局部区间不允许越界或重叠", /** 选择授权配乐并修改时间。 */ () => {
  const props = fixture();
  const {rerender} = render(<StudioSoundPanel {...props}/>);
  fireEvent.click(screen.getByLabelText("静音原片，保留独立配音"));
  fireEvent.change(screen.getByLabelText("配乐"),{target:{value:music.id}});
  fireEvent.click(screen.getByText("配乐区间、淡入淡出和局部音量"));
  fireEvent.change(screen.getByLabelText("从成片第几秒开始"),{target:{value:"1.25"}});
  fireEvent.change(screen.getByLabelText("原曲起播位置"),{target:{value:"1"}});
  fireEvent.change(screen.getByLabelText("淡出时长"),{target:{value:"0.5"}});
  fireEvent.click(screen.getByText("添加局部音量"));
  fireEvent.change(screen.getByLabelText("第 1 段开始"),{target:{value:"0"}});
  expect(screen.getByText("保存为新版本")).toBeDisabled();
  fireEvent.change(screen.getByLabelText("第 1 段开始"),{target:{value:"1.25"}});
  fireEvent.click(screen.getByText("制作试听 · 不保存版本"));
  expect(props.apply).not.toHaveBeenCalled();
  const sound = props.preview.mock.calls[0][0];
  expect(sound).toEqual({muteOriginal:true,musicId:music.id,volume:25,duck:false,denoise:false,normalize:false,
    startMs:1250,offsetMs:1000,fadeOutMs:500,levels:[{startMs:1250,endMs:3250,volume:12}]});
  const mix = {version:2,sound,url:"/mixed"};
  rerender(<StudioSoundPanel {...props} mix={mix}/>);
  fireEvent.click(screen.getByText("混音试听"));
  expect(props.compare).toHaveBeenCalledWith(true);
  rerender(<StudioSoundPanel {...props} mix={mix} listening/>);
  fireEvent.change(screen.getByLabelText("配乐音量"),{target:{value:"32"}});
  expect(props.compare).toHaveBeenCalledWith(false);
  expect(screen.queryByText("混音试听")).toBeNull();
  fireEvent.click(screen.getByText("保存为新版本"));
  expect(props.apply).toHaveBeenCalledWith({...sound,volume:32});
});
