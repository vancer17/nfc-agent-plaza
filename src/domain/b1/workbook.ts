/** 单次工作表分析交付给经营者的结果，表头与数值来自实际查询。 */
export type SheetCell = string | number | boolean | null;
export interface WorkbookReport {
  summary: string | null;
  columns: string[];
  rows: SheetCell[][];
  query: string;
  partial: boolean;
  inputRows: number;
}
