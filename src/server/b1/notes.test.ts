// @vitest-environment node
/** 经营笔记故障重试、权限与并存的新旧版本在隔离数据库中验证。 */
import { randomUUID } from "node:crypto";
import { mkdtempSync,rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach,beforeEach,expect,it,vi } from "vitest";
import { createShop,withShopDb } from "@/server/shops/store";
import { createThread,markActive } from "./host-chat-store";
import { captureRequestedNote,captureSuggestedNote,isOperatingNoteOnlyRequest,listOperatingNotes,noteCapturePreference,readOperatingNote,saveOperatingNote } from "./notes";
import { containsInventedDate,distillOperatingNote } from "./notes-reme";

vi.mock("./notes-reme",async orig=>({...await orig<typeof import("./notes-reme")>(),distillOperatingNote:vi.fn(),searchReMe:vi.fn().mockResolvedValue([])}));
const owner="验收经营者";
let path:string,shop:string;
beforeEach(()=>{
  path=mkdtempSync(join(tmpdir(),"b1-notes-"));
  vi.stubEnv("SHOP_DATA_DIR",path);
  shop=createShop(owner,{category:"restaurant",name:"笔记验收"}).merchant.id;
  vi.stubEnv("B1_REME_SHOP_ID",shop);
  vi.mocked(distillOperatingNote).mockReset().mockImplementation(async(_s,_r,_c,sources)=>({
    title:"门店观察",body:sources.at(-1)!.text,path:"daily/2026-12-09/notes.md"}));
});
afterEach(()=>{rmSync(path,{recursive:true,force:true});vi.unstubAllEnvs()});

it("提炼失败不入目录；同请求可重试，旧版可查看，陈旧更正和其他经营者无法改写",async()=>{
  const request={requestId:randomUUID(),text:"店主猜测施工与取消增加有关，尚未核实"};
  vi.mocked(distillOperatingNote).mockRejectedValueOnce(new Error("模型不可用"));
  await expect(saveOperatingNote(owner,shop,request)).rejects.toThrow("模型不可用");
  expect(listOperatingNotes(owner,shop)).toEqual([]);
  const first=(await saveOperatingNote(owner,shop,request))!;
  expect((await saveOperatingNote(owner,shop,request))?.workspaceFileId).toBe(first.workspaceFileId);
  expect(distillOperatingNote).toHaveBeenCalledTimes(2);
  const edit={id:first.id,revision:1,text:"更正：施工本周三才开始。",requestId:randomUUID()};
  const next=(await saveOperatingNote(owner,shop,edit))!;
  expect(next.revision).toBe(2);
  expect(next.sources).toHaveLength(2);
  expect(readOperatingNote(owner,shop,first.id,1).body).toBe(first.body);
  await expect(saveOperatingNote(owner,shop,{...edit,requestId:randomUUID()})).rejects.toThrow("新版本");
  await expect(saveOperatingNote(owner,shop,{...request,text:"其他内容"})).rejects.toThrow("内容已变化");
  await expect(saveOperatingNote("其他经营者",shop,request)).rejects.toThrow();
  expect(distillOperatingNote).toHaveBeenCalledTimes(3);
});

it("默认不自动记录会话；明确启用后仍尊重临时使用及否定，来源回到正确的门店轮次",async()=>{
  const session=createThread({owner,shop,datasource:"test",period:"week"},"test-"+randomUUID());
  const message="这周起东门修路，部分预约已经改期。";
  markActive(session,"test-turn",{question:message,answer:"",progress:[]});
  await captureSuggestedNote(owner,shop,session.id,"test-turn",message);
  expect(listOperatingNotes(owner,shop)).toEqual([]);
  noteCapturePreference(owner,shop,session.id,true);
  expect(await captureRequestedNote(owner,shop,session.id,"test-turn","不要记下来")).toBe("");
  await captureSuggestedNote(owner,shop,session.id,"test-turn","仅限当前会话使用");
  expect(distillOperatingNote).not.toHaveBeenCalled();
  await captureSuggestedNote(owner,shop,session.id,"test-turn",message);
  expect(listOperatingNotes(owner,shop)[0]).toMatchObject({sourceSessionId:session.id,sourceTurnId:"test-turn",sourceText:message});
  expect(()=>noteCapturePreference("陌生经营者",shop,session.id,true)).toThrow();
});
it("保留相对时间，识别与原话无关的具体日历日期",()=>{
  const src=[{text:"本周三才开始",at:"2026-12-09T03:00:00Z",sessionId:null,turnId:null}];
  expect(containsInventedDate("12月7日已开工",src)).toBe(true);
  expect(containsInventedDate("本周三，2026-12-07开始",src)).toBe(true);
  expect(containsInventedDate("本周三才开始",src)).toBe(false);
  expect(containsInventedDate("2026/12/9开始",[{...src[0],text:"施工是在2026年12月09日开始的。"}])).toBe(false);
});

