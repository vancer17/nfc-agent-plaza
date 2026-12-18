/** 经营者编辑单家门店资料、评价内容和顾客入口。 */
import type { Metadata } from "next";
import { createHash } from "node:crypto";
import { StoreEditor } from "@/components/shops/store-editor";
import { requireWorkspacePath } from "@/server/workspace-page";

export const metadata: Metadata = { title: "门店配置 · AI 超市" };

/** 选择与 URL 对应的门店。 */
export default async function StoreEditorPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const { owner, account } = await requireWorkspacePath("/merchant/stores/" + encodeURIComponent(id), id);
  // 草稿属于当前经营者和门店。浏览器无需接触服务端的经营者标识。
  const scope = createHash("sha256").update(JSON.stringify(account ? [owner, account.userId, id] : [owner, id])).digest("hex");
  return <StoreEditor key={scope} id={id} draftKey={"shop-edit:v1:" + scope} />;
}
