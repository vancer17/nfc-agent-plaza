/** 门店监控设备管理。仅编辑当前门店的源别名绑定，保存后才影响视频墙。 */
"use client";

import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { Cctv, Plus, Save, X } from "lucide-react";
import {
  defaultLayout, MONITOR_LIMITS, monitorConfigSchema,
  type MonitorCamera, type MonitorConfig, type MonitorSource,
} from "@/domain/monitor";
import { createAnonymousId } from "@/lib/anonymous-id";
import styles from "./device-manager.module.css";

/** 从监控页读取本店配置快照和可用别名，提交整份草稿并等待版本校验结果。 */
interface DeviceManagerProps {
  config: MonitorConfig;
  sources: MonitorSource[];
  onSave: (config: MonitorConfig) => Promise<boolean>;
  onClose: () => void;
  saveLayout?: boolean;
}

/** 在打开时固定基础版本，按墙上顺序显示机位，新增项排在末尾。 */
export function DeviceManager({ config, sources, onSave, onClose, saveLayout }: DeviceManagerProps) {
  const dialog = useRef<HTMLDialogElement>(null);
  const title = useId(), groupsId = useId();
  const [base] = useState(config);
  const [cameras, setCameras] = useState(() => {
    const byId = new Map(base.cameras.map(camera => [camera.id, camera]));
    return base.order.flatMap(id => byId.get(id) ?? []);
  });
  const [selection, setSelection] = useState("");
  const [removing, setRemoving] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [dirty, setDirty] = useState(false);
  const used = new Set(cameras.map(camera => camera.sourceId));
  const available = sources.filter(source => !used.has(source.id));
  const source = available.find(item => item.id === selection) ?? available.at(0);
  const atLimit = cameras.length >= MONITOR_LIMITS.cameras;
  const groups = new Set(cameras.map(camera => camera.group.trim()).filter(Boolean));

  useEffect(() => {
    const node = dialog.current;
    node?.showModal();
    return () => node?.close();
  }, []);

  /** 统一修改本地草稿，旧的错误或解绑确认不能延续到下一次编辑。 */
  function edit(next: MonitorCamera[]): void {
    setCameras(next);
    setRemoving("");
    setDirty(true);
    setError("");
  }

  /** 仅在选中未绑定的授权源时创建新机位，局域网 HTTP 下也能生成唯一 ID。 */
  function add(): void {
    if (!source || atLimit) return;
    edit([...cameras, {
      id: createAnonymousId(), sourceId: source.id, enabled: true,
      name: source.label.slice(0, MONITOR_LIMITS.name), group: "默认分组",
    }]);
    setSelection("");
  }

  /** 首次配置根据启用的机位数选择分屏。后续保留经营者保存的分屏偏好。 */
  async function submit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (!dirty || removing || saving) return;
    const checked = monitorConfigSchema.safeParse({
      version: base.version,
      layout: base.cameras.length ? base.layout : defaultLayout(cameras.filter(camera => camera.enabled).length),
      cameras, order: cameras.map(camera => camera.id),
    });
    if (!checked.success) {
      setError("请填写机位名称和分组，不能只填空格或粘贴视频地址。");
      return;
    }
    setSaving(true);
    setError("");
    try {
      if (await onSave(checked.data)) onClose();
      else setError("设备未保存，请重新加载后再试。");
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "保存失败，请稍后再试。");
    } finally {
      setSaving(false);
    }
  }

  /** 源别名仅供核对。改名、分组或停用时始终保留原有机位标识与排序。 */
  function renderCamera(camera: MonitorCamera, index: number) {
    const origin = sources.find(item => item.id === camera.sourceId);
    const label = origin?.label ?? camera.sourceId;
    const missingDisabled = !origin && !base.cameras.find(item => item.id === camera.id)?.enabled;
    /** 只允许编辑展示字段，替换来源需明确解绑。 */
    function patch(fields: Partial<Pick<MonitorCamera, "name" | "group" | "enabled">>): void {
      edit(cameras.map(item => item.id === camera.id ? { ...item, ...fields } : item));
    }
    return <li className={styles.camera} key={camera.id}>
      <div className={styles.cameraHead}>
        <div className={styles.source}>
          <Cctv size={17} aria-hidden />
          <strong>{label}</strong>
          <small className={origin ? undefined : styles.warning}>
            {origin ? (origin.hasSub ? "主 / 子码流" : "主码流") : "视频源缺失"}
          </small>
        </div>
        <div className={styles.controls}>
          <label>
            <input type="checkbox" checked={camera.enabled} disabled={missingDisabled} aria-label={`启用机位 ${index + 1}`}
              onChange={event => patch({ enabled: event.currentTarget.checked })} />
            {camera.enabled ? "已启用" : "已停用"}
          </label>
          <button type="button" onClick={() => setRemoving(camera.id)} aria-label={`解绑机位 ${index + 1}`}>解绑</button>
        </div>
      </div>
      <div className={styles.fields}>
        <label>机位名称
          <input required maxLength={MONITOR_LIMITS.name} value={camera.name}
            onChange={event => patch({ name: event.currentTarget.value })} />
        </label>
        <label>分组
          <input required maxLength={MONITOR_LIMITS.group} list={groupsId} value={camera.group}
            onChange={event => patch({ group: event.currentTarget.value })} />
        </label>
      </div>
      {removing === camera.id && <div className={styles.confirm}>
        <p role="alert">从本店移除此机位？边缘设备上的视频源会保留。</p>
        <button type="button" onClick={() => setRemoving("")}>取消解绑</button>
        <button type="button" onClick={() => edit(cameras.filter(item => item.id !== camera.id))}>确认解绑</button>
      </div>}
    </li>;
  }

  return <dialog ref={dialog} className={styles.dialog} aria-labelledby={title}
    onCancel={event => {
      event.preventDefault();
      if (removing) setRemoving("");
      else if (!saving) onClose();
    }}>
    <form className={styles.form} onSubmit={submit}>
      <header className={styles.header}>
        <h2 id={title}>设备管理</h2>
        <button type="button" className="b-icon-button" aria-label="关闭设备管理" disabled={saving} onClick={onClose}>
          <X size={18} aria-hidden />
        </button>
      </header>
      <div className={styles.body}>
        <fieldset disabled={saving} className={styles.settings}>
          {sources.length ? <div className={styles.picker}>
            <label>视频源
              <select value={source?.id ?? ""} disabled={!source || atLimit}
                onChange={event => setSelection(event.currentTarget.value)}>
                {!source && <option value="">已全部绑定</option>}
                {available.map(item => <option key={item.id} value={item.id}>{item.label}</option>)}
              </select>
            </label>
            <button className="b-button-secondary" type="button" disabled={!source || atLimit} onClick={add}>
              <Plus size={15} aria-hidden />添加机位
            </button>
          </div> : <p className={styles.hint}>暂无可用视频源。请在边缘设备上运行 <code>npm run monitor:setup</code>，配置本店视频源后刷新页面。</p>}
          {atLimit && <p className={styles.hint}>已达到本店 {MONITOR_LIMITS.cameras} 个机位的上限。</p>}
          <datalist id={groupsId}>
            {[...groups].map(group => <option key={group} value={group} />)}
          </datalist>
          {!!cameras.length && <ul className={styles.list}>{cameras.map(renderCamera)}</ul>}
        </fieldset>
      </div>
      {error && <p role="alert" className={styles.error}>{error}</p>}
      {saveLayout && <p className={styles.hint}>保存设备时也会保存当前分屏和机位顺序。</p>}
      <footer className={styles.footer}>
        <span role="status">已绑定 {cameras.length} 个机位</span>
        <button className="b-button-secondary" type="button" disabled={saving} onClick={onClose}>取消</button>
        <button className="b-button-primary" type="submit" disabled={!dirty || saving || !!removing}>
          <Save size={15} aria-hidden />{saving ? "保存中…" : "保存设备"}
        </button>
      </footer>
    </form>
  </dialog>;
}
