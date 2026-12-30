/** C1 多稿制作和门店风格。客户端仅能选方向、画幅与已保存的风格，不提交渲染参数或素材路径。 */
import { z } from "zod";

/** 同一基础稿一次最多生成三个独立候选。 */
export const variantLimit = 3;
/** 只公开工作台可直接选用的画幅。 */
export const variantAspect = z.enum(["9:16","16:9","1:1"]);
/** 每个候选可以单独给出修改指令，也可以直接换画幅。 */
const variant = z.object({
  aspect:variantAspect.optional(),
  direction:z.string().trim().min(1).max(1000).optional(),
}).strict();
/** 已保存的风格使用乐观锁，不能用过期的预览覆盖其他页面的修改。 */
const brandRef = z.object({id:z.uuid(),revision:z.number().int().positive()}).strict();
const brandName = z.string().trim().min(1).max(40);

/** 同父稿的制作清单，原工作稿不随这一批的交付自动推进。 */
export const variantsSchema = z.object({
  action:z.literal("variants"),requestId:z.uuid(),baseVersion:z.number().int().positive(),
  items:z.array(variant).min(1).max(variantLimit),
  brand:brandRef.optional(), logoId:z.string().regex(/^photo_[a-f0-9-]{36}$/).optional(),
}).strict();
/** 创建风格或明确选择覆盖对象，从当前会话指定版本提取。 */
export const saveBrandSchema = z.object({
  action:z.literal("saveBrand"),version:z.number().int().positive(),name:brandName,target:brandRef.optional(),
}).strict();
/** 仅改名称，不替换保存的内容。 */
export const renameBrandSchema = z.object({action:z.literal("renameBrand"),target:brandRef,name:brandName}).strict();
/** 删除风格不会影响已交付版本。 */
export const deleteBrandSchema = z.object({action:z.literal("deleteBrand"),target:brandRef}).strict();

const channel = z.number().int().min(0).max(255);
const rgba = z.array(channel).length(4);
/** Zod 仅投影明确可复用的排版字段。旧版快照默认使用已有的黑体。 */
export const typographySchema = z.object({
  typeface:z.enum(["Noto","NotoBold","NotoSerif"]).default("Noto"),
  font_color:rgba, font_size:z.number().int().min(20).max(120),
  margin_bottom:z.number().int().min(0).max(1080), stroke_width:z.number().int().min(0).max(8),
  stroke_color:rgba, bg_color:z.array(channel).length(3).nullable(),
});
/** 片尾标志只保留位置和大小，原图须重新选择。 */
export const logoLayoutSchema = z.object({
  widthPercent:z.number().int().min(5).max(100),
  position:z.enum(["top_left","top_right","bottom_left","bottom_right","center"]),
});
/** 从作品提取的可移植视觉设置。字幕文本、视频、音乐、账号和 Logo 文件不进入风格。 */
export interface BrandSettings {
  typography:z.infer<typeof typographySchema>;
  fadeMs?:number;
  logo?:z.infer<typeof logoLayoutSchema> & {tailMs?:number};
}
/** 已授权门店下的风格。 */
export interface StudioBrand extends BrandSettings {id:string; revision:number; name:string}
/** 整组输入保留在原任务里，便于断线恢复与请求去重。 */
export type VariantRequest = z.infer<typeof variantsSchema>;
/** 单项制作时由可信进程提供的限定条件。 */
export interface VariantSettings {
  aspect?:z.infer<typeof variantAspect>; creative:boolean; brand?:BrandSettings; logoId?:string;
}
