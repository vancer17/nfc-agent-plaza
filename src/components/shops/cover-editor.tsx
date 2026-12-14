/** 注册和相册共用的取景器。编辑仅改变本地参数，应用后再随门店资料保存。 */
"use client";

import { useEffect, useId, useRef, useState } from "react";
import { ChevronRight, Crop, Maximize, Monitor, RotateCcw, Smartphone, X } from "lucide-react";
import type { CoverView } from "@/domain/shops";
import { CoverFrame, type CoverCrop, type ImageSize } from "./cover-frame";
import home from "./storefront.module.css";
import styles from "./cover-editor.module.css";

interface EditorProps {
  src: string;
  view?: CoverView;
  photoCount: number;
  hasPin?: boolean;
  disabled?: boolean;
  onApply: (next: CoverView) => void;
}

const centered: CoverCrop = { fit: "cover", zoom: 1, x: .5, y: .5 };

export function CoverEditor(props: EditorProps) {
  const [open, setOpen] = useState(false);
  return <>
    <button type="button" className={styles.launch} aria-haspopup="dialog" disabled={props.disabled} onClick={() => setOpen(true)}>
      <Crop size={16} aria-hidden="true" />调整封面取景
    </button>
    {open && <CoverDialog {...props} onDismiss={() => setOpen(false)} />}
  </>;
}

function CoverDialog({ src, view, hasPin, photoCount, onApply, onDismiss }: EditorProps & { onDismiss: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const area = useRef<HTMLDivElement>(null);
  const title = useId();
  const [width, setWidth] = useState(390);
  const [available, setAvailable] = useState(0);
  const [image, setImage] = useState<ImageSize>();
  const [failed, setFailed] = useState(false);
  const [filling, setFilling] = useState(view?.fit === "cover");
  const [crop, setCrop] = useState(view?.fit === "cover" ? view : centered);
  const [preview, setPreview] = useState(false);
  const draft: CoverView = filling ? crop : { fit: "contain" };
  const scale = available ? Math.min(available / width, 1) : 1;
  const height = width * 9 / 16;
  const factor = image ? (filling ? Math.max(width / image.width, height / image.height) * crop.zoom
    : Math.min(width / image.width, height / image.height)) : 0;
  const percent = image && filling ? Math.round(100 * width * height / (image.width * image.height * factor ** 2)) : 100;

  useEffect(() => {
    const node = dialog.current;
    node?.showModal();
    const observer = new ResizeObserver(([entry]) => setAvailable(entry.contentRect.width));
    if (area.current) observer.observe(area.current);
    return () => { observer.disconnect(); node?.close(); };
  }, []);

  function dismiss() {
    dialog.current?.close();
    onDismiss();
  }

  return <dialog className={styles.dialog} ref={dialog} aria-labelledby={title}
    onCancel={event => { event.preventDefault(); event.stopPropagation(); dismiss(); }}
    onClose={event => event.stopPropagation()}
    onClick={event => { if (event.target === event.currentTarget) dismiss(); }}>
    <div className={styles.sheet}>
      <header className={styles.head}>
        <h2 id={title}>封面取景</h2>
        <button type="button" aria-label="关闭取景" onClick={dismiss}><X size={19} /></button>
      </header>
      <div className={styles.body}>
        <div className={styles.row}>
          <div className={styles.tabs} role="group" aria-label="预览尺寸">
            <button type="button" aria-pressed={width === 390} onClick={() => setWidth(390)}><Smartphone size={16} />手机</button>
            <button type="button" aria-pressed={width === 640} onClick={() => setWidth(640)}><Monitor size={16} />电脑</button>
          </div>
          <small>{width} px · 16∶9</small>
        </div>
        <div ref={area} className={styles.area}>
          <div className={styles.window} style={{ width }}>
            <div className={styles.stage} style={{ width, transform: `scale(${scale})` }}>
              <CoverFrame src={src} alt="门店封面取景" view={draft} onSize={setImage} onError={() => setFailed(true)}
                onCrop={filling && !preview ? setCrop : undefined} />
              <div className={home.mediaTabs} aria-hidden="true" style={{ pointerEvents: "none" }}>
                <span aria-pressed="true">封面</span>
                {hasPin && <span>地图</span>}
                <span>相册 {photoCount}<ChevronRight size={13} aria-hidden="true" /></span>
              </div>
            </div>
          </div>
        </div>
        <div className={styles.tabs} role="group" aria-label="显示方式">
          <button type="button" aria-pressed={!filling} onClick={() => { setFilling(false); setPreview(false); }}>
            <Maximize size={16} />完整展示
          </button>
          <button type="button" aria-pressed={filling} onClick={() => { setFilling(true); setPreview(false); }}>
            <Crop size={16} />铺满裁剪
          </button>
        </div>
        {filling && <div>
          <label className={styles.row}>
            <span>等比缩放</span>
            <input aria-label="等比缩放" type="range" min="1" max="3" step=".01" value={crop.zoom}
              onChange={event => { setCrop({ ...crop, zoom: Number(event.target.value) }); setPreview(false); }} />
            <span>{crop.zoom.toFixed(2)} ×</span>
          </label>
          <div className={styles.row}>
            <button type="button" onClick={() => { setCrop({ ...crop, x: .5, y: .5 }); setPreview(false); }}>重新居中</button>
            <button type="button" onClick={() => setPreview(!preview)}>{preview ? "继续调整" : "预览取景"}</button>
          </div>
        </div>}
        <div className={styles.hint}>
          {failed ? <p role="alert">照片无法加载，请重新选择照片。</p> : <>
            <p>{filling ? (preview ? "已隐藏辅助线。" : "拖动照片或用方向键移动主体。") + `保留约 ${percent}% 的画面。`
              : "保留整张照片，用柔化背景填充余白。"}</p>
            <p>请避开左下方按钮。取景仅用于封面，保留相册中的完整照片。</p>
            {image && factor > Math.min(1, 1280 / Math.max(image.width, image.height)) &&
              <p className={styles.warning} role="status">当前取景可能不够清晰。建议使用更清晰的照片或减少放大。</p>}
          </>}
        </div>
      </div>
      <footer className={styles.foot}>
        <button type="button" onClick={() => { setFilling(false); setCrop(centered); setPreview(false); }}>
          <RotateCcw size={15} />重置
        </button>
        <button type="button" className="b-button-secondary" onClick={dismiss}>取消</button>
        <button type="button" className="b-button-primary" disabled={!image || failed}
          onClick={() => { onApply(draft); dismiss(); }}>应用取景</button>
      </footer>
    </div>
  </dialog>;
}
