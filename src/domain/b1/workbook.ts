/** 表格解析与历史分析结果共用的单元格值。 */
export type SheetCell = string | number | boolean | null;
/** 旧版独立分析已持久化的结果，仅用于历史回看。 */
export interface WorkbookReport {
  summary: string | null;
  columns: string[];
  rows: SheetCell[][];
  query: string;
  partial: boolean;
  inputRows: number;
}
