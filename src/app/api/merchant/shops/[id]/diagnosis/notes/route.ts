/** 当前门店的经营笔记、原话引用和本会话自动提炼选择。 */
import { z } from "zod";
import { proposalDecisionSchema } from "@/domain/b1/operating-note";
import { decideNoteProposal } from "@/server/b1/note-proposals";
import { readOperatingNote, listOperatingNotes, noteCaptureState, noteCapturePreference, saveOperatingNote } from "@/server/b1/notes";
import { readShopJson, sameShopOrigin, shopEndpoint, shopIdentity, ShopError } from "@/server/shops/http";
import { requireOwnedShop } from "@/server/shops/store";

export const dynamic="force-dynamic";
export const runtime="nodejs";
export const maxDuration=240;
type Context={params:Promise<{id:string}>};
const create=z.union([
  z.object({requestId:z.uuid(),text:z.string().trim().min(1).max(4000)}).strict(),
  z.object({requestId:z.uuid(),sessionId:z.uuid(),turnId:z.string().min(1).max(160)}).strict(),
  proposalDecisionSchema,
]);
const edit=z.object({requestId:z.uuid(),id:z.uuid(),revision:z.number().int().min(1),text:z.string().trim().min(1).max(4000)}).strict();
const settings=z.object({sessionId:z.uuid(),autoCapture:z.boolean()}).strict();
/** 写操作须通过同源校验和经营者身份验证。笔记与草案均不接受工具凭据。 */
async function access(request: Request, ctx: Context): Promise<{ owner: string; shop: string }> {
  if (request.method!=="GET") sameShopOrigin(request);
  const {owner}=shopIdentity(request);
  const {id:shop}=await ctx.params;
  requireOwnedShop(owner,shop);
  return {owner,shop};
}
/** 查阅单店笔记或版本，指定会话时先核对来源并按实际能力返回整理进度。 */
export function GET(request: Request, ctx: Context): Promise<Response> {
  return shopEndpoint(
    /** 仅列表响应包含轮询状态，不通过提示文案推断任务是否在运行。 */
    async (): Promise<Response> => {
      const { owner, shop } = await access(request, ctx);
      const p = new URL(request.url).searchParams;
      const id = p.get("id"), session = p.get("sessionId");
      const state = session === null ? { captureStatus: "idle" } : noteCaptureState(owner, shop, session);
      if (id) {
        const rev = p.get("revision");
        const parsed = z.coerce.number().int().positive().safeParse(rev);
        if (rev !== null && !parsed.success) throw new ShopError(422, "笔记版本无效。");
        return Response.json({ note: readOperatingNote(owner, shop, id, rev && parsed.success ? parsed.data : undefined) });
      }
      return Response.json({ notes: listOperatingNotes(owner, shop, (p.get("q") || "").slice(0, 400)), ...state });
    },
  );
}
/** 手工保存仍使用原话提炼，确认现有草案只发布该卡展示的确切版本。 */
export function POST(request: Request, ctx: Context): Promise<Response> {
  return shopEndpoint(
    /** 严格区分原话提交和草案决定，拒绝随确认请求改写标题、正文或目标。 */
    async (): Promise<Response> => {
      const { owner, shop } = await access(request, ctx);
      const data = create.safeParse(await readShopJson(request));
      if (!data.success) throw new ShopError(422, "请提供有效的笔记原话、来源消息或草案决定。");
      if ("proposalId" in data.data) return Response.json({ proposal: decideNoteProposal(owner, shop, data.data) });
      return Response.json({ note: await saveOperatingNote(owner, shop, data.data) });
    },
  );
}
/** 资料空间直接更正时沿用经营者填写的目标版本和更正原话。 */
export function PATCH(request: Request, ctx: Context): Promise<Response> {
  return shopEndpoint(
    /** 只有校验通过的本店原话才交给手工提炼入口。 */
    async (): Promise<Response> => {
      const { owner, shop } = await access(request, ctx);
      const data = edit.safeParse(await readShopJson(request));
      if (!data.success) throw new ShopError(422,"请重新读取笔记并填写更正内容。");
      return Response.json({ note: await saveOperatingNote(owner, shop, data.data) });
    },
  );
}
/** 仅改变本会话对未来明确标记原话的整理许可，关闭时同步清除待发布任务。 */
export function PUT(request: Request, ctx: Context): Promise<Response> {
  return shopEndpoint(
    /** 会话编号和开关均从经营者登录态提交，不允许工具代为开启。 */
    async (): Promise<Response> => {
      const { owner, shop } = await access(request, ctx);
      const data = settings.safeParse(await readShopJson(request));
      if (!data.success) throw new ShopError(422,"请选择要设置的会话。");
      return Response.json({ autoCapture: noteCapturePreference(owner, shop, data.data.sessionId, data.data.autoCapture) });
    },
  );
}
