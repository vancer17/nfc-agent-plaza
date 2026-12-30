/** 商家在当前表单上试用接待。页面不挂载访问统计，预览入口由服务端核验门店权限。 */
"use client";

import type { ReactElement } from "react";
import { XiaoheCall } from "@/components/a5/call/xiaohe-call";
import { useModal } from "@/components/merchant-shell/use-modal";
import type { A5Profile } from "@/domain/a5/types";
import styles from "./manager.module.css";

/** 快照保持到本次通话结束，退出后恢复商家编辑位置。 */
export function PreviewCall({ shopId, shopName, pointId, pointLabel, profile, close }: {
  shopId: string; shopName: string; pointId: string; pointLabel?: string; profile: A5Profile; close: () => void;
}): ReactElement {
  const dialog = useModal();
  return <dialog ref={dialog} aria-label="预览小禾接待" className={styles.preview}
    onCancel={/** 关闭同时释放通话资源。 */ event => { event.preventDefault(); close(); }}>
    <XiaoheCall entry={{ preview: { shopId, pointId, profile } }} shopName={shopName}
      pointLabel={pointLabel} onExit={close} />
  </dialog>;
}
