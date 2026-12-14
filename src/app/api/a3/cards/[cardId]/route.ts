/** 顾客按真实点位查看、开通或更新本店匿名会员卡。 */
import { z } from "zod";
import { memberAtPoint } from "@/server/a3/members";
import { boundedBody, RequestError, sameOrigin } from "@/server/request";
import { shopEndpoint } from "@/server/shops/http";

export const dynamic = "force-dynamic";
type Context = { params: Promise<{ cardId: string }> };

const choice = z.string().min(1).max(64);
const joinSchema = z.object({ ruleVersion: choice, frequencyId: choice, preferenceId: choice }).strict();
const editSchema = joinSchema.extend({ revision: z.number().int().positive() }).strict();

async function choices(request: Request): Promise<unknown> {
  const body = await boundedBody(request, 4096);
  try { return JSON.parse(body.toString("utf8")) as unknown; }
  catch { throw new RequestError(400, "入会答案格式有误。"); }
}

export function GET(request: Request, { params }: Context) {
  return shopEndpoint(async () => {
    sameOrigin(request);
    const { body, cookie } = memberAtPoint((await params).cardId, request);
    return Response.json(body, { headers: cookie ? { "Set-Cookie": cookie } : undefined });
  });
}

export function POST(request: Request, { params }: Context) {
  return shopEndpoint(async () => {
    sameOrigin(request);
    const input = joinSchema.safeParse(await choices(request));
    if (!input.success) throw new RequestError(422, "请先完成两道入会问题。");
    const { body } = memberAtPoint((await params).cardId, request, { kind: "join", answers: input.data });
    return Response.json(body);
  });
}

export function PATCH(request: Request, { params }: Context) {
  return shopEndpoint(async () => {
    sameOrigin(request);
    const input = editSchema.safeParse(await choices(request));
    if (!input.success) throw new RequestError(422, "请重新打开会员卡，确认两项偏好。");
    const { body } = memberAtPoint((await params).cardId, request, { kind: "edit", answers: input.data, revision: input.data.revision });
    return Response.json(body);
  });
}
