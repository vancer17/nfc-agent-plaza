/** 标定退出确认。浏览器历史仅存临时视图标识，任何草稿和定格均不交给导航系统。 */
import { useEffect, useEffectEvent, useId, useImperativeHandle, useRef, useState, type Ref, type JSX } from "react";
import { useRouter } from "next/navigation";
import styles from "./editor.module.css";

/** 供外部的切店入口申请离开，任务失效或撤权可直接卸载，不受本地提示阻挡。 */
export interface CalibrationHandle {
  requestLeave: (leave: () => void) => void;
}

/** 离开保护使用当前会话的条件保存，不能自行创建写入请求。 */
interface ExitOptions {
  ref?: Ref<CalibrationHandle>;
  dirty: boolean;
  busy: boolean;
  error: string;
  save?: () => Promise<boolean>;
  onExit?: () => void;
}

/** 原生对话框隔离键盘与点击，保存失败时保留未离开的草稿并提示原因。 */
function ExitDialog({ busy, error, save, discard, cancel }: Pick<ExitOptions, "busy" | "error" | "save"> & {
  discard: () => void; cancel: () => void;
}): JSX.Element {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(/** 限制焦点在三个明确动作中，任务卸载时释放。 */ (): (() => void) => {
    const element = dialog.current!;
    element.showModal();
    return /** 退出或撤权后清除对话框。 */ (): void => element.close();
  }, []);
  return <dialog ref={dialog} className={styles.dialog} aria-label="尚未保存修改"
    onCancel={/** Esc 仅恢复编辑。 */ (event): void => { event.preventDefault(); if (!busy) cancel(); }}>
    <div className={styles.confirmExit}>
      <h2>尚未保存修改</h2>
      <p>保存后可以再次打开此任务继续标定。放弃修改会丢失本次未保存的内容。</p>
      {!!error && <p role="alert">{error}</p>}
      <button type="button" className={styles.primary} disabled={busy || !save}
        onClick={/** 等待同一任务的写入确认。 */ async (): Promise<void> => {
          if (save && await save()) discard();
        }}>保存后离开</button>
      <div className={styles.row}>
        <button type="button" className={styles.delete} disabled={busy} onClick={discard}>放弃修改</button>
        <button type="button" disabled={busy} onClick={cancel}>继续编辑</button>
      </div>
    </div>
  </dialog>;
}

/** 多种退出入口共用一个确认框。页内模式用一个同地址历史项接住后退，独立页保留原生离开提醒。 */
export function useExit({ ref, onExit, dirty, busy, error, save }: ExitOptions): {
  requestLeave: CalibrationHandle["requestLeave"]; dialog: JSX.Element | null;
} {
  const router = useRouter();
  const id = useId();
  const [intent, setIntent] = useState<{ leave: () => void } | null>(null);
  const embedded = !!onExit;
  const leaving = useRef(false);

  /** 显式返回和预览弹出临时历史项。切店和栏目导航直接替换这个历史项，避免回退与路由切换竞态。 */
  function leavePage(leave: () => void, replace: boolean): void {
    leaving.current = true;
    if (embedded && !replace && history.state?.calibrationView === id) history.back();
    leave();
  }
  /** 由操作者确认的导航可暂存到内存，不重放过期写入请求。 */
  function requestLeave(leave: () => void, replace = false): void {
    /** 提示期间只保留一个待执行的离开动作。 */
    function confirm(): void { leavePage(leave, replace); }
    if (dirty) setIntent({ leave: confirm });
    else confirm();
  }
  useImperativeHandle(ref, /** 切店与点击返回使用同一套提示。 */ (): CalibrationHandle => ({
    /** 外层切店时会替换当前 URL。 */
    requestLeave: (leave): void => requestLeave(leave, true),
  }));

  const back = useEffectEvent(/** 脏稿时恢复同地址的返回入口，再让用户决定是否离开。 */ (): void => {
    if (leaving.current || !onExit || history.state?.calibrationView === id) return;
    if (dirty) history.pushState({ ...history.state, calibrationView: id }, "");
    requestLeave(onExit);
  });
  useEffect(/** 浏览器后退只关闭内嵌视图；不在地址或历史中写任务编号。 */ (): (() => void) | undefined => {
    if (!embedded) return;
    const url = location.href;
    if (history.state?.calibrationView !== id) history.pushState({ ...history.state, calibrationView: id }, "");
    /** 其他页面已离开当前作用域，不能借导航恢复任务。 */
    function pop(): void { if (location.href === url) back(); }
    window.addEventListener("popstate", pop);
    return /** 不守卫撤权或卸载后的页面。 */ (): void => window.removeEventListener("popstate", pop);
  }, [embedded, id]);

  const navigate = useEffectEvent(/** 工作台内同标签导航复用确认逻辑。 */ (href: string): void => {
    if (onExit && new URL(href, location.href).pathname === location.pathname) requestLeave(onExit);
    else requestLeave(/** 保留编辑器下方原监控墙的历史项。 */ (): void => router.replace(href), true);
  });
  useEffect(/** 标签页关闭用浏览器确认，站内链接在 Next.js 处理前拦截。 */ (): (() => void) | undefined => {
    if (!dirty && !embedded) return;
    /** 跨文档导航遵循浏览器自带的离开提示。 */
    function warn(event: BeforeUnloadEvent): void {
      if (dirty && !leaving.current) { event.preventDefault(); event.returnValue = true; }
    }
    /** 仅拦截本页导航，保留修饰键、新窗口、下载和外链的原始行为。 */
    function guard(event: MouseEvent): void {
      if (!embedded || event.defaultPrevented || event.button !== 0 || event.ctrlKey || event.shiftKey ||
        event.metaKey || event.altKey || !(event.target instanceof Element)) return;
      const link = event.target.closest<HTMLAnchorElement>("a[href]");
      if (!link || link.hasAttribute("download") || (link.target && link.target !== "_self") ||
          link.origin !== location.origin) return;
      event.preventDefault();
      event.stopPropagation();
      navigate(link.href);
    }
    window.addEventListener("beforeunload", warn);
    document.addEventListener("click", guard, true);
    return /** 保存、页面退出或撤权后不再阻挡导航。 */ (): void => {
      window.removeEventListener("beforeunload", warn);
      document.removeEventListener("click", guard, true);
    };
  }, [dirty, embedded]);

  return { requestLeave, dialog: intent && <ExitDialog busy={busy} error={error} save={save}
    discard={/** 明确选择后只执行当前挂起的一个动作。 */ (): void => { setIntent(null); intent.leave(); }}
    cancel={/** 取消时不改变几何、焦点或输入值。 */ (): void => setIntent(null)} /> };
}
