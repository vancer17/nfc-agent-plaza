/** B1 资料与报告下载共用的响应头，文件名只作为浏览器显示文字使用。 */

/** 按 UTF-8 扩展参数编码中文标题和保留字符，禁止文件名改变响应头结构。 */
export function downloadName(name: string): string {
  return "attachment; filename*=UTF-8''" + encodeURIComponent(name).replace(/['()*]/g,
    /** 补齐 URI 组件编码未转义的参数保留字符。 */
    (ch: string): string => "%" + ch.charCodeAt(0).toString(16).toUpperCase(),
  );
}
