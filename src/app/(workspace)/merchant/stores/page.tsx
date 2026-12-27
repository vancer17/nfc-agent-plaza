import { headers } from "next/headers";
import { requireWorkspace } from "@/server/auth/page";
/** 经营工作台的门店登记和管理列表。 */
import type { Metadata } from "next";
import { StoreDirectory } from "@/components/shops/store-directory";

export const metadata: Metadata = { title: "门店管理 · AI 超市" };

/** 展示经营者可管理的门店。 */
export default async function StoreDirectoryPage() {
  requireWorkspace(await headers(), "/merchant/stores");
  return <StoreDirectory />;
}
