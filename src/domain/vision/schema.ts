/** 识别结果均为临时候选。顾客照片的输出没有评价正文、评分、顾客身份或链接字段。 */
import { z } from "zod";
import { CATALOG_ITEM_TYPE_OPTIONS } from "@/domain/catalog-items";
import { experienceOptionSchema, photoObservationsSchema } from "./evidence";
export { visionKey } from "./evidence";

export const VISION_UPLOAD_LIMIT = 5 * 1024 * 1024;
export const VISION_MAX_EDGE = 1600;
export const VISION_TIMEOUT = 35_000;
const name = z.string().trim().min(1).max(80);
const types = CATALOG_ITEM_TYPE_OPTIONS.map(option => option.value);

/** 只接受门店草稿中主动用于识别的非敏感字段。 */
export const storeProfileSchema = z.strictObject({
  name, description: z.string().trim().max(600), items: z.array(name).max(300),
  dimensions: z.array(z.string().trim().max(40)).max(1200),
});
export type StoreProfile = z.infer<typeof storeProfileSchema>;

export const storeSuggestionSchema = z.strictObject({
  items: z.array(z.strictObject({
    name, type: z.enum(types), description: z.string().trim().max(240),
  })).max(40),
  dimensions: z.array(z.string().trim().min(1).max(40)).max(10),
});
export type StoreSuggestion = z.infer<typeof storeSuggestionSchema>;

const question = z.string().trim().min(1).max(90);
const questions = z.array(question).max(2);

/** 识图与成稿分离。旧版仅有名称与问题，新增的感受选项必须经顾客点选才属于评价材料。 */
export const observationSchema = z.strictObject({
  items: z.array(name).max(8),
  observations: photoObservationsSchema.optional(),
  followUps: z.array(z.strictObject({
    question, options: z.array(experienceOptionSchema).min(2).max(4),
  })).max(2).optional(),
  questions: questions.optional(),
});
export const experienceSuggestionSchema = observationSchema.extend({
  items: z.array(z.strictObject({ name, matchedItemId: z.string().min(1).nullable() })).max(8),
  questions,
});
export type ExperienceSuggestion = z.infer<typeof experienceSuggestionSchema>;
