/** C1 同稿多版队列。只有当前项进入普通任务表，终态和下一项的排队在同一事务提交。 */
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { VariantSettings } from "../../domain/c1/variants.ts";
import type { CreateTurn, TurnRow } from "./storage.ts";

/** 每个任务只看自己的方向和画幅。其他方向不会影响这一版的编排。 */
export function variantSettings(batch:CreateTurn["batch"]):VariantSettings | undefined {
  if (!batch) return;
  const {plan,index,brand} = batch;
  const {aspect,direction} = plan.items[index];
  return {aspect,creative:!!direction,brand,logoId:plan.logoId};
}

/** 第一项使用浏览器的幂等键，后续项由上一项的条件状态更新唯一放行。 */
export function enqueueVariant(db:DatabaseSync, session:string, owner:string,
  batch:NonNullable<CreateTurn["batch"]>):void {
  const {plan,index} = batch;
  const {aspect,direction} = plan.items[index];
  const requestId = index ? randomUUID() : plan.requestId;
  const prompt = [direction,aspect && "画幅 " + aspect,plan.brand && "套用本店风格"].filter(Boolean).join(" · ");
  const turn:CreateTurn = {action:"create",requestId,prompt,baseVersion:plan.baseVersion,
    previewVersion:plan.baseVersion,assetIds:plan.logoId ? [plan.logoId] : [],batch};
  db.prepare("INSERT INTO c1_turns(id,session,owner,request,input,created,status) VALUES(?,?,?,?,?,?,'queued')")
    .run(randomUUID(),session,owner,requestId,JSON.stringify(turn),new Date().toISOString());
}

/** 正常完成与失败都释放下一项。已停止的任务不经过此路径。 */
export function advanceVariant(db:DatabaseSync, job:Pick<TurnRow,"session"|"owner">, batch:CreateTurn["batch"]):void {
  if (batch && batch.index + 1 < batch.plan.items.length) {
    enqueueVariant(db,job.session,job.owner,{...batch,index:batch.index+1});
  }
}
