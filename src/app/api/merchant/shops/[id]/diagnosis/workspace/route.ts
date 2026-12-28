/** B1 经营资料。只按当前门店已保存的版本编号浏览、预览、下载和共享原件。 */
import { z } from "zod";
import { workspaceAttachmentLimit, workspaceFileLimit, workspaceScopes, type WorkspaceItem } from "@/domain/b1/workspace";
import { readShopJson, sameShopOrigin, shopEndpoint, shopIdentity, ShopError } from "@/server/shops/http";
import { downloadName } from "@/server/b1/report-files";
import { uploadedForm } from "@/server/b1/workbook";
import { previewWorkspace } from "@/server/b1/workspace-preview";
import {
  getWorkspaceAttachments, getWorkspaceItem, listWorkspace, saveWorkspaceUpload, shareWorkspaceItem, type WorkspaceContext,
} from "@/server/b1/workspace-store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** 门店路径由路由提取，账号归属在每个仓储入口重新检查。 */
type Context = { params: Promise<{ id: string }> };
const identity = z.strictObject({ sessionId: z.uuid().optional(), draftId: z.uuid().optional() });
const share = identity.extend({ action: z.literal("share"), id: z.uuid() });

/** 上传和目录浏览只接受当前会话或未认领草稿，不传递其他报告的间接权限。 */
function readContext(params: URLSearchParams | FormData): WorkspaceContext {
  return identity.parse({ sessionId: params.get("sessionId") ?? undefined, draftId: params.get("draftId") ?? undefined });
}

/** 读取本地目录、当前输入文件清单或单份原件。 */
export function GET(request: Request, context: Context): Promise<Response> {
  return shopEndpoint(
    /** 来源访问必须同时指明目标版本和共享成果，不能由来源授权反查目录。 */
    async (): Promise<Response> => {
      const { owner } = shopIdentity(request), { id: shop } = await context.params;
      const params = new URL(request.url).searchParams;
      const ctx = readContext(params);
      const id = params.get("id"), view = params.get("view");
      if (params.has("turnId") || (view && (id || view !== "input-files")) || (!id && params.has("via"))) {
        throw new ShopError(400, "请使用资料目录或具体版本编号。");
      }
      if (view === "input-files") {
        const requested = z.array(z.uuid()).min(1).max(workspaceAttachmentLimit).parse((params.get("ids") ?? "").split(","));
        const items: WorkspaceItem[] = [];
        for (const file of new Set(requested)) {
          try { items.push(getWorkspaceItem(owner, shop, ctx, file)); }
          catch (error) {
            if (!(error instanceof ShopError && error.status === 404)) throw error;
          }
        }
        return Response.json({ items });
      }
      if (id === null) {
        const scope = z.enum(["all", ...workspaceScopes]).parse(params.get("scope") ?? "all");
        return Response.json({ items: listWorkspace(owner, shop, ctx, scope, params.get("q") ?? "") });
      }
      if (!z.uuid().safeParse(id).success) throw new ShopError(400, "资料编号无效。");
      if (params.has("via")) ctx.via = z.uuid().parse(params.get("via"));
      const format = z.enum(["meta", "download", "preview"]).parse(params.get("format") ?? "meta");
      if (format === "meta") return Response.json({ item: getWorkspaceItem(owner, shop, ctx, id) });
      const { item, bytes, legacy } = getWorkspaceAttachments(owner, shop, ctx, [id])[0];
      if (format === "preview") return previewWorkspace(item, bytes, legacy);
      return new Response(new Uint8Array(bytes), { headers: { "Content-Type": item.mime, "Content-Disposition": downloadName(item.title),
        "Content-Security-Policy": "sandbox", "Referrer-Policy": "no-referrer" } });
    },
  );
}

/** 保存经营者上传的本地原件，重复提交沿用同一份版本。 */
export function POST(request: Request, context: Context): Promise<Response> {
  return shopEndpoint(
    /** 先限制上传总量，再校验原件类型和目标范围。 */
    async (): Promise<Response> => {
      sameShopOrigin(request);
      const { owner } = shopIdentity(request), { id: shop } = await context.params;
      const form = await uploadedForm(request, workspaceFileLimit + 65536), file = form.get("file");
      if (!(file instanceof File)) throw new ShopError(422, "请选择文件。");
      const scope = z.enum(workspaceScopes).parse(form.get("scope") ?? "session");
      const retain = z.literal("1").nullable().parse(form.get("retain")) === "1";
      const item = await saveWorkspaceUpload(owner, shop, readContext(form), file, scope, String(form.get("requestId") ?? ""), retain);
      return Response.json({ item }, { status: 201 });
    },
  );
}

/** 显式将已授权版本保存至门店，拒绝路径、间接来源授权及其他操作。 */
export function PATCH(request: Request, context: Context): Promise<Response> {
  return shopEndpoint(
    /** 修改前验证同源和当前登录身份。 */
    async (): Promise<Response> => {
      sameShopOrigin(request);
      const { owner } = shopIdentity(request), { id: shop } = await context.params;
      const body = share.parse(await readShopJson(request));
      return Response.json({ item: shareWorkspaceItem(owner, shop, body, body.id) });
    },
  );
}