it("纯记事直接完成，混合诊断、询问和临时更正维持正常对话",()=>{
  expect(isOperatingNoteOnlyRequest("请保存为经营笔记：上周末预约取消较多。只需保存这条笔记。")).toBe(true);
  expect(isOperatingNoteOnlyRequest("更正上次那条：东门施工本周三才开始")).toBe(true);
  for (const s of ["东门施工需要记下来吗？","别记下来","我是否应该保存经营笔记","记下来了没有？",
    "更正：刚才说错了","记住东门施工，顺便分析周末取消情况","请分析预约率，再把观察整理成经营笔记",
    "记下来：周末顾客减少。请生成一份报告","记一下东门施工，帮我看看附近有没有停车场"])
    expect(isOperatingNoteOnlyRequest(s),s).toBe(false);
});

it("已在途的自动提炼遇到关闭即撤销，重新开启也不发布旧候选",async()=>{
  const session=createThread({owner,shop,datasource:"test",period:"week"},"test-"+randomUUID());
  const message="周末施工会影响东门通行。";
  markActive(session,"in-flight",{question:message,answer:"",progress:[]});
  noteCapturePreference(owner,shop,session.id,true);
  let release!:()=>void;
  const gate=new Promise<void>(resolve=>{release=resolve});
  vi.mocked(distillOperatingNote).mockImplementationOnce(async()=>{
    await gate;
    return {title:"东门通行",body:message,path:"daily/2026-12-09/traffic.md"};
  });
  const pending=captureSuggestedNote(owner,shop,session.id,"in-flight",message);
  expect(distillOperatingNote).toHaveBeenCalledTimes(1);
  noteCapturePreference(owner,shop,session.id,false);
  noteCapturePreference(owner,shop,session.id,true);
  release();await pending;
  expect(listOperatingNotes(owner,shop)).toEqual([]);
  await captureSuggestedNote(owner,shop,session.id,"in-flight",message);
  expect(distillOperatingNote).toHaveBeenCalledTimes(1);
});

it("目录登记与业务笔记同事务，业务写入失败时没有残留文件，再试整笔提交",async()=>{
  const req={requestId:randomUUID(),text:"工作日营业时间调整到下午五点"};
  listOperatingNotes(owner,shop);
  withShopDb(db=>db.exec("CREATE TRIGGER fail_note BEFORE INSERT ON b1_operating_notes BEGIN SELECT RAISE(ABORT,'note storage offline'); END"));
  await expect(saveOperatingNote(owner,shop,req)).rejects.toThrow("note storage offline");
  expect(listOperatingNotes(owner,shop)).toEqual([]);
  withShopDb(db=>{
    const exists=db.prepare("SELECT 1 FROM sqlite_master WHERE name='b1_workspace_items'").get();
    expect(exists?Number(db.prepare("SELECT count(*) AS n FROM b1_workspace_items WHERE kind='note'").get()?.n):0).toBe(0);
    db.exec("DROP TRIGGER fail_note");
  });
  const committed=(await saveOperatingNote(owner,shop,req))!;
  const stored=withShopDb(db=>db.prepare("SELECT id FROM b1_workspace_items WHERE kind='note'").all());
  expect(stored.map(row=>row.id)).toEqual([committed.workspaceFileId]);
});
