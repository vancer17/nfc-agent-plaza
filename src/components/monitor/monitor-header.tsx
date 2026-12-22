/** 门店监控标题栏。仅显示服务端下发的经营范围，由会话层处理跨店鉴权和注销。 */
"use client";

import { Check, ChevronDown, Ellipsis, LogOut, MonitorOff, ScanLine, SquareStack, Store } from "lucide-react";
import type { TaskInfo } from "@/domain/calibration";
import { useContext, useEffect, useId, useRef, useState, type JSX } from "react";
import { MerchantPageHeader } from "@/components/merchant-dashboard/page-header";
import type { MonitorShop } from "./monitor-gate";
import { PreviewContext } from "./preview-activity";
import styles from "./monitor-header.module.css";

/** 关闭预览只影响本页。无选中机位时禁用单路操作，空墙时禁用全部关闭。 */
interface PreviewCommands {
  current?: { label: string; close: () => void; calibration?: TaskEntry };
  clear: () => void;
  canClear: boolean;
}

/** 进入标定只带任务和机位信息，实际操作范围交由任务端点复核。 */
export type InlineTask = Pick<TaskInfo, "task" | "channel" | "expiresAt">;
/** 只有工作台终端能传入页内标定入口。 */
interface TaskEntry {
  shop: string;
  channel: string;
  open: (task: InlineTask) => void;
}

/** 仅在打开操作菜单时核对当前机位的工程任务，菜单错误不影响正常观看。 */
function TaskLinks({ shop, channel, open, done }: TaskEntry & { done: () => void }): JSX.Element {
  const activity = useContext(PreviewContext);
  const [tasks, setTasks] = useState<TaskInfo[]>([]);
  useEffect(/** 只保留本次打开菜单期间的任务。 */ () => {
    const controller = new AbortController();
    /** 授权过期或未部署时不显示工程入口。 */
    async function load(): Promise<void> {
      try {
        const reply = await fetch("/api/monitor/calibration", {
          method: "POST", cache: "no-store", redirect: "error",
          headers: { "Content-Type": "application/json", ...activity?.headers },
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(4000)]),
          body: JSON.stringify({ op: "list", shop }),
        });
        if (!reply.ok) return;
        const { data }: { data: TaskInfo[] } = await reply.json();
        if (!controller.signal.aborted) setTasks(data.filter(
          /** 待移机复核使用独立任务地址。 */ (item): boolean => item.channel === channel && !item.maintenance,
        ));
      } catch { /* 工程功能不可用时保留原有预览操作。 */ }
    }
    void load();
    return /** 离开该机位时丢弃在途任务列表。 */ (): void => controller.abort();
  }, [shop, channel, activity]);
  return <>{tasks.map(/** 暂时收起监控墙，在当前工作台展示标定。 */ (item): JSX.Element =>
    <button key={item.task} type="button" onClick={/** 只打开服务器授予的任务。 */ (): void => {
      done();
      open({ task: item.task, channel, expiresAt: item.expiresAt });
    }}><ScanLine size={16} />{item.canEdit ? "打开标定任务" : "复核标定任务"}{tasks.length > 1 && " · " + item.task.slice(-6)}</button>)}</>;
}

/** 标题栏仅展示当前授权门店和适用的操作。 */
interface HeaderProps {
  shopId: string;
  shops: MonitorShop[];
  onSwitch: (id: string) => void;
  onLogout?: () => void;
}

/** 全屏时原生全屏元素之外的控件不可用，预览菜单改在视频墙内展示。 */
export function MonitorHeader({ preview, calibrating, ...header }: HeaderProps & { preview?: PreviewCommands; calibrating?: boolean }): JSX.Element {
  return <MerchantPageHeader title={calibrating ? "门店监控 / 客流标定" : "门店监控"}>
    <MonitorActions header={header} preview={preview} />
  </MerchantPageHeader>;
}

