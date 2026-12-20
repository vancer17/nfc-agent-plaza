/** 门店管理内的互联操作。仅在系统管理已启用时提供共享和接收快捷操作。 */
"use client";

import { ChevronRight, Network, Store } from "lucide-react";
import { useCallback, useEffect, useRef, useState, type JSX } from "react";
import { isEnabled, readiness, reason } from "@/domain/federation";
import { directoryQuery, getDirectoryFilters } from "@/components/shops/store-filters";
import { message, send } from "./client";
import { useLocalService } from "./navigation-sync";
import { Dialog } from "./dialog";
import type { PairIntent } from "./pairing";
import { Federation } from "./workspace";
import styles from "./federation.module.css";

/** 操作步骤互斥。未启用时只能读取开关。 */
type StoreIntent = PairIntent & ({ direction: "in" } | { direction: "out"; shopId: string });

/** 本机门店快捷操作的弹窗状态。 */
type Step = { kind: "choose" } | { kind: "checking" }
  | { kind: "blocked"; title: string; detail: string };

/** 门店页只关心当前可见目录和操作入口。 */
interface StoreLink {
  enabled: boolean;
  active: boolean;
  select: (remote: boolean) => void;
  add: () => void;
  share: (shopId: string) => void;
  panel: JSX.Element | null;
  overlay: JSX.Element | null;
  warning: JSX.Element | null;
}

/** 只在切换标签时保留原有门店筛选，邀请和申请永不进入地址栏。 */
function updateTab(remote: boolean): void {
  const query = new URLSearchParams(directoryQuery(getDirectoryFilters(location.search)));
  if (remote) query.set("tab", "federation");
  const path = "/merchant/stores" + (query.size ? "?" + query : "");
  if (location.pathname + location.search !== path) window.history.replaceState(null, "", path);
}

/** 门店页面复用工作台开关。普通店员及演示模式不发起任何互联请求。 */
export function useStoreLink(allowed: boolean, initialFederation: boolean, register: () => void): StoreLink {
  const service = useLocalService();
  const status = service?.status ?? null;
  const error = service?.error ?? "";
  const refresh = service?.refresh;
  const [remote, setRemote] = useState(initialFederation);
  const [step, setStep] = useState<Step | null>(null);
  const [intent, setIntent] = useState<PairIntent | null>(null);
  const [hint, setHint] = useState(false);
  const request = useRef<AbortController | null>(null);
  const enabled = allowed && isEnabled(status);
  const active = enabled && remote;
  const revision = enabled ? status?.revision : undefined;
  const [previous, setPrevious] = useState(revision);

  // 开关发生变化时先作废操作，再渲染新目录。未返回状态时保留旧书签定位。
  if (previous !== revision) {
    setPrevious(revision);
    setStep(null);
    setIntent(null);
    setHint(false);
  }
  if (allowed && remote && status && !enabled) {
    setRemote(false);
    setHint(true);
  }

  /** 变更、取消和重新核实都使在途的旧检查失效。 */
  const close = useCallback(/** 关闭时取消在途的来源检查。 */ (): void => {
    request.current?.abort();
    setStep(null);
  }, []);
  /** 离开互联标签立即销毁只读摘要和一次性邀请。 */
  const select = useCallback(/** 门店筛选始终保留。 */ (next: boolean): void => {
    setRemote(next);
    setIntent(null);
    setHint(false);
    updateTab(next);
  }, []);
  /** 接收表单只由用户打开。共享还须逐店核实入口。 */
  async function begin(action: StoreIntent): Promise<void> {
    if (!enabled) return;
    request.current?.abort();
    const controller = new AbortController();
    const { signal } = controller;
    request.current = controller;
    try {
      if (action.direction === "out") {
        setStep({ kind: "checking" });
        const check = await send({ op: "readiness", shopId: action.shopId }, readiness, signal);
        if (signal.aborted) return;
        if (!check.data.available) {
          setStep({ kind: "blocked", title: "暂无可共享入口",
            detail: "请先完成该门店的摄像头绑定、入口门线标定，并启用客流分析。其他门店的入口不能用于本店共享。" });
          return;
        }
      }
      setStep(null);
      select(true);
      setIntent(action);
    } catch (err) {
      if (signal.aborted) return;
      setStep({ kind: "blocked", title: "无法核实互联状态", detail: message(err) });
      void refresh?.();
    }
  }
  useEffect(/** 如启停、撤权或卸载，取消旧版本的来源检查。 */ () => {
    const current = request;
    return (): void => { current.current?.abort(); };
  }, [revision]);
  useEffect(/** 已关闭时移除历史中的互联标签，门店筛选继续有效。 */ () => {
    if (hint) updateTab(false);
  }, [hint]);
  useEffect(/** 恢复浏览器历史时不自动打开配对或发送邀请。 */ () => {
    if (!allowed) return;
    /** 重新核实当前标签。 */
    function restore(): void {
      close();
      setIntent(null);
      setRemote(new URLSearchParams(location.search).get("tab") === "federation");
      void refresh?.();
    }
    window.addEventListener("popstate", restore);
    /** 卸载后不再响应地址变化。 */
    return (): void => {
      window.removeEventListener("popstate", restore);
    };
  }, [allowed, close, refresh]);

  /** 本地登记从不依赖互联接口或风险确认。 */
  function local(): void { setStep(null); register(); }
  /** 服务端报告关闭时立即退出协作目录。 */
  function disabled(): void { close(); select(false); void refresh?.(); }
  const overlay = enabled && step ? <div className={styles.page + " " + styles.overlay}>
    {step.kind === "choose" && <Dialog title="添加门店" close={close}>
      <button type="button" className={styles.choice} onClick={local}>
        <span className={styles.icon}><Store size={22} /></span>
        <span><strong>注册本地门店</strong><small>在本机登记门店，配置应用、封面和顾客入口</small></span>
        <ChevronRight size={18} />
      </button>
      <button type="button" className={styles.choice}
        onClick={/** 从用户手势开始，不接受链接自动启用。 */ (): void => { void begin({ direction: "in" }); }}>
        <span className={styles.icon}><Network size={22} /></span>
        <span><strong>连接已有门店 <span className={styles.warning}>试验性</span></strong>
          <small>扫码或粘贴同一经营主体的邀请，只读查看进店次数</small></span>
        <ChevronRight size={18} />
      </button>
    </Dialog>}
    {step.kind === "checking" && <Dialog title="正在核实互联条件" close={close}><p role="status">正在检查本机配置…</p></Dialog>}
    {step.kind === "blocked" && <Dialog title={step.title} close={close}><p>{step.detail}</p>
      <button type="button" onClick={close}>知道了</button>
    </Dialog>}
  </div> : null;
  return {
    enabled, active, select, overlay,
    add: /** 演示模式只有本地登记。 */ (): void => enabled ? setStep({ kind: "choose" }) : register(),
    share: /** 逐店核实，不凭门店名或通道名称推断。 */ (shopId): void => { void begin({ direction: "out", shopId }); },
    panel: active ? <Federation intent={intent} onDismiss={/** 仅处理一次。 */ (): void => setIntent(null)} onDisabled={disabled} /> : null,
    warning: allowed && (remote || enabled || hint) && (error || status?.problem || hint) ? <div className={styles.page}>
      <p className={styles.note} role="status">{error || (status?.problem ? reason(status.problem) : "门店互联已关闭。请在「系统管理 → 服务管理」启用。")}
        {error && <button type="button" onClick={/** 不触发启用。 */ (): void => { void refresh?.(); }}>重试</button>}
      </p>
    </div> : null,
  };
}
