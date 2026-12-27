/** 注册、门店相册、项目照片共用取景器。只修改显示参数，完整照片仍可浏览。 */
"use client";

import { useId, useState, type ChangeEvent, type ReactElement } from "react";
import { Crop, Maximize, X } from "lucide-react";
import type { CoverView } from "@/domain/shops";
import { CoverFrame, type CoverCrop } from "./cover-frame";
import { useStorefrontDialog } from "./storefront-dialog";
import { StorefrontMediaTools } from "./storefront-hero";
import styles from "./cover-editor.module.css";

/** 注册入口由按钮启动，相册可以直接打开取景器。 */
interface EditorProps {
  src: string;
  view?: CoverView;
  photoCount: number;
  hasPin?: boolean;
  disabled?: boolean;
  kind?: "store" | "item";
  autoOpen?: boolean;
  onApply: (next: CoverView) => void;
  onDismiss?: () => void;
}

const centered: CoverCrop = { fit: "cover", zoom: 1, x: .5, y: .5 };

/** 每次打开重新创建局部草稿，取消后恢复上次应用的取景。 */
export function CoverEditor(props: EditorProps): ReactElement {
  const [open, setOpen] = useState(Boolean(props.autoOpen));

  /** 通知宿主关闭本次取景。 */
  function close(): void {
    setOpen(false);
    props.onDismiss?.();
  }

  return <>
    {!props.autoOpen && <button type="button" className={styles.launch} aria-haspopup="dialog" disabled={props.disabled}
      onClick={/** 从当前图片进入取景。 */ (): void => setOpen(true)}>
      <Crop size={16} aria-hidden="true" />调整{props.kind === "item" ? "主图" : "封面"}取景
    </button>}
    {open && <CoverDialog {...props} onDismiss={close} />}
  </>;
}

/** 使用顾客端画幅和实际交互控件的占位，缩放与移动均可撤销。 */
function CoverDialog({
  src, view, kind, hasPin, photoCount, onApply, onDismiss,
}: EditorProps & { onDismiss: () => void }): ReactElement {
  const { dialogProps, dismiss } = useStorefrontDialog(onDismiss, false);
  const title = useId();
  const item = kind === "item";
  const [status, setStatus] = useState<"loading" | "ready" | "failed">("loading");
  const [filling, setFilling] = useState(view?.fit === "cover");
  const [crop, setCrop] = useState(view?.fit === "cover" ? view : centered);

  /** 在确认后仅向上层草稿写入当前选择的显示方式。 */
  function apply(): void {
    if (status !== "ready") return;
    onApply(filling ? crop : { fit: "contain" });
    dismiss();
  }

  return <dialog {...dialogProps} className={styles.dialog} aria-labelledby={title}>
    <div className={styles.sheet}>
      <header className={styles.head}>
        <h2 id={title}>{item ? "主图取景" : "封面取景"}</h2>
        <button type="button" aria-label="关闭取景" onClick={dismiss}><X size={19} /></button>
      </header>
      <div className={styles.body}>
        <div className={styles.stage} data-item={item}>
          <CoverFrame src={src} alt={item ? "项目主图取景" : "门店封面取景"} view={filling ? crop : { fit: "contain" }}
            cropLabel={item ? "主图" : "封面"} onCrop={filling ? setCrop : undefined}
            onSize={/** 加载成功后允许提交。 */ (): void => setStatus("ready")}
            onError={/** 防止提交不可用的图片。 */ (): void => setStatus("failed")} />
          {!item && <StorefrontMediaTools hasPin={Boolean(hasPin)} photoCount={photoCount} />}
        </div>
        {status === "failed" ? <p role="alert" className={styles.warning}>照片无法加载，请重新选择照片。</p> : <>
          <div className={styles.tabs} role="group" aria-label="显示方式">
            <button type="button" aria-pressed={!filling} onClick={/** 还原完整照片。 */ (): void => setFilling(false)}>
              <Maximize size={16} />完整展示
            </button>
            <button type="button" aria-pressed={filling} onClick={/** 恢复上次的取景。 */ (): void => setFilling(true)}>
              <Crop size={16} />铺满裁剪
            </button>
          </div>
          {filling && <label className={styles.row}>
            缩放
            <input aria-label="等比缩放" type="range" min="1" max="3" step=".01" value={crop.zoom}
              onChange={/** 等比缩放并保留主体位置。 */ (event: ChangeEvent<HTMLInputElement>): void =>
                setCrop({ ...crop, zoom: Number(event.target.value) })} />
            <span>{crop.zoom.toFixed(2)} ×</span>
          </label>}
        </>}
      </div>
      <footer className={styles.foot}>
        <button type="button" className="b-button-secondary" onClick={dismiss}>取消</button>
        <button type="button" className="b-button-primary" disabled={status !== "ready"} onClick={apply}>确定</button>
      </footer>
    </div>
  </dialog>;
}