/** 复用标题栏和全屏菜单的键盘交互。全屏内只接受本页预览操作。 */
export function MonitorActions({
  header, preview,
}: { header?: HeaderProps; preview?: PreviewCommands }): JSX.Element {
  const shop = header?.shops.find(/** 只从经营者的门店列表取名。 */ (item): boolean => item.id === header.shopId);
  const onLogout = header?.onLogout;
  const [panel, setPanel] = useState<"shops" | "more" | null>(null);
  const actions = useRef<HTMLDivElement>(null);
  const switcher = useRef<HTMLButtonElement>(null);
  const more = useRef<HTMLButtonElement>(null);
  const confirm = useRef<HTMLDialogElement>(null);
  const menuId = useId();

  useEffect(
    /** 打开列表时支持外部点击、键盘离开及 Esc。先于视频墙接收 Esc，避免意外还原放大窗口。 */
    () => {
      if (!panel) return;
      /** 将焦点交给外层控件时不抢回焦点。 */
      function outside(event: Event): void {
        if (event.target instanceof Node && !actions.current?.contains(event.target)) setPanel(null);
      }
      /** Esc 关闭当前菜单，焦点回到对应入口。 */
      function escape(event: KeyboardEvent): void {
        if (event.key !== "Escape") return;
        event.stopPropagation();
        setPanel(null);
        (panel === "shops" ? switcher : more).current?.focus();
      }
      document.addEventListener("pointerdown", outside);
      document.addEventListener("focusin", outside);
      document.addEventListener("keydown", escape, true);
      /** 关闭菜单或卸载标题后移除临时监听。 */
      return (): void => {
        document.removeEventListener("pointerdown", outside);
        document.removeEventListener("focusin", outside);
        document.removeEventListener("keydown", escape, true);
      };
    },
    [panel],
  );

  /** 只执行用户明确选中的本页操作，收起后将焦点交还给菜单按钮。 */
  function choose(action: () => void): void {
    setPanel(null);
    more.current?.focus();
    action();
  }

  /** 独立演示配对只在用户明确确认后才注销。 */
  function askLogout(): void {
    confirm.current?.showModal();
  }

  return (
    <div ref={actions} className={styles.actions} data-wide={!header}>
      {header && (header.shops.length <= 1 ? (
        <span className={styles.name}><Store size={16} />{shop?.name}</span>
      ) : (
        <button type="button" className={styles.trigger} ref={switcher}
          aria-label="切换门店" aria-expanded={panel === "shops"} aria-controls={menuId + "-shops"}
          onClick={/** 点击同一入口时收起列表。 */ (): void => setPanel(panel === "shops" ? null : "shops")}>
          <Store size={16} /><span>{shop?.name}</span><ChevronDown size={16} />
        </button>
      ))}
      {header && panel === "shops" && (
        <div id={menuId + "-shops"} role="group" aria-label="选择门店" className={styles.menu}>
          {header.shops.map(
            /** 重新选择同一家店时保留当前组件树和媒体连接。 */
            ({ id, name }): JSX.Element => (
              <button type="button" key={id} aria-current={id === header.shopId}
                onClick={/** 只向父层传递列表中存在的标识。 */ (): void => {
                  setPanel(null);
                  if (id === header.shopId) switcher.current?.focus();
                  else header.onSwitch(id);
                }}>
                <Store size={16} /><span>{name}</span>{id === header.shopId && <Check size={16} />}
              </button>
            ),
          )}
        </div>
      )}
      {(preview || onLogout) && (
        <>
          <button type="button" className={styles.trigger} ref={more}
            aria-label="更多操作" aria-controls={menuId + "-more"} aria-expanded={panel === "more"}
            onClick={/** 只展示适用于当前会话的低频操作。 */ (): void => setPanel(panel === "more" ? null : "more")}>
            <Ellipsis size={18} />
          </button>
          {panel === "more" && (
            <div id={menuId + "-more"} role="group" aria-label="监控操作" className={styles.menu}>
              {preview && <>
                {preview.current?.calibration && <TaskLinks key={preview.current.calibration.shop + "/" + preview.current.calibration.channel}
                  {...preview.current.calibration} done={/** 切回视频墙后保留菜单焦点。 */ (): void => {
                    setPanel(null);
                    more.current?.focus();
                  }} />}
                <button type="button" disabled={!preview.current}
                  onClick={/** 空窗或撤权后不改动其他机位。 */ (): void => {
                    if (preview.current) choose(preview.current.close);
                  }}>
                  <MonitorOff size={16} />
                  <span>关闭当前预览{preview.current && "（" + preview.current.label + "）"}</span>
                </button>
                <button type="button" disabled={!preview.canClear}
                  onClick={/** 清空本页全部分屏和隐藏订阅，保留授权。 */ (): void => choose(preview.clear)}>
                  <SquareStack size={16} />关闭全部预览
                </button>
              </>}
              {onLogout && <button type="button" className={styles.end}
                onClick={/** 原生确认框支持 Esc 取消。 */ (): void => choose(askLogout)}>
                <LogOut size={16} />结束本浏览器监控授权
              </button>}
            </div>
          )}
          {onLogout && <dialog ref={confirm} className={styles.confirm} aria-labelledby={menuId + "-title"}
            onKeyDown={/** 由原生弹窗处理 Esc，避免同步改变视频墙焦点。 */ (event): void => {
              if (event.key === "Escape") event.stopPropagation();
            }}>
            <h2 id={menuId + "-title"}>结束本浏览器监控授权？</h2>
            <p>将关闭本浏览器中「{shop?.name}」的监控画面。再次查看时需要重新配对。</p>
            <footer>
              <button type="button" onClick={/** 取消时原生弹窗归还焦点。 */ (): void => confirm.current?.close()}>
                取消
              </button>
              <button type="button" className={styles.end}
                onClick={/** 只有明确确认才通知会话层立即清屏并注销。 */ (): void => {
                  confirm.current?.close();
                  onLogout();
                }}>确认结束</button>
            </footer>
          </dialog>}
        </>
      )}
    </div>
  );
}
