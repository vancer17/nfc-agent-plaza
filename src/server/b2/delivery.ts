/** B2 写作工具与仓储共用交付字段。模型可明确表示无法成稿，仓储只接收带完整正文的提交。 */
import "server-only";
import { z } from "zod";

/** 已通过长度与非空校验的顾客正文。 */
const draft = z.string().trim().min(1).max(4000).brand<"B2Draft">();

/** 一次提交回复、核实需求与商家说明。模型无权批准批量处理。 */
export const b2SubmissionSchema = z.strictObject({
  draft: draft.nullable().describe("给顾客的完整中文回复，不含其他评价或统计。无法成稿时填 null。"),
  needsHuman: z.boolean().describe("根据原评和商家事实判断款项、健康安全、严重纠纷、关键事实争议或具体承诺是否须逐条核实，即使正文没有提及。"),
  message: z.string().trim().max(4000).optional().describe("仅在商家另有提问时简短作答，说明依据和局限。"),
});

/** 仓储在写入前独立复验提交，拒绝把空稿当作交付。 */
export const b2DeliverySchema = b2SubmissionSchema.extend({ draft });
/** 写作工具直接提交给工作台的有效稿件。 */
export type B2Delivery = z.output<typeof b2DeliverySchema>;
