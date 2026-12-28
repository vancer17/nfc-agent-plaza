/** B1 经营笔记的版本、来源和商户确认卡。工具参数不包含决定、摘要、有效期或发布回执。 */
import { z } from "zod";

/** 每版笔记按录入顺序保存的原话，最近一次更正位于末尾。 */
export const noteSourcesSchema = z.array(z.object({
  text: z.string(), at: z.string().nullable(), sessionId: z.string().nullable(), turnId: z.string().nullable(),
})).min(1);

/** 已核实的经营者原话。来源会话不可见时仅保留原文和时间，不再提供跳转编号。 */
export type NoteSource = z.infer<typeof noteSourcesSchema>[number];

/** 商户可查阅的一个已发布版本，包含全部历次原话和该版的工作区文件编号。 */
export interface OperatingNote {
  id: string;
  title: string;
  body: string;
  revision: number;
  updatedAt: string;
  workspaceFileId: string;
  sources: NoteSource[];
}

/** 商户主动提供的单段原话，只允许本轮消息中可逐字核验的内容。 */
export const noteQuoteSchema = z.string().trim().min(1).max(4000);

/** 展示与确认共用业务库登记的标题和正文，不接受客户端回传正文覆盖已展示内容。 */
export const noteProposalSchema = z.strictObject({
  id: z.uuid(), digest: z.string().regex(/^[a-f0-9]{64}$/), expiresAt: z.iso.datetime(),
  source: noteQuoteSchema, title: z.string().trim().min(1).max(85), body: z.string().trim().min(1).max(4000),
  target: z.strictObject({ id: z.uuid(), revision: z.int().positive(), title: z.string(), body: z.string() }).optional(),
  status: z.enum([
    /** 仍可由经营者确认或拒绝。 */
    "pending",
    /** 已原子发布，重复确认仅返回已有版本。 */
    "confirmed",
    /** 确认期限已过。 */
    "expired",
    /** 目标已修改或不再可访问。 */
    "superseded",
    /** 经营者拒绝，或所在轮次已停止。 */
    "cancelled",
  ]),
  saved: z.strictObject({ id: z.uuid(), revision: z.int().positive() }).optional(),
});

/** 用于业务事件、历史与操作回执的同一份确认卡。 */
export type NoteProposal = z.infer<typeof noteProposalSchema>;

/** 登录商户只能对已展示的版本表态，无权通过本接口重写提案。 */
export const proposalDecisionSchema = z.strictObject({
  sessionId: z.uuid(), proposalId: noteProposalSchema.shape.id, digest: noteProposalSchema.shape.digest,
  decision: z.enum([
    /** 按已核对的内容发布。 */
    "confirm",
    /** 拒绝本草案，不生成笔记。 */
    "reject",
  ]),
});
