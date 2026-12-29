/** B1 输入边界与统计范围校验，缺值和零分开处理。 */
import { z } from "zod";
import { ShopError } from "@/server/shops/http";

const revision = z.number().int().min(0).max(2147483646);
const count = z.number().int().nonnegative().max(100000000);
const decimal = (max: number) => z.number().nonnegative().max(max)
  .refine(value => Math.abs(value * 100 - Math.round(value * 100)) < 0.0001);
const amount = decimal(1000000000);
const fees = z.tuple([amount, amount, amount, amount]);
const staffing = z.tuple([count, decimal(1000000)]);
const numbers = { estimated: z.boolean(), revision, scope: z.string().trim().min(1).max(64) };

const supplemental = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("staffing"), previous: staffing, current: staffing, ...numbers }).strict(),
  z.object({ kind: z.literal("cash"), previous: fees, current: fees, ...numbers }).strict(),
  z.object({
    kind: z.literal("location"), label: z.string().trim().min(1).max(160),
    latitude: z.number().min(-90).max(90).optional(), longitude: z.number().min(-180).max(180).optional(),
    revision, save: z.boolean(),
  }).strict().refine(value => (value.latitude === undefined) === (value.longitude === undefined)),
]);
const periodSchema = z.enum(["week","lastWeek"]);
/** 独立保存仅接收已填写的单一主题，禁止夹带旧式模型问题或追问指令。 */
const requestSchema = z.strictObject({
  period: periodSchema, asOf: z.string().transform(validAsOf), goal: z.string(), input: supplemental,
}).refine(
  /** 主题与服务端校验过的经营资料类型必须相同。 */
  (value: { goal: string; input: z.infer<typeof supplemental> }): boolean => value.input.kind === value.goal,
);

export function validAsOf(value: string | null): Date {
  if (value === null) return new Date();
  if (!z.iso.datetime({ offset: true }).safeParse(value).success) throw new ShopError(422,"诊断截止时间格式无效。");
  const date = new Date(value);
  if (!Number.isFinite(date.valueOf()) || date.valueOf() < Date.UTC(2000,0,1) || date.valueOf() > Date.now() + 1000) {
    throw new ShopError(422,"请选择已经过去的诊断截止时间。");
  }
  return date;
}

export function validPeriod(value: string | null) {
  const result = periodSchema.safeParse(value ?? "week");
  if (!result.success) throw new ShopError(422,"请选择本周或上周。");
  return result.data;
}

/** 验证独立保存操作的周期、数据类型和计量单位，返回完整表单。 */
export function validB1Request(body: unknown): z.infer<typeof requestSchema> {
  const result = requestSchema.safeParse(body);
  if (!result.success) throw new ShopError(422,"请核对周期、单位、非负金额、实际工时和必填项目后再提交。");
  return result.data;
}
