/** 机位导航只读取本店设备树和当前画格状态，不挂载播放器或探测网络。 */
"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import {
  ChevronDown, ChevronRight, ChevronsDownUp, ChevronsUpDown, Folder, FolderOpen,
  PanelLeftClose, Search, Settings2, Store, Video, X,
} from "lucide-react";
import type { MonitorTree, MonitorTreeDevice, MonitorTreeGroup } from "@/domain/monitor-tree";
import { MERCHANT_ROUTES } from "@/components/merchant-shell/navigation-items";
import { deviceLabel } from "./device-label";
import styles from "./camera-tree.module.css";

export { TreeEditor } from "./tree-editor";

interface CameraTreeProps {
  tree: MonitorTree;
  visibleIds: string[];
  selectedId: string | null;
  open: boolean;
  onClose: () => void;
  onSelect: (id: string) => void;
  onManage?: () => void;
  unavailableShops?: string[];
}

type Node =
  | { device: MonitorTreeDevice; prefix: string; label: string }
  | { group: MonitorTreeGroup; children: Node[]; count: number };

/** 只呈现用户建立的层级。匹配分组名称时带出整组，匹配机位时保留父链。 */
function filterTree(tree: MonitorTree, search: string, parent: string | null = null): Node[] {
  const rows: Node[] = [];
  for (const group of tree.groups) {
    if (group.parentId !== parent) continue;
    const found = group.name.toLowerCase().includes(search);
    const children = filterTree(tree, found ? "" : search, group.id);
    if (found || children.length) {
      const count = children.reduce((sum, node) => sum + ("group" in node ? node.count : 1), 0);
      rows.push({ group, children, count });
    }
  }
  tree.devices.forEach((device, index) => {
    if (device.hidden || device.groupId !== parent) return;
    const { label, prefix } = deviceLabel(device, index);
    if (label.toLowerCase().includes(search)) rows.push({ device, label, prefix });
  });
  return rows;
}

function hasDevice(rows: Node[], id: string): boolean {
  return rows.some(row => "device" in row ? row.device.id === id : hasDevice(row.children, id));
}

