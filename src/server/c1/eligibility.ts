/** C1 派生素材授权。Web 与独立工作进程分别核验本轮原件，按同一作品内的持久来源追溯计算候选和云端生成。 */
import type { DatabaseSync } from "node:sqlite";
import { proposalSchema } from "./charges.ts";
import { computedItems, type RenderInfo } from "./storage.ts";

/** 只在当前授权快照内复用判断。云端仅绑定实际送出的参考素材，纯文生不继承整轮选片。 */
export function derivedAccess(db:DatabaseSync, session:string, originals:ReadonlySet<string>) {
  const computed = computedItems(db,session);
  const sources = new Map<string,unknown[]>();
  for (const item of computed) sources.set(item.asset.id,item.inputs);
  // 旧成片的授权早于独立生成回执，仍以已消费报价中的原始编号为准。
  const rows = db.prepare(`SELECT q.id,q.proposal FROM c1_charges q JOIN c1_turns t ON t.id=q.turn
    WHERE t.session=? AND t.owner=q.owner AND q.state='used'`).all(session);
  for (const row of rows) {
    const proposal = proposalSchema.safeParse(JSON.parse(String(row.proposal)));
    if (!proposal.success) continue;
    const {spec} = proposal.data;
    const inputs:unknown[] = [];
    if ("source" in spec) inputs.push(spec.source);
    if ("before" in spec || "after" in spec) inputs.push(spec.before,spec.after);
    sources.set("g-"+row.id,inputs);
  }
  const checked = new Map<string,boolean>();
  /** 从云端改画或首尾帧继续追到原件。缺失、跨作品和循环引用都不能作为授权依据。 */
  function allowed(id:unknown): boolean {
    if (typeof id !== "string") return false;
    if (!id.startsWith("g-") && !id.startsWith("c-")) return originals.has(id);
    const known = checked.get(id);
    if (known !== undefined) return known;
    checked.set(id,false);
    const valid = sources.get(id)?.every(allowed) ?? false;
    checked.set(id,valid);
    return valid;
  }
  /** 仅以成片真正使用的派生素材判断可见性，避免其他轮次的撤权影响不相干的版本。 */
  function version(info:RenderInfo): boolean {
    return !info.generated?.some(/** 包括不在主视频轨的图层和音效。 */ item => !allowed(item.id)) &&
      info.clips.every(/** 兼容只有镜头编号的历史稿。 */ clip =>
        !/^[gc]-/.test(clip.assetId) || allowed(clip.assetId));
  }
  return {allowed,version,computed:computed.filter(/** 未入片候选同样随原件失效。 */ item => allowed(item.asset.id))};
}

/** 已消费的纯文生预览只取回独立素材，不传递原件、母稿或历史对话。 */
export function independentPreview(proposal:string):boolean {
  const {spec} = proposalSchema.parse(JSON.parse(proposal));
  return spec.previewOnly === true && !("source" in spec || "before" in spec || "after" in spec);
}
