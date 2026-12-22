/** 门店管理的共享标签与门店行预检。管理员始终可进入设置，只有本机启用后才能发起配对。 */
"use client";

import Link from "next/link";
import { useCallback, useEffect, useRef, useState, type JSX } from "react";
import { isEnabled, shopReadiness } from "@/domain/federation";
import { directoryQuery, getDirectoryFilters } from "@/components/shops/store-filters";
import { MERCHANT_ROUTES } from "@/components/merchant-shell/navigation-items";
import { message, send } from "./client";
import { useLocalService } from "./navigation-sync";
import { Dialog } from "./dialog";
import type { PairIntent } from "./pairing";
import { Federation } from "./workspace";
import styles from "./federation.module.css";

/** 预检失败时只允许进入服务端确认有权限的本地门店监控。 */
type Step = { kind: "checking" } | { kind: "blocked"; title: string; detail: string; monitorShop?: string };

/** 标签选择和设置入口独立于节点状态，门店行按实时启用状态决定是否可操作。 */
interface StoreLink {
  enabled: boolean;
  active: boolean;
  select: (remote: boolean) => void;
  share: (shopId: string) => Promise<void>;
  panel: JSX.Element | null;
  overlay: JSX.Element | null;
}

/** 标签来回切换时保留本地目录筛选，邀请、口令与配对意图不写入地址栏。 */
function updateTab(remote: boolean): void {
  const query = new URLSearchParams(directoryQuery(getDirectoryFilters(location.search)));
  if (remote) query.set("tab", "federation");
  const path = MERCHANT_ROUTES.STORES + (query.size ? "?" + query : "");
  if (location.pathname + location.search !== path) window.history.replaceState(null, "", path);
}

/** 正式管理员可从任意门店行发起预检。未登记门店的总部也能从共享标签接收邀请。 */
export function useStoreLink(allowed: boolean, initialFederation: boolean): StoreLink {
  const service = useLocalService();
  const status = service?.status ?? null;
  const refresh = service?.refresh;
  const [remote, setRemote] = useState(initialFederation);
  const [step, setStep] = useState<Step | null>(null);
  const [intent, setIntent] = useState<PairIntent | null>(null);
  const request = useRef<AbortController | null>(null);
  const enabled = allowed && isEnabled(status);
  const active = allowed && remote;
  const revision = enabled ? status?.revision : undefined;
  const [previous, setPrevious] = useState(revision);

  // 启停、撤权或暂时无法核实时销毁原意图，保留设置所在标签。
  if (previous !== revision) {
    setPrevious(revision);
    setStep(null);
    setIntent(null);
  }

  /** 关闭预检或改变栏目时让旧请求立即失效。 */
  const close = useCallback(/** 中止在途请求并退出提示。 */ (): void => {
    request.current?.abort();
    setStep(null);
  }, []);
  /** 只有主动选择才更新浏览器历史，不根据开关状态改写标签。 */
  function select(next: boolean): void {
    if (!allowed) return;
    close();
    setRemote(next);
    setIntent(null);
    updateTab(next);
  }
  /** 从当前行检查已授权门线。预检通过也只打开表单，不自动签发邀请。 */
  async function share(shopId: string): Promise<void> {
    if (!enabled || active) return;
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setStep({ kind: "checking" });
    try {
      const { data } = await send({ op: "readiness", shopId }, shopReadiness, controller.signal);
      if (controller.signal.aborted) return;
      if (!data.available) {
        setStep({ kind: "blocked", title: "暂无可共享入口", monitorShop: data.monitor ? shopId : undefined,
          detail: data.monitor ? "请检查本店的入口门线标定和客流分析开关。" :
            "请联系安装人员核对本店的摄像头绑定、入口门线标定和客流分析开关。" });
        return;
      }
      select(true);
      setIntent({ direction: "out", shopId });
    } catch (err) {
      if (controller.signal.aborted) return;
      setStep({ kind: "blocked", title: "无法核实互联状态", detail: message(err) });
      void refresh?.();
    }
  }
  useEffect(/** 切换开关版本或离开时取消旧操作。 */ () => {
    const current = request;
    return (): void => { current.current?.abort(); };
  }, [revision]);
  useEffect(/** 恢复书签时仅恢复标签，不恢复邀请或申请。 */ () => {
    if (!allowed) return;
    /** 浏览器前进后退后重新核对本机启用状态。 */
    function restore(): void {
      close();
      setIntent(null);
      const tabs = new URLSearchParams(location.search).getAll("tab");
      setRemote(tabs.length === 1 && tabs[0] === "federation");
      void refresh?.();
    }
    window.addEventListener("popstate", restore);
    return (): void => { window.removeEventListener("popstate", restore); };
  }, [allowed, close, refresh]);

  const overlay = enabled && step ? <div className={styles.page + " " + styles.overlay}>
    {step.kind === "checking" ? <Dialog title="正在核实互联条件" close={close}><p role="status">正在检查本机配置…</p></Dialog>
      : <Dialog title={step.title} close={close}>
        <p>{step.detail}</p>
        <div className={styles.row}>
          {step.monitorShop && <Link prefetch={false} className={styles.primary}
            href={MERCHANT_ROUTES.MONITOR + "?" + new URLSearchParams({ shop: step.monitorShop })}>检查监控设备</Link>}
          <button type="button" onClick={close}>知道了</button>
        </div>
      </Dialog>}
  </div> : null;
  return {
    enabled, active, select, share, overlay,
    panel: active ? <Federation intent={intent} onDismiss={/** 意图仅处理一次。 */ (): void => setIntent(null)} /> : null,
  };
}
