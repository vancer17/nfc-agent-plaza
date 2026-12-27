/** 只编辑当前门店的设备树。机位编号、采流来源、画面顺序和客流规则均由各自的服务管理。 */
import { useEffect, useId, useRef, useState } from "react";
import { ArrowDown, ArrowUp, Cable, FolderPlus, Save, Trash2, X } from "lucide-react";
import { MONITOR_TREE_LIMITS, monitorTreeSchema, type MonitorTree, type MonitorTreeGroup } from "@/domain/monitor-tree";
import { createAnonymousId } from "@/lib/anonymous-id";
import { deviceLabel } from "./device-label";
import styles from "./tree-editor.module.css";

/** 展示偏好沿用设备树保存，视频接入由单店管理面板单独处理。 */
interface TreeEditorProps {
  tree: MonitorTree;
  onSave: (tree: MonitorTree) => Promise<void>;
  onClose: () => void;
  onConnections?: () => void;
}

/** 选择上级时排除本组与所有子孙节点，重名的不同层级由完整路径区分。 */
function groupOptions(groups: MonitorTreeGroup[]) {
  const byId = new Map(groups.map(group => [group.id, group]));
  return groups.map(group => {
    const path = [group];
    while (path[0].parentId) {
      const parent = byId.get(path[0].parentId);
      if (!parent || path.includes(parent)) break;
      path.unshift(parent);
    }
    return { id: group.id, name: path.map(g => g.name.trim() || "未命名").join(" / "), path };
  });
}

/** 仅交换同级相邻节点，不改变其他分组的设备顺序。 */
function SortButtons({ label, index, peers, onMove }: {
  label: string; index: number; peers: number[]; onMove: (target: number) => void;
}) {
  const position = peers.indexOf(index);
  return <>
    <button type="button" title="上移" aria-label={"上移" + label} disabled={position <= 0}
      onClick={() => onMove(peers[position - 1])}><ArrowUp size={15} /></button>
    <button type="button" title="下移" aria-label={"下移" + label} disabled={position >= peers.length - 1}
      onClick={() => onMove(peers[position + 1])}><ArrowDown size={15} /></button>
  </>;
}

function swap<T>(items: T[], source: number, target: number) {
  const next = items.slice();
  [next[source], next[target]] = [next[target], next[source]];
  return next;
}

