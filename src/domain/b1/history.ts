/** 商家工作台可读取的对话记录。原生提示、工具结果与运行凭据不进入此契约。 */
import type { NoteProposal } from "./operating-note";
import type { Supplement } from "./supplement";
import type { B1Period } from "./evidence";
import type { WorkbookReport } from "./workbook";
import type { ChatEvent, ChatReport, ChatSource, Clarification, EvidenceScope, FieldEvidence } from "./chat";

export type { FieldEvidence } from "./chat";

/** 单次刷新最多检查的会话数，避免 URL 和目录响应随历史记录总量增长。 */
export const titleBatchLimit = 40;

/** 会话的笔记整理状态。未提供自动整理能力时省略开关，任务状态单独控制刷新。 */
export interface NoteCaptureState {
  captureStatus: "running" | "idle";
  autoCapture?: boolean;
  captureNotice?: string;
}

/** 服务端可见的经营会话状态，不涉及单次执行租约。 */
export type HistoryStatus = "running" | "waiting" | "done" | "interrupted" | "expired";
/** 会话进度直接沿用实时事件中的公开字段。 */
export type ProgressEntry = Pick<Extract<ChatEvent, { type: "progress" }>, "kind" | "text">;
export interface HistoryItem {
  id: string;
  kind: "diagnosis" | "workbook";
  title: string;
  /** 首轮已成功，标题正在生成。未提供时无需为标题刷新。 */
  titlePending?: boolean;
  fileName?: string;
  period: B1Period;
  asOf: string;
  updatedAt: string;
  status: HistoryStatus;
  pinnedAt?: string;
  archivedAt?: string;
}
/** 已获授权的业务轮次，保留可展示的结果、追问和资料范围。 */
export interface HistoryExchange {
  recordedAt?: string;
  runId?: string;
  requestId?: string;
  evidenceScope?: EvidenceScope;
  sources?: ChatSource[];
  noteProposals?: NoteProposal[];
  supplement?: Supplement;
  report?: ChatReport | null;
  attachmentsOnly?: boolean;
  workspaceFileIds?: string[];
  fieldEvidence?: FieldEvidence[];
  question: string;
  answer: string;
  progress: ProgressEntry[];
  elapsedMs?: number;
  error?: string;
  errorCode?: string;
  clarification?: Clarification;
  responded?: boolean;
  turnId?: string;
  skipped?: boolean;
}
export interface HistoryDetail extends HistoryItem {
  turns: HistoryExchange[];
  workbook?: {fileName: string; question: string; report: WorkbookReport};
  notice?: string;
}

/** 首轮未完成、没有生成标题或模型不可用时，用首问的简短片段定位会话。 */
export function historyTitle(question: string): string {
  const line = Array.from(question.trim().split(/\r?\n/)[0] || "经营诊断");
  return line.length > 20 ? line.slice(0,19).join("") + "…" : line.join("");
}
