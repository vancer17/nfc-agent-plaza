/** 经营者编辑单家门店资料、评价内容和顾客入口。 */
import type { Metadata } from "next";
import { createHash } from "node:crypto";
import { headers } from "next/headers";
import { StoreEditor } from "@/components/shops/store-editor";
import { requireWorkspace } from "@/server/auth/page";

export const metadata: Metadata = { title: "门店配置 · AI 超市" };

/** 选择与 URL 对应的门店。 */
export default async function StoreEditorPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const { owner } = requireWorkspace(await headers(), "/merchant/stores/" + encodeURIComponent(id));
  // 草稿属于当前经营者和门店。浏览器无需接触服务端的经营者标识。
  const scope = createHash("sha256").update(JSON.stringify([owner, id])).digest("hex");
  return <StoreEditor key={scope} id={id} draftKey={"shop-edit:v1:" + scope} />;
}
