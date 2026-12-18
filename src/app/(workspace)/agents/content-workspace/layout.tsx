import { requireWorkspacePath } from "@/server/workspace-page";
import type { Metadata } from "next";
import type { ReactNode } from "react";

export const metadata: Metadata = { title: "C1 内容工作台 · AI 超市" };

/** 内容库与剪辑器均限有全店内容权限的经营者访问。 */
export default async function ContentWorkspaceLayout({children}: {children: ReactNode}) {
  await requireWorkspacePath("/agents/content-workspace");
  return children;
}
