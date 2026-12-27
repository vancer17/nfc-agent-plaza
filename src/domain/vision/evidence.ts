/** 图片可见事实和顾客确认的感受分别计数。两步模型调用共用相同的长度与隐私边界。 */
import { z } from "zod";

export const photoObservationsSchema = z.array(z.string().trim().min(1).max(120)).max(6);
export const experienceOptionSchema = z.string().trim().min(1).max(40);
export const experienceDetailsSchema = z.array(experienceOptionSchema).max(2);

/** 只忽略全半角、大小写和空白差异，避免把名称相近的不同规格当成同一项目。 */
export function visionKey(value: string): string {
  return value.normalize("NFKC").replace(/\s+/gu, "").toLowerCase();
}

/** 隔离模型误读的联系方式、链接和原始图像数据，不将其作为观察或待选感受。 */
export function containsContact(value: string): boolean {
  return /@|https?:|www\.|data:image|(?:\d[-.]?){8}/u.test(visionKey(value));
}
