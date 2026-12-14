/** B1 输入边界与统计范围校验，缺值和零分开处理。 */
import { z } from "zod";
import { ShopError } from "@/server/shops/http";
import type { B1Request } from "@/domain/b1/diagnosis";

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
const requestSchema = z.object({
  period: periodSchema, asOf: z.iso.datetime({ offset: true }),
  goal: z.enum(["overview","staffing","cash","location"]), question: z.string().trim().max(360).optional(),
  skip: z.boolean().optional(), callId: z.string().min(1).max(160).optional(), input: supplemental.optional(),
}).strict().refine(value => !(value.skip && value.input) && (!value.input || value.input.kind === value.goal));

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

export function validB1Request(body: unknown): B1Request {
  const result = requestSchema.safeParse(body);
  if (!result.success) throw new ShopError(422,"请核对周期、单位、非负金额、实际工时和必填项目后再提交。");
  validAsOf(result.data.asOf);
  return result.data;
}
