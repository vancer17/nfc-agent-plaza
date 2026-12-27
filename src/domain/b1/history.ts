/** 商家工作台可读取的对话记录。原生提示、工具结果与运行凭据不进入此契约。 */
import type { B1Period } from "./evidence";
import type { WorkbookReport } from "./workbook";
import type { B1MapResult } from "./map-investigation";
import type { FieldPhotoEvidence } from "./field-photo";

import type { ReviewEvidence } from './reviews';

export type FieldEvidence = B1MapResult | FieldPhotoEvidence | ReviewEvidence;

export type HistoryStatus = "running" | "waiting" | "done" | "interrupted" | "expired" | "legacy";
export type ProgressKind = "tool" | "plan" | "stage";
export interface ProgressEntry {
  kind: ProgressKind;
  text: string;
  tool?: string;
}
export type ProgressItem = string | ProgressEntry;
export interface HistoryItem {
  id: string;
  kind: "diagnosis" | "workbook";
  title: string;
  fileName?: string;
  period: B1Period;
  asOf: string;
  updatedAt: string;
  status: HistoryStatus;
  pinnedAt?: string;
  archivedAt?: string;
  titlePending?: boolean;
}
export interface HistoryExchange {
  recordedAt?: string;
  runId?: string;
  requestId?: string;
  attachmentsOnly?: boolean;
  workspaceFileIds?: string[];
  fieldEvidence?: FieldEvidence[];
  question: string;
  answer: string;
  progress: ProgressItem[];
  elapsedMs?: number;
  error?: string;
  archiveWarning?: string;
  clarification?: {id?: string; questions: string[]; descriptions?: string[]; choices?: string[][]; multiSelect?: boolean[]; expiresAt?: string};
  responded?: boolean;
  turnId?: string;
  skipped?: boolean;
}
export interface HistoryDetail extends HistoryItem {
  turns: HistoryExchange[];
  workbook?: {fileName: string; question: string; report: WorkbookReport};
  notice?: string;
}
