// @vitest-environment node
/** 独立 ReMe 试点验收：实际模型提炼、第二轮更正与下一会话检索，隔离业务库和服务端口。 */
import { randomUUID } from "node:crypto";
import { expect,it } from "vitest";
import { createShop,withShopDb } from "@/server/shops/store";
import { claimThread,createThread,markActive,releaseThread } from "./host-chat-store";
import { linkWorkspaceRecall } from "./workspace-store";
import { archivedWorkspacePath,workspaceTurn } from "./workspace-artifacts";
import { containsInventedDate } from "./notes-reme";
import { captureRequestedNote,captureSuggestedNote,listOperatingNotes,recallOperatingNoteEvidence } from "./notes";

it.skipIf(process.env.B1_NOTES_LIVE!=="1")("店主口述、时间更正和跨会话检索使用相同来源并保留历史版本",async()=>{
  const shop=process.env.B1_REME_SHOP_ID!;
  if (!shop?.endsWith("-accept") || !process.env.SHOP_DATA_DIR?.startsWith("/tmp/") || process.env.B1_REME_PORT==="2379")
    throw new Error("实测须指定独立的临时数据库、验收门店及 ReMe 实例。");
  const owner="accept-memory-"+randomUUID();
  const seed=createShop(owner,{name:"经营笔记验收",category:"restaurant"});
  seed.merchant.id=shop;
  withShopDb(db=>db.prepare("INSERT INTO shops(id,owner,config) VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET owner=excluded.owner,config=excluded.config")
    .run(shop,owner,JSON.stringify(seed)));
  let session=createThread({owner,shop,datasource:"accept",period:"week"},"test-"+randomUUID());
  function turn(question:string,t:string) {
    const e={question,answer:"",progress:[],recordedAt:new Date().toISOString()};
    markActive(session,t,e);
    return e;
  }
  const first="记下来：上周末宠物美容预约取消较多。店主猜测东门施工可能有关，目前没有核实。";
  turn(first,"first");
  const ack=await captureRequestedNote(owner,shop,session.id,"first",first);
  expect(ack).toContain("第 1 版");
  expect(await captureRequestedNote(owner,shop,session.id,"first",first)).toBe(ack);
  const a=listOperatingNotes(owner,shop)[0];
  expect(a.body).toMatch(/取消/);
  expect(a.sourceText).toBe(first);
  releaseThread(session,null,undefined,"done");
  const correction="更正上次那条笔记：东门施工其实是本周三才开始，上周末尚未施工。取消原因仍未查明。";
  session=claimThread({owner,shop,datasource:"accept",period:"week"},session.id);
  const correctedTurn=turn(correction,"second");
  const receipt=await captureRequestedNote(owner,shop,session.id,"second",correction);
  expect(receipt).toContain("第 2 版");
  const b=listOperatingNotes(owner,shop)[0];
  expect(b?.revision).toBe(2);expect(b?.body).toContain("周三");expect(containsInventedDate(a.body,a.sources)).toBe(false);expect(containsInventedDate(b.body,b.sources)).toBe(false);
  expect(b?.workspaceFileId).not.toBe(a.workspaceFileId);
  expect(await captureRequestedNote(owner,shop,session.id,"second",correction)).toBe(receipt);
  expect(listOperatingNotes(owner,shop)[0].workspaceFileId).toBe(b.workspaceFileId);
  releaseThread(session,null,correctedTurn,"done");
  const other=createThread({owner,shop,datasource:"accept",period:"week"},"test-"+randomUUID());
  const recall=await recallOperatingNoteEvidence(owner,shop,"上周末取消可能跟施工有关吗？");
  expect(recall.text).toContain("周三");expect(recall.text).toContain("版本");expect(recall.fileIds).toEqual([b.workspaceFileId]);
  const question="上周末取消可能跟施工有关吗？";
  markActive(other,"third",{question,answer:"",progress:[],recordedAt:new Date().toISOString()});
  linkWorkspaceRecall(owner,shop,other.id,"third",recall.fileIds);
  const evidence=workspaceTurn(owner,shop,other.id,"third");
  expect(evidence.recalledIds).toEqual([b.workspaceFileId]);expect(evidence.inputIds).toEqual([]);expect(evidence.sourceIds).toEqual([]);
  const opened=archivedWorkspacePath(owner,shop,other.id,"third","uploads/"+b.workspaceFileId+".md");
  expect(opened?.item.version).toBe(2);expect(opened?.bytes.toString()).toBe(b.body);
  expect(archivedWorkspacePath(owner,shop,other.id,"third","uploads/"+a.workspaceFileId+".md")).toBeNull();
  expect(listOperatingNotes(owner,shop)).toHaveLength(1);
  await captureSuggestedNote(owner,shop,other.id,"alone","这是本轮的一个测试，请不要保存。");
  const secondStore=createShop(owner,{name:"笔记隔离验收",category:"restaurant"}).merchant.id;
  expect(listOperatingNotes(owner,secondStore)).toHaveLength(0);
  expect(()=>listOperatingNotes("different-owner",shop)).toThrow();
  console.info("[ReMe 验收]",JSON.stringify({first:a.body.slice(0,480),corrected:b?.body.slice(0,650),version:b?.revision,
    replaySame:listOperatingNotes(owner,shop)[0].workspaceFileId===b.workspaceFileId,privateShopVisible:false,thirdSession:other.id,recall:recall.text.slice(0,900)}));
},420000);