/** 打开时固定版本，轮询不覆盖本地草稿。保存冲突后保留输入供核对。 */
export function TreeEditor({ tree, onSave, onClose, onConnections }: TreeEditorProps) {
  const dialog = useRef<HTMLDialogElement>(null);
  const title = useId();
  const [draft, setDraft] = useState(tree);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const { groups, devices } = draft;
  const options = groupOptions(groups);
  const changed = JSON.stringify(draft) !== JSON.stringify(tree);
  const stale = tree.version !== draft.version || tree.devices.length !== devices.length ||
    tree.devices.some(device => !devices.some(item => item.id === device.id));

  useEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);

  function edit(update: Partial<Pick<MonitorTree, "groups" | "devices">>) {
    setError("");
    setDraft({ ...draft, ...update });
  }

  function addGroup() {
    const names = new Set(groups.filter(group => !group.parentId).map(group => group.name.trim()));
    let name = "新分组";
    for (let n = 2; names.has(name); n++) name = "新分组 " + n;
    const id = createAnonymousId();
    edit({ groups: [...groups, { id, name, parentId: null }] });
    requestAnimationFrame(() => {
      const field = dialog.current?.querySelector<HTMLInputElement>('[data-group="' + id + '"]');
      field?.focus();
      field?.select();
    });
  }

  function removeGroup(target: MonitorTreeGroup) {
    edit({
      groups: groups.filter(g => g !== target).map(g =>
        g.parentId === target.id ? { ...g, parentId: target.parentId } : g),
      devices: devices.map(d => d.groupId === target.id ? { ...d, groupId: target.parentId } : d),
    });
  }

  async function save() {
    const result = monitorTreeSchema.safeParse(draft);
    if (!result.success) {
      const issue = result.error.issues[0];
      const label = issue.path[0] === "groups" ? "分组" : "设备";
      const index = Number(issue.path[1]);
      const number = issue.path[0] === "devices" ? devices[index]?.number : undefined;
      setError(issue.path[2] === "name" ? label + " " + (number ?? index + 1) +
        " 的名称须为 1 至 " + MONITOR_TREE_LIMITS.name + " 个字符，不能包含地址或控制字符。" : issue.message);
      return;
    }
    setSaving(true);
    setError("");
    try {
      await onSave(result.data);
      onClose();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "设备设置保存失败，请重试。");
      setSaving(false);
    }
  }

  return <dialog ref={dialog} aria-labelledby={title} className={styles.dialog}
    onCancel={event => { event.preventDefault(); if (!saving) onClose(); }}>
    <header><h2 id={title}>设备管理</h2>
      <button type="button" disabled={saving} aria-label="关闭设备管理" onClick={onClose}><X size={18} /></button>
    </header>
    <fieldset className={styles.body} disabled={saving}>
      <div className={styles.heading}>
        <h3>分组{groups.length > 0 && <small>{groups.length}</small>}</h3>
        <button type="button" disabled={groups.length >= MONITOR_TREE_LIMITS.groups} onClick={addGroup}>
          <FolderPlus size={16} />新建分组
        </button>
      </div>
      {groups.length > 0 && <>
        <p>删除分组后，组内设备和子分组会移到上一级。</p>
        {groups.map((group, i) => {
          const label = "分组 " + (i + 1);
          const peers = groups.flatMap((other, k) => other.parentId === group.parentId ? [k] : []);
          return <div key={group.id} className={styles.row}>
            <small>{i + 1}</small>
            <input aria-label={label + " 名称"} data-group={group.id} maxLength={MONITOR_TREE_LIMITS.name}
              placeholder="分组名称" value={group.name} onChange={e => edit({
                groups: groups.map(g => g === group ? { ...g, name: e.target.value } : g),
              })} />
            <select aria-label={label + " 上级"} value={group.parentId ?? ""}
              onChange={e => edit({ groups: groups.map(g => g === group ? { ...g, parentId: e.target.value || null } : g) })}>
              <option value="">顶层</option>
              {options.filter(o => !o.path.includes(group)).map(o => <option key={o.id} value={o.id}>{o.name}</option>)}
            </select>
            <div className={styles.actions}>
              <SortButtons label={label} peers={peers} index={i} onMove={n => edit({ groups: swap(groups, i, n) })} />
              <button type="button" className={styles.remove} title="删除分组" aria-label={"删除" + label}
                onClick={() => removeGroup(group)}><Trash2 size={15} /></button>
            </div>
          </div>;
        })}
      </>}
      <div className={styles.heading}>
        <h3>设备 <small>{devices.length}</small></h3>
        {onConnections && <button type="button" aria-haspopup="dialog" disabled={changed}
          title={changed ? "请先保存设备设置" : "添加和管理摄像头、录像机"} onClick={onConnections}>
          <Cable size={16} aria-hidden />视频接入
        </button>}
      </div>
      <p>{devices.length ? "隐藏摄像头不会停止视频采集和客流统计。" :
        "新接入的摄像头将在这里显示。"}</p>
      {devices.map((device, i) => {
        const { value, prefix } = deviceLabel(device, i);
        const label = "设备 " + value;
        const peers = devices.flatMap((other, k) => other.groupId === device.groupId ? [k] : []);
        return <div key={device.id} className={styles.row}>
          <small>{prefix}</small>
          <input aria-label={label + " 名称"} maxLength={MONITOR_TREE_LIMITS.name}
            placeholder="设备名称" value={device.name} onChange={e => edit({
              devices: devices.map(d => d === device ? { ...d, name: e.target.value } : d),
            })} />
          {options.length > 0 && <select aria-label={label + " 分组"} value={device.groupId ?? ""}
            onChange={e => edit({ devices: devices.map(d => d === device ? { ...d, groupId: e.target.value || null } : d) })}>
            <option value="">顶层</option>
            {options.map(o => <option key={o.id} value={o.id}>{o.name}</option>)}
          </select>}
          <div className={styles.actions}>
            <SortButtons label={label} peers={peers} index={i} onMove={n => edit({ devices: swap(devices, i, n) })} />
            <label><input aria-label={"显示" + label} type="checkbox" checked={!device.hidden}
              onChange={e => edit({ devices: devices.map(d => d === device ? { ...d, hidden: !e.target.checked } : d) })} />
              显示</label>
          </div>
        </div>;
      })}
    </fieldset>
    {(error || stale) && <p role="alert" className={styles.error}>
      {error || "设备设置已更新，请核对当前草稿并重新打开设备管理。"}
    </p>}
    <footer>
      <button type="button" disabled={saving} onClick={onClose}>取消</button>
      <button type="button" className={styles.primary} disabled={saving || stale || !changed} onClick={save}>
        <Save size={16} />{saving ? "保存中" : "保存"}
      </button>
    </footer>
  </dialog>;
}
