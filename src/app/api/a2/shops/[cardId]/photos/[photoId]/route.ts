/** 仅在对应点位提供商家为碰卡出片启用的照片。 */
import { readFile } from "node:fs/promises";
import { endpoint, A2Error } from "@/server/a2/http";
import { getA2ShopPhotoPath } from "@/server/shops/a2-photos";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export async function GET(request: Request, ctx: { params: Promise<{ cardId: string; photoId: string }> }) {
  return endpoint(async () => {
    const { cardId, photoId } = await ctx.params;
    const file = getA2ShopPhotoPath(cardId, photoId, new URL(request.url).searchParams.get("size") === "thumb");
    try { return new Response(new Uint8Array(await readFile(file)), { headers: { "Content-Type": "image/webp" } }); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new A2Error(404, "这张照片暂时无法读取。");
      throw error;
    }
  });
}
