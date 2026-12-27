// @vitest-environment node
import { describe, expect, it } from "vitest";
import { HostChatProjection, type ChatEvent } from "./host-chat-events";

type Event = Record<string,unknown>;
const completed = {object:"response",status:"completed"};
const start = (id="answer") => ({object:"message",role:"assistant",type:"message",status:"in_progress",id});
const delta = (text:string, id="answer") => ({object:"content",type:"text",delta:true,msg_id:id,text});
const final = (text:string, id="answer") => ({
  ...start(id),status:"completed",content:[{object:"content",type:"text",index:0,delta:false,text}],
});

function project(...events: Event[]) {
  const output: ChatEvent[]=[];
  const projection=new HostChatProjection(event=>output.push(event));
  const results=events.map(event=>projection.accept(event));
  return {output,projection,terminal:output.at(-1),state:results.at(-1)};
}

describe("QwenPaw 原轮回答完整性",()=>{
  it("原生回放可仅有完成消息。保留粗体开头、表格和长段落，也接受没有句号的短答",()=>{
    const body="**近期经营核查**\n\n| 项目 | 次数 |\n| --- | --- |\n| 访客 | 3 |\n\n"+"证据不足，不能推算独立顾客。".repeat(30);
    for (const text of [body, "3 笔"]) {
      const {terminal,state,projection}=project(final(text),{...completed,usage:{output_tokens:100}});
      expect(state).toBe("done");
      expect(terminal).toEqual({type:"done",text});
      expect(projection.needsReadback).toBe(false);
    }
  });

  it("完整正文以主对话终态为准，忽略工具前草稿、内部推理、工具结果和子任务事件",()=>{
    const {output,terminal,projection}=project(
      start("draft"),delta("进度草稿","draft"),
      {object:"message",role:"assistant",type:"plugin_call",status:"completed",content:[{type:"data",data:{name:"execute_read"}}]},
      {...final("机密推理","internal"),type:"reasoning"},delta("内部文字","internal"),
      {...final("敏感回包","tool"),role:"tool",type:"plugin_call_output"},
      {...final("子任务"),stream:{type:"subagent"}},
      {...completed,stream:{type:"subagent"},status:"failed"},
      start(),delta("已确认"),final("已确认 3 笔"),final("毛利未知","second"),completed,
    );
    expect(JSON.stringify(output)).not.toMatch(/机密推理|内部文字|敏感回包|子任务/);
    expect(JSON.stringify(output.filter(event=>event.type==="progress"))).not.toContain("进度草稿");
    expect(output).toContainEqual({type:"progress",kind:"tool",tool:"execute_read",text:"正在查询门店数据",clearDraft:true});
    expect(terminal).toEqual({type:"done",text:"已确认 3 笔\n\n毛利未知"});
    expect(projection.needsReadback).toBe(false);
  });

  it.each([
    ["增量缺完成消息",[]],
    ["终态缩为标题",[final("标题")]],
    ["终态丢失文字",[final("")]],
    ["终态文字矛盾",[final("无关内容")]],
  ] as const)("%s 时保留已接收正文并要求原轮回读",(_,events)=>{
    const text="标题\n\n已接收正文";
    const {terminal,state,projection}=project(start(),delta(text),...events,completed);
    expect(state).toEqual("done");
    expect(terminal).toMatchObject({type:"error",code:"incomplete_response",partialText:text});
    expect(projection.partialText).toBe(text);
    expect(projection.needsReadback).toBe(true);
  });

  it("空消息、只有执行进度或某一段遗漏终态不能判为完成",()=>{
    const samples=[
      project(completed),
      project(final("执行中"),{object:"message",role:"assistant",type:"plugin_call",status:"completed",
        content:[{type:"data",data:{name:"query_sql"}}]},completed),
      project(final("完成的第一段"),start("pending"),delta("第二段","pending"),completed),
    ];
    for (const {terminal,projection} of samples) {
      expect(terminal).toMatchObject({type:"error",code:"incomplete_response"});
      expect(projection.needsReadback).toBe(true);
    }
    expect(samples[1].projection.partialText).toBe("");
    expect(samples[2].projection.partialText).toBe("完成的第一段\n\n第二段");
  });

  it.each([
    [{...completed,finish_reason:"length"},"output_limit"],
    [{...completed,status:"incomplete",incomplete_details:{reason:"max_output_tokens"}},"output_limit"],
    [{...completed,status:"failed",error:{code:"MODEL_RATE_LIMIT"}},"rate_limit"],
    [{...completed,status:"failed",error:{code:"MODEL_QUOTA"}},"quota"],
    [{...completed,status:"cancelled"},"stopped"],
    [{...completed,status:"canceled"},"stopped"],
    [{...completed,status:"incomplete"},"upstream_error"],
    [{object:"error",error:{message:"原始错误详情"}},"upstream_error"],
  ] as const)("显式异常保留当前已生成正文且不回读 %j",(end,code)=>{
    const {terminal,projection,output}=project(start(),delta("未完整"),end);
    expect(terminal).toMatchObject({type:"error",code,partialText:"未完整"});
    expect(projection.needsReadback).toBe(false);
    expect(JSON.stringify(output)).not.toContain("原始错误详情");
  });

  it("主消息截断原因优先于外层 completed，保留仅在终态收到的正文",()=>{
    const {terminal,projection}=project({...final("现有记录"),metadata:{stop_reason:"max_tokens"}},completed);
    expect(terminal).toMatchObject({type:"error",code:"output_limit",partialText:"现有记录"});
    expect(projection.needsReadback).toBe(false);
  });

  it("禁止仅用外层泛化状态覆盖具体的消息截断原因，不转发原始错误信息",()=>{
    const {terminal,projection}=project(
      {...final("可核查的部分"),status:"incomplete",finish_reason:"length"},
      {...completed,status:"incomplete",error:{message:"内部细节"}},
    );
    expect(terminal).toMatchObject({type:"error",code:"output_limit",partialText:"可核查的部分"});
    expect(JSON.stringify(terminal)).not.toContain("内部细节");
    expect(projection.needsReadback).toBe(false);
  });

  it("无所属主消息的增量一律忽略，不把无标识的推理片段绑定到业务文字",()=>{
    const {terminal,output}=project(
      {...start(),id:undefined},{...delta("未经确认的内部片段"),msg_id:undefined},final("业务结论"),completed,
    );
    expect(terminal).toEqual({type:"done",text:"业务结论"});
    expect(JSON.stringify(output)).not.toContain("内部片段");
  });

  it("经营业务工具使用独立的业务进度标签",()=>{
    const {output}=project(
      start(),delta("准备查看客流"),
      {object:"message",role:"assistant",type:"plugin_call",status:"completed",
        content:[{type:"data",data:{name:"get_traffic_summary",arguments:"{}"}}]},
      completed,
    );
    expect(output).toContainEqual({type:"progress",kind:"tool",tool:"get_traffic_summary",text:"正在查看区域客流",clearDraft:true});
    expect(JSON.stringify(output.filter(event=>event.type==="progress"))).not.toContain("准备查看客流");
  });
});
