/**
 * B2 模型提交协议。起草与独立审校共用正文边界，只有明确通过审校的结果能交给仓储。
 * 旧任务的分析和补问留在持久化层，不进入模型工具。
 */
import "server-only";
import { z } from "zod";

/** 候选稿和最终稿都必须有一段可单独复制的正文。 */
const draft = z.string().trim().min(1).max(4000).describe("给顾客的完整中文正文，不含其他评价或统计。");
/** 仅在商家明确提问时提供独立说明。 */
const message = z.string().trim().max(4000).optional().describe("仅在商家另有提问时简短作答，说明依据和局限。");

/** 起草端只能提出候选稿，无权决定能否交付或免除核实。 */
export const b2CandidateSchema = z.strictObject({ draft, message });

/** 保持供应商所需的单一对象，服务端另核对可交付性与正文的一致性。 */
const reviewFields = b2CandidateSchema.extend({
  canDeliver: z.boolean().describe("有依据的完整回复可以交给商家时为 true，可以同时需要商家核实。"),
  needsHuman: z.boolean().describe("根据原评和商家事实判断款项、健康安全、严重纠纷、关键事实争议或具体承诺是否须逐条核实，即使正文没有提及。"),
  draft: draft.nullable().describe("可交付时提供经过核对的完整正文，无法交付时填 null。"),
});

/** 两个判定都必须由审校给出，拒稿不能附带正文，同意交付时不能缺稿。 */
export const b2ReviewSubmissionSchema = reviewFields.refine(
  /** 验证交付标记与最终稿的组合。 */ (value: z.infer<typeof reviewFields>): boolean => value.canDeliver === (value.draft !== null),
);

/** 入库时仍须以同一审校协议核对成功判定和完整正文。 */
export const b2DeliverySchema = b2ReviewSubmissionSchema.safeExtend({
  canDeliver: z.literal(true), draft,
}).brand<"B2Delivery">();
/** 审校明确通过并经服务端校验的唯一新稿写入类型。 */
export type B2Delivery = z.output<typeof b2DeliverySchema>;