/** 搜索和折叠只影响导航。选中画面变化时按机位 ID 展开它的祖先，不动其他分支。 */
export function CameraTree({ tree, visibleIds, selectedId, open, onClose, onSelect, onManage, unavailableShops }: CameraTreeProps) {
  const [query, setQuery] = useState("");
  const [folded, setFolded] = useState<string[]>([]);
  const [selection, setSelection] = useState({ id: selectedId, version: tree.version });
  const selected = useRef<HTMLButtonElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const [overflow, setOverflow] = useState(false);
  const text = query.trim().toLowerCase();
  const rows = filterTree(tree, text);
  const closed = tree.groups.length > 0 && tree.groups.every(group => folded.includes(group.id));
  const enabled = tree.devices.filter(device => !device.hidden);
  const count = enabled.filter(device => visibleIds.includes(device.id)).length;

  if (selection.id !== selectedId || selection.version !== tree.version) {
    setSelection({ id: selectedId, version: tree.version });
    const device = enabled.find(d => d.id === selectedId);
    if (device) {
      const path = new Set<string>();
      let parent = device.groupId;
      while (parent) {
        path.add(parent);
        parent = tree.groups.find(group => group.id === parent)?.parentId ?? null;
      }
      setFolded(folded.filter(id => !path.has(id)));
      if (text && !hasDevice(rows, device.id)) setQuery("");
    }
  }
  useEffect(() => {
    if (open) selected.current?.scrollIntoView?.({ block: "nearest" });
  }, [open, selectedId, tree.version]);

  // 平铺列表只有在当前高度放不下时才需要搜索。按不含搜索栏的可用高度计算，避免来回切换。
  useEffect(() => {
    const panel = list.current;
    const content = panel?.querySelector("ul");
    if (!open || text || tree.groups.length || !panel || !content || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      const room = panel.clientHeight + (search.current?.parentElement?.offsetHeight ?? 0);
      setOverflow(content.offsetHeight > room);
    });
    observer.observe(panel);
    observer.observe(content);
    return () => observer.disconnect();
  }, [open, text, tree.groups.length, enabled.length]);

  function filter(value: string) {
    setQuery(value);
    if (value) setFolded([]);
  }

  function draw(nodes: Node[], depth = 0): React.ReactNode {
    return nodes.map(node => {
      if ("group" in node) {
        const { group, children } = node;
        const collapsed = folded.includes(group.id);
        const Arrow = collapsed ? ChevronRight : ChevronDown;
        const shop = !onManage && depth === 0;
        const unavailable = shop && unavailableShops?.includes(group.id);
        const Icon = shop ? Store : collapsed ? Folder : FolderOpen;
        return <li key={"group:" + group.id}>
          <div className={styles.row}>
          <button type="button" className={styles.branch} aria-expanded={!collapsed} title={group.name}
            onClick={() => setFolded(collapsed ? folded.filter(id => id !== group.id) : [...folded, group.id])}>
            <Arrow size={14} /><Icon size={16} /><span>{group.name}</span><small>{node.count}</small>
          </button>
          {shop && !unavailable && <Link prefetch={false} href={MERCHANT_ROUTES.MONITOR + "?shop=" + encodeURIComponent(group.id) + "&edit=tree"}
            aria-label={group.name + "设备管理"} title={"前往" + group.name + "管理设备"}><Settings2 size={14} /></Link>}
          </div>
          {!collapsed && <ul aria-label={group.name} className={depth < 4 ? styles.nested : undefined}>
            {children.length ? draw(children, depth + 1) : <li className={styles.none}>{unavailable ? "暂时无法读取" : "暂无机位"}</li>}
          </ul>}
        </li>;
      }
      const { device, prefix, label } = node;
      const playing = visibleIds.includes(device.id);
      const active = selectedId === device.id;
      return <li key={"device:" + device.id}>
        <button type="button" ref={active ? selected : null} className={styles.camera} data-visible={playing}
          aria-pressed={active} aria-label={label} title={label + (active ? " · 当前选中" : playing ? " · 已显示" : " · 点击定位")}
          onClick={() => onSelect(device.id)}>
          <Video size={15} />{prefix && <small>{prefix}</small>}<span>{device.name}</span>
        </button>
      </li>;
    });
  }

  return <aside aria-label="设备树" className={styles.tree} hidden={!open}>
    <div className={styles.heading}>
      <h2>摄像头</h2>
      {onManage && <button type="button" onClick={onManage} aria-haspopup="dialog" title="设备管理">
        <Settings2 size={16} />设备管理
      </button>}
      {tree.groups.length > 0 && <button type="button" title={closed ? "展开所有分组" : "折叠所有分组"}
        aria-label={closed ? "展开所有分组" : "折叠所有分组"}
        onClick={() => setFolded(closed ? [] : tree.groups.map(group => group.id))}>
        {closed ? <ChevronsUpDown size={16} /> : <ChevronsDownUp size={16} />}
      </button>}
      <button type="button" aria-label="收起设备树" title="收起设备树" onClick={onClose}><PanelLeftClose size={16} /></button>
    </div>
    {(query || enabled.length > 0 && (overflow || tree.groups.length > 0)) && <div className={styles.search}>
      <Search size={15} />
      <input ref={search} type="text" value={query} autoComplete="off" maxLength={64}
        aria-label={onManage ? "搜索机位名称或编号" : "搜索门店或机位"} placeholder={onManage ? "搜索机位名称或编号" : "搜索门店或机位"} onChange={e => filter(e.target.value)} />
      {query && <button type="button" aria-label="清除搜索" onClick={() => { filter(""); search.current?.focus(); }}>
        <X size={15} />
      </button>}
    </div>}
    <div className={styles.list} ref={list}>
      {rows.length ? <ul>{draw(rows)}</ul> : <p role="status" className={styles.empty}>
        {text ? "没有匹配的机位" : tree.devices.length ? "机位均已隐藏，可在设备管理中恢复" : "等待摄像头接入"}
      </p>}
    </div>
    {count < enabled.length && <div className={styles.status}>
      显示 <strong>{count} / {enabled.length}</strong> 路
    </div>}
  </aside>;
}
