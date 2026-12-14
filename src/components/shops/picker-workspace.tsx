/** 门店地图与会话共用选点弹窗。地图组件负责检索与选点，布局负责浏览、搜索和切换城市。 */
"use client";

import { useEffect, useId, useRef, useState, type ReactNode, type RefObject } from "react";
import { ArrowLeft, ChevronDown, Crosshair, MapPin, Minus, Plus, X } from "lucide-react";
import styles from "./picker-workspace.module.css";

export interface PickerWorkspaceProps {
  dialogRef: RefObject<HTMLDialogElement | null>;
  onClose(): void;
  shopName: string;
  cityLabel: string;
  onCityChange(text: string): void;
  map: ReactNode;
  search: ReactNode;
  searching: boolean;
  onSearchingChange(active: boolean): void;
  onLocate(): void;
  onZoomIn?(): void;
  onZoomOut?(): void;
  locateDisabled?: boolean;
  notice?: ReactNode;
  tools?: ReactNode;
  title: string;
  detail?: string;
  canConfirm: boolean;
  onConfirm(): void;
  confirmLabel?: string;
}

/** 搜索组件保持挂载，切换移动端视图时不重新初始化地图或丢失输入法状态。 */
export function PickerWorkspace({
  dialogRef, onClose, shopName, cityLabel, onCityChange, map, search, searching,
  onSearchingChange, onLocate, onZoomIn, onZoomOut, locateDisabled, notice, tools,
  title, detail, canConfirm, onConfirm, confirmLabel = "确认门店入口",
}: PickerWorkspaceProps) {
  const heading = useId();
  const cityPanel = useId();
  const cityButton = useRef<HTMLButtonElement>(null);
  const cityInput = useRef<HTMLInputElement>(null);
  const cityContainer = useRef<HTMLDivElement>(null);
  const searchSlot = useRef<HTMLDivElement>(null);
  const wasSearching = useRef(searching);
  const [cityDraft, setCityDraft] = useState<string | null>(null);
  const cityOpen = cityDraft !== null;
  const [cityName, districtName] = cityLabel.split(/\s*·\s*/, 2);

  useEffect(() => {
    if (!cityOpen) return;
    cityInput.current?.focus({ preventScroll: true });
    cityInput.current?.select();
    function outside(event: PointerEvent) {
      if (event.target instanceof Node && !cityContainer.current?.contains(event.target)) setCityDraft(null);
    }
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [cityOpen]);

  useEffect(() => {
    if (wasSearching.current && !searching && searchSlot.current?.contains(document.activeElement)) {
      dialogRef.current?.focus({ preventScroll: true });
    }
    wasSearching.current = searching;
  }, [searching, dialogRef]);

  // 部分移动浏览器弹出软键盘时只缩小 visualViewport，页面布局高度仍保持原值。
  useEffect(() => {
    const el = dialogRef.current;
    const viewport = window.visualViewport;
    if (!el || !viewport) return;
    const resize = () => {
      if (viewport.scale !== 1) return;
      el.style.setProperty("--picker-viewport-height", Math.round(viewport.height) + "px");
      el.style.setProperty("--picker-viewport-top", Math.round(viewport.offsetTop) + "px");
    };
    resize();
    viewport.addEventListener("resize", resize);
    viewport.addEventListener("scroll", resize);
    return () => {
      viewport.removeEventListener("resize", resize);
      viewport.removeEventListener("scroll", resize);
    };
  }, [dialogRef]);

  function closeCity() {
    setCityDraft(null);
    cityButton.current?.focus({ preventScroll: true });
  }
  function backToMap() {
    setCityDraft(null);
    onSearchingChange(false);
    dialogRef.current?.focus({ preventScroll: true });
  }
  function applyCity() {
    const text = cityDraft?.trim();
    if (!text) return;
    if (text !== cityLabel) onCityChange(text);
    closeCity();
  }

  return (
    <dialog ref={dialogRef} className={styles.dialog} aria-labelledby={heading} tabIndex={-1}
      data-searching={searching || undefined}
      onCancel={(event) => {
        event.preventDefault();
        event.stopPropagation();
        if (cityOpen) closeCity();
        else if (searching) backToMap();
        else onClose();
      }}>
      <header className={styles.header}>
        <div className={styles.heading}>
          <h2 id={heading}>标注门店入口</h2>
          {shopName && <span title={shopName}>{shopName}</span>}
        </div>
        {tools && <div className={styles.tools}>{tools}</div>}
        <button type="button" className={styles.iconButton} onClick={onClose} aria-label="关闭地图选点" title="关闭">
          <X size={19} aria-hidden="true" />
        </button>
      </header>

      <div className={styles.stage}>
        <div className={styles.mapSlot}>{map}</div>
        <div className={styles.searchPanel}>
          <div className={styles.searchActions}>
            <button type="button" className={styles.backButton} aria-label="返回地图" title="返回地图" onClick={backToMap}>
              <ArrowLeft size={19} aria-hidden="true" />
            </button>
            <div ref={cityContainer} className={styles.cityAnchor}>
              <button type="button" ref={cityButton} className={styles.cityButton}
                aria-label="切换搜索城市" aria-expanded={cityOpen} aria-controls={cityPanel}
                title={cityLabel || "选择城市"} onClick={() => setCityDraft(cityOpen ? null : cityLabel)}>
                <span className={styles.cityText}><span>{cityName || "选择城市"}</span>
                  {districtName && <small>{districtName}</small>}</span><ChevronDown size={13} aria-hidden="true" />
              </button>
              {cityOpen && <div className={styles.cityPanel} id={cityPanel}>
                <label htmlFor={cityPanel + "-input"}>搜索城市或区县</label>
                <div>
                  <input id={cityPanel + "-input"} ref={cityInput} aria-label="城市或区县"
                    value={cityDraft} maxLength={60} placeholder="输入城市或区县"
                    onChange={(event) => setCityDraft(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                      if (event.key === "Enter") { event.preventDefault(); applyCity(); }
                      if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); closeCity(); }
                    }} />
                  <button type="button" disabled={!cityDraft.trim()} onClick={applyCity}>应用城市</button>
                </div>
              </div>}
            </div>
          </div>
          <div className={styles.searchSlot} ref={searchSlot}
            onFocusCapture={(event) => {
              if (event.target instanceof HTMLInputElement) {
                setCityDraft(null);
                if (!searching) onSearchingChange(true);
              }
            }}>
            {search}
          </div>
          {searching && notice && <div role="status" className={styles.searchNotice}>{notice}</div>}
        </div>
        <div className={styles.mapControls} aria-label="地图控件">
          <button type="button" disabled={locateDisabled} className={styles.locate}
            onClick={onLocate} aria-label="回到当前位置" title="回到当前位置"><Crosshair size={19} aria-hidden="true" /></button>
          {(onZoomIn || onZoomOut) && <div className={styles.zoom}>
            {onZoomIn && <button type="button" onClick={onZoomIn} aria-label="放大地图" title="放大地图"><Plus size={19} aria-hidden="true" /></button>}
            {onZoomOut && <button type="button" onClick={onZoomOut} aria-label="缩小地图" title="缩小地图"><Minus size={19} aria-hidden="true" /></button>}
          </div>}
        </div>
      </div>

      <footer className={styles.footer}>
        <div className={styles.summary}>
          <MapPin size={19} aria-hidden="true" />
          <div><strong>{title}</strong>{detail && <small>{detail}</small>}
            {!searching && notice && <div role="status" className={styles.footerNotice}>{notice}</div>}
          </div>
        </div>
        <button className="b-button-primary" type="button" onClick={onConfirm} disabled={!canConfirm}>{confirmLabel}</button>
      </footer>
    </dialog>
  );
}
