/** 门店经营资料的用户可见元数据。每个 id 指向一个确定的内容版本。 */
export type WorkspaceKind = "upload" | "note" | "result" | "process";
export type WorkspaceScope = "session" | "shop";

export interface WorkspaceItem {
  id: string;
  title: string;
  kind: WorkspaceKind;
  scope: WorkspaceScope;
  mime: string;
  size: number;
  version: number;
  updatedAt: string;
  sessionId: string | null;
  turnId: string | null;
  sourcePath: string | null;
  sourceNoteId: string | null;
  sourceIds: string[];
  url: string;
  downloadUrl: string;
}

export const workspaceFileLimit = 16 * 1024 * 1024;
export const workspaceMimes: Readonly<Record<string, string>> = {
  ".csv":"text/csv", ".xlsx":"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".txt":"text/plain", ".md":"text/markdown", ".json":"application/json", ".pdf":"application/pdf",
  ".docx":"application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".png":"image/png", ".jpg":"image/jpeg", ".jpeg":"image/jpeg", ".webp":"image/webp",
};
export const workspaceAttachmentLimit = 8;
/** 图片或文件单独发送时供模型读取的默认提问。 */
export const attachmentOnlyPrompt="请查看本次所附资料。";
