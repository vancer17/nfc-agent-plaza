/** 切换账号、退出或登录失效时，仅清理本标签页内经营工作台的临时数据。 */
const terminalKey = "plaza:last-terminal";
const privatePrefixes = ["b1:", "b2:", "shop-edit:", "a2:cutout:merchant:"];

/** 顾客的访问进度、匿名创作以及本机非敏感分屏偏好独立保存。 */
export function clearWorkspaceStorage(): void {
  try {
    sessionStorage.removeItem(terminalKey);
    for (let index = sessionStorage.length - 1; index >= 0; index--) {
      const key = sessionStorage.key(index);
      if (key && privatePrefixes.some(/** 只匹配经营数据的固定前缀。 */ (prefix): boolean => key.startsWith(prefix))) {
        sessionStorage.removeItem(key);
      }
    }
  } catch { /* 浏览器拒绝访问存储时仍须继续退出并整页重新加载。 */ }
}

/**
 * 从非工作台页面重新进入时，当前标签页可能错过其他标签的换号消息。
 * 只记录非凭据的终端编号。若确实发生换号，要求页面销毁上一终端已载入的内存草稿。
 */
export function activateWorkspace(sessionId: string): boolean {
  try {
    const previous = sessionStorage.getItem(terminalKey);
    if (previous === sessionId) return false;
    clearWorkspaceStorage();
    sessionStorage.setItem(terminalKey, sessionId);
    return previous !== null;
  } catch {
    // 存储不可用时仍能正常访问服务端已授权内容，且无法持久恢复旧的页面数据。
    return false;
  }
}
