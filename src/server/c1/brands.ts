/** C1 商户主动保存的本店风格。只读自己作品的受控快照，显式提取可移植字段。 */
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import type { StudioAction } from "@/domain/c1/studio";
import { typographySchema, logoLayoutSchema, type BrandSettings, type StudioBrand, type VariantRequest } from "@/domain/c1/variants";
import { RequestError } from "@/server/request";

/** 风格按经营内容身份和门店共同隔离。 */
interface Scope {owner:string; shop:string}
/** 提取本版已使用的字体、配色及片尾布局，不携带原片内容。 */
const profile = z.object({
  style:typographySchema,
  tracks:z.object({
    video:z.array(z.object({timeline_window:z.object({end:z.number().positive()})})).min(1).max(500),
    effects:z.array(z.object({kind:z.string(),durationMs:z.number().int().positive()})).optional(),
    decorations:z.array(logoLayoutSchema.extend({
      assetId:z.string(),
      timeline_window:z.object({start:z.number().int().nonnegative(),end:z.number().int().positive()}),
    })).optional(),
  }),
});

/** 不返回路径或文件内容，仅读取已经完成且不可再写入的版本。 */
export async function extractBrand(file:string, logoId?:string):Promise<BrandSettings> {
  const unavailable = new RequestError(409,"这版暂时无法提取风格，请换一份可编辑的成片。");
  const handle = await open(file,constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    .catch(/** 已删除版本或链接不可读取。 */ () => { throw unavailable; });
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > 16 * 1024 * 1024) throw unavailable;
    const {style,tracks} = profile.parse(JSON.parse(await handle.readFile("utf8")));
    const duration = tracks.video.at(-1)!.timeline_window.end;
    const ending = tracks.effects?.find(/** 结束渐变跟随最终镜头。 */ effect => effect.kind === "fade_out");
    const mark = tracks.decorations?.find(/** 仅保留结束时仍在显示的原图位置，图片须另行选择。 */
      entry => entry.assetId === logoId && entry.timeline_window.end === duration);
    return {typography:style,fadeMs:ending?.durationMs,logo:mark && {
      position:mark.position,widthPercent:mark.widthPercent,
      tailMs:mark.timeline_window.start ? duration-mark.timeline_window.start : undefined,
    }};
  } catch { throw unavailable; }
  finally { await handle.close(); }
}

/** 展示的样式取自本店保存的数据，客户端无法直接指定快照内容。 */
export function brands(db:DatabaseSync, scope:Scope):StudioBrand[] {
  return db.prepare("SELECT id,name,revision,settings FROM c1_brands WHERE owner=? AND shop=? ORDER BY rowid DESC")
    .all(scope.owner,scope.shop).map(/** 风格只允许通过受控提取写入。 */ item =>
      ({id:String(item.id),name:String(item.name),revision:Number(item.revision),...JSON.parse(String(item.settings)) as BrandSettings}));
}

/** 应用前读取这份风格的确切修订，排队期间不跟随另一页面的编辑。 */
export function selectedBrand(db:DatabaseSync, scope:Scope, ref:VariantRequest["brand"]):BrandSettings | undefined {
  if (!ref) return;
  const row = db.prepare("SELECT settings FROM c1_brands WHERE id=? AND owner=? AND shop=? AND revision=?")
    .get(ref.id,scope.owner,scope.shop,ref.revision);
  if (!row) throw new RequestError(409,"所选风格已变更或不可用，请刷新。");
  return JSON.parse(String(row.settings)) as BrandSettings;
}

/** 手动保存、覆盖和改名均检查重名与修订，删除风格不会触及作品和已排队任务。 */
export function manageBrand(db:DatabaseSync, scope:Scope,
  action:Extract<StudioAction,{action:"renameBrand"|"saveBrand"|"deleteBrand"}>, settings?:BrandSettings):void {
  const {owner,shop} = scope;
  const {target} = action;
  selectedBrand(db,scope,target);
  if (action.action === "deleteBrand") {
    db.prepare("DELETE FROM c1_brands WHERE id=? AND owner=? AND shop=?").run(action.target.id,owner,shop);
    return;
  }
  if (action.action === "saveBrand" && !settings) throw new RequestError(422,"请从成片提取风格。");
  if (db.prepare("SELECT 1 FROM c1_brands WHERE owner=? AND shop=? AND name=? AND id<>?")
    .get(owner,shop,action.name,target?.id ?? "")) throw new RequestError(409,"已有同名风格，请改名或选择更新。");
  if (target) {
    db.prepare("UPDATE c1_brands SET name=?,settings=coalesce(?,settings),revision=revision+1 WHERE id=? AND owner=? AND shop=?")
      .run(action.name,settings ? JSON.stringify(settings) : null,target.id,owner,shop);
  } else {
    if (Number(db.prepare("SELECT count(*) AS total FROM c1_brands WHERE owner=? AND shop=?").get(owner,shop)?.total) >= 30)
      throw new RequestError(409,"本店已保存 30 份风格，请先清理不需要的风格。");
    db.prepare("INSERT INTO c1_brands(id,owner,shop,name,revision,settings) VALUES(?,?,?,?,1,?)").run(randomUUID(),owner,shop,action.name,JSON.stringify(settings));
  }
}
