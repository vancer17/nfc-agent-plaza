/** 浏览器剪贴板工具。仅在用户主动点击时写入文本，不读取剪贴板。 */

/** 在本次点击中完成选区复制，保留接下来打开 App 所需的用户手势。 */
export function copySelection(value: string): boolean {
  if (!value.trim() || !document.execCommand) return false;
  const origin = document.activeElement;
  // 模态框会使外部节点不可交互，临时选区必须与触发按钮位于同一弹窗内。
  const parent = origin?.closest("dialog[open]") ?? document.querySelector("dialog[open]") ?? document.body;
  const field = document.createElement("textarea");
  field.value = value;
  field.readOnly = true;
  field.style.cssText = "position:fixed;top:0;left:0;opacity:0;pointer-events:none";
  parent.appendChild(field);
  try {
    field.focus({ preventScroll: true });
    field.select();
    return document.execCommand("copy");
  } catch {
    return false;
  } finally {
    field.remove();
    if (origin instanceof HTMLElement && origin.isConnected) origin.focus({ preventScroll: true });
  }
}

/** 常规复制优先使用 Clipboard API。复制并跳转时先尝试同步选区，避免切换应用后浏览器失去焦点。 */
export async function copyText(value: string, beforeLaunch = false): Promise<boolean> {
  if (!value.trim()) return false;
  if (beforeLaunch && copySelection(value)) return true;
  if (window.isSecureContext && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(value);
      return true;
    } catch { /* 剪贴板不可用时由调用方提供手动复制。 */ }
  }
  return !beforeLaunch && copySelection(value);
}
