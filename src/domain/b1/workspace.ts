/** 门店经营资料的用户可见元数据。每个 id 指向一个确定的内容版本。 */
export const workspaceKinds = [
  /** 经营者上传的原件。 */
  "upload",
  /** 发布的经营笔记。 */
  "note",
  /** 已归档成果。 */
  "result",
  /** 分析过程资料。 */
  "process",
] as const;
/** 目录搜索与上传记录共用的资料类别。 */
export type WorkspaceKind = typeof workspaceKinds[number];
/** 资料的可见范围，当前会话私有或同一门店共享。 */
export const workspaceScopes = [
  /** 仅当前会话。 */
  "session",
  /** 门店范围内可见。 */
  "shop",
] as const;
/** 由可见范围清单导出工作区授权类型。 */
export type WorkspaceScope = typeof workspaceScopes[number];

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
  sourceNoteId: string | null;
  sourceIds: string[];
  url: string;
  downloadUrl: string;
}

export const workspaceFileLimit = 16 * 1024 * 1024;
export const workspaceMimes: Readonly<Record<string, string>> = {
  ".csv":"text/csv", ".xlsx":"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".txt":"text/plain", ".md":"text/markdown", ".json":"application/json", ".pdf":"application/pdf",
  /** 旧版 Office 原件只在隔离环境中转换。 */
  ".doc":"application/msword", ".xls":"application/vnd.ms-excel", ".ppt":"application/vnd.ms-powerpoint",
  /** 按演示文稿的关系表恢复显示顺序。 */
  ".pptx":"application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".docx":"application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".png":"image/png", ".jpg":"image/jpeg", ".jpeg":"image/jpeg", ".webp":"image/webp",
};
/** 统一资料空间、统计工具和评价样本入口的表格识别。 */
export function isWorkspaceTable(mime: string): boolean {
  return mime === workspaceMimes[".csv"] || mime === workspaceMimes[".xlsx"] || mime === workspaceMimes[".xls"];
}
export const workspaceAttachmentLimit = 8;
/** 图片或文件单独发送时供模型读取的默认提问。 */
export const attachmentOnlyPrompt="请查看本次所附资料。";
