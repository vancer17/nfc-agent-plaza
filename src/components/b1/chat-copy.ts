/** B1 推荐问题和会话标题的短时刷新。服务端负责生成，页面只跟进尚未就绪的文案。 */

/** 在本次页面范围内串行读取，首读由调用方决定。生成超时或通信失败时保留已有内容。 */
export function watchChatCopy(read: (signal: AbortSignal) => Promise<boolean>, immediate: boolean): () => void {
  const controller = new AbortController();
  const deadline = Date.now() + 50_000;
  let timer: number;
  let attempt = immediate ? 0 : 1;

  /** 首次等待一秒，随后逐步延长到五秒，避免滞后的响应与下一次请求交叠。 */
  async function poll(): Promise<void> {
    const remaining = deadline - Date.now();
    if (controller.signal.aborted || remaining <= 0) return;
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(Math.min(remaining, 5000))]);
    try {
      if (await read(signal) && !signal.aborted) schedule();
    } catch { /* 辅助文案不影响提问、续答和手动改名。 */ }
  }

  /** 完成前一请求后再安排下次检查。 */
  function schedule(): void {
    const wait = attempt < 4 ? attempt * 1000 : 5000;
    attempt++;
    if (Date.now() + wait < deadline) timer = window.setTimeout(poll, wait);
  }
  schedule();
  /** 切换会话或门店时一并取消计时器和未返回的请求。 */
  return (): void => {
    controller.abort();
    window.clearTimeout(timer);
  };
}
