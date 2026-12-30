/** 只读展示原门店会话中已保存的单表分析结果。 */
import type { ReactElement } from "react";
import type { SheetCell, WorkbookReport } from "@/domain/b1/workbook";
import styles from "./workbook.module.css";

/** 历史工作簿保留已交付的内容和截断说明，无需原文件或重新调用模型。 */
export function WorkbookResult({ fileName, report }: { fileName: string; report: WorkbookReport }): ReactElement {
  return <section aria-label="报表分析结果" className={styles.result}>
    <h3>分析结果</h3>
    {report.summary && <p className={styles.interpretation}>{report.summary}</p>}
    <p>{fileName} · 共 {report.inputRows} 行{report.partial ? " · 当前显示部分结果" : ""}</p>
    {report.rows.length ? <div className={styles.scroll}><table>
      <thead><tr>{report.columns.map(
        /** 按原始查询的列序展示表头。 */
        (column: string, index: number): ReactElement => <th scope="col" key={index}>{column}</th>,
      )}</tr></thead>
      <tbody>{report.rows.map(
        /** 每一行只展示已保存的值，不重算。 */
        (row: SheetCell[], index: number): ReactElement => <tr key={index}>{row.map(
          /** 空单元格和真实零值分别展示。 */
          (cell: SheetCell, column: number): ReactElement => <td key={column}>{cell == null ? "—" : String(cell)}</td>,
        )}</tr>,
      )}</tbody>
    </table></div> : <p>没有与问题匹配的记录。</p>}
  </section>;
}
