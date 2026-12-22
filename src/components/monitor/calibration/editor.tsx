/** 现场单镜标定工作台。正式任务控制编辑与发布范围，退出仅返回原门店，不改变设备和分析状态。 */
"use client";

import { useState, type JSX, type Ref } from "react";
import { useRouter } from "next/navigation";
import {
  ArrowLeft, ChevronDown, Eye, Camera, CircleAlert, Crosshair, DoorOpen, ListChecks,
  LoaderCircle, RefreshCw, Save, ScanLine, ShieldCheck, SquareDashed,
} from "lucide-react";
import type { CalibrationFrame, CalibrationStatus, Draft } from "@/domain/calibration";
import { changes, locked, replace, vertices, type Drawing, type Layer } from "./drawing";
import { inspectGeometry, type Issue } from "./door-geometry";
import { useExit, type CalibrationHandle } from "./use-exit";
import { Stage, type Tool } from "./stage";
import { Tools, type Step } from "./tools";
import { Approval, clock, JobNotice, Review } from "./review";
import { reviewed, running, useTask, type TaskTarget } from "./use-task";
import styles from "./editor.module.css";

export type { CalibrationHandle } from "./use-exit";

/** 内嵌与独立入口共用任务会话。预览只传已保存草稿和核实来源所需的最小依据。 */
interface EditorProps extends TaskTarget {
  ref?: Ref<CalibrationHandle>;
  onExit?: () => void;
  onPreview?: (draft: Draft, frame: Pick<CalibrationFrame, "version" | "frameRef">) => void;
}

const steps = [
  /** 锁定已有遮挡，按需添加。 */
  { id: "mask", label: "遮挡", Icon: ShieldCheck },
  /** 位置可靠范围需现场核准，不能由统计区推断。 */
  { id: "position", label: "位置核准", Icon: Crosshair },
  /** 一个通道最多一条门线。 */
  { id: "door", label: "门线", Icon: DoorOpen },
  /** 自定义店内区域。 */
  { id: "zone", label: "分区", Icon: SquareDashed },
  /** 汇总真实差异及切换成本。 */
  { id: "review", label: "复核", Icon: ListChecks },
] as const;
const doorLine: Layer = { kind: "line" };

/** 撤销记录始终绑定到本次编辑依据，不能自动合并其他终端的写入。 */
interface History {
  base: string;
  version: number;
  entries: Drawing[];
  index: number;
}

/** 独立窗口可直接关闭，页内入口保持原监控墙。 */
function ReturnButton({ shop, onExit, requestLeave }: Pick<EditorProps, "shop" | "onExit"> & Partial<CalibrationHandle>): JSX.Element {
  const router = useRouter();
  /** 旧书签与独占维护保留原有返回方式。 */
  function standalone(): void {
    window.close();
    if (!window.closed) router.replace("/merchant/monitor?" + new URLSearchParams({ shop }));
  }
  /** 离开前统一由工作台确认未保存的修改。 */
  function leave(): void {
    const exit = onExit ?? standalone;
    if (requestLeave) requestLeave(exit);
    else exit();
  }
  return <button type="button" onClick={leave}><ArrowLeft size={16} />返回监控</button>;
}

/** 任务或登录身份切换后重建整个工作台，避免旧组件携带草稿。 */
export function CalibrationEditor(target: EditorProps): JSX.Element {
  return <Session key={[target.shop, target.task, target.sessionId].join("/")} {...target} />;
}

/** 读取授权之前只显示通用提示。撤权即卸载编辑器与所有本地历史。 */
function Session(target: EditorProps): JSX.Element {
  const access = useTask(target);
  if (access.status) return <Workspace {...target} status={access.status} access={access} />;
  return <div className={styles.app} data-embedded={!!target.onExit}>
    <div className={styles.empty}>
      <Crosshair size={32} /><h1>客流标定</h1>
      {access.error ? <>
        <p role="alert">{access.error}</p>
        <div className={styles.row}>
          <ReturnButton shop={target.shop} onExit={target.onExit} />
          <button type="button" onClick={access.renew} className={styles.primary}>重新核实</button>
        </div>
      </> : <p role="status">正在核实标定任务…</p>}
    </div>
  </div>;
}

/** 已获权组件只接收当前任务与操作，所有请求及复核由任务会话统一取消。 */
interface WorkspaceProps extends EditorProps {
  status: CalibrationStatus;
  access: ReturnType<typeof useTask>;
}

/** 画面缺失时仅保留本地几何，重新定格后必须核对版本才允许继续。 */
function Workspace({ shop, status, access, onExit, onPreview, ref }: WorkspaceProps): JSX.Element {
  const { draft, job, canEdit, maintenance, channel } = status;
  const { frame, busy, error, preview, execute, renew, invalidate } = access;
  const canPublish = status.canPublish && frame?.canPublish !== false;
  const channelName = status.label === channel && frame?.label ? frame.label : status.label;
  const [history, setHistory] = useState<History | null>(null);
  const [selection, select] = useState<Layer | null>(null);
  const [step, setStep] = useState<Step | null>(!canEdit || draft?.submitted ? "review" :
    maintenance ? "mask" : draft?.geometry.zones.length && !draft.geometry.door ? "zone" : "door");
  const [drawingOpen, setDrawingOpen] = useState(false);
  const [focusIssue, setFocusIssue] = useState<Issue | null>(null);
  const [selectionEpoch, setSelectionEpoch] = useState(0);
  const [tool, setTool] = useState<Tool>("select");
  const [assist, setAssist] = useState(true);
  const [hidden, setHidden] = useState<string[]>([]);
  const [check, setCheck] = useState<{ frameRef: string; version: number; issues: Issue[] } | null>(null);
  const [compare, setCompare] = useState(false);
  const [approval, setApproval] = useState<string | null>(null);
  const waiting = running(job);
  const receipt = reviewed(status);
  const matching = frame && draft?.base === frame.base;
  const applied = frame && draft && (job?.state === "active" || job?.state === "inactive") &&
    job.revision === frame.revision && !changes(draft.geometry, frame.geometry).length;
  const stale = !!frame && !!history && (history.version !== (draft?.version ?? 0) || history.base !== frame.base);
  // 移机后仅保留既有隐私遮挡。旧门线、分区和热度排除只作差异参照。
  const saved: Drawing | null = matching ? { geometry: draft.geometry, names: draft.names } :
    frame ? { geometry: maintenance ? { exclude: frame.geometry.exclude, zones: [], heat_exclude: [], position_regions: [] } : frame.geometry,
      names: applied ? draft.names : {} } : null;
  const drawing = stale ? saved : history?.entries[history.index] ?? saved;
  const dirty = !!history && (!saved || stale || JSON.stringify(drawing) !== JSON.stringify(saved));
  const disabled = !frame || busy || waiting || stale;
  const resume = !!draft && !busy && !waiting && history?.version === draft.version &&
    history.base === draft.base && draft.base === access.offlineBase;
  const editable = canEdit && !disabled && !compare;
  const layer = drawing && selection && vertices(drawing.geometry, selection) ? selection : null;
  const active = frame && layer && editable && step !== "review" && !locked(layer, frame.geometry) ? layer : null;
  const sketching = tool === "polygon" && !!active && active.kind !== "line" && !!drawing &&
    (drawingOpen || (vertices(drawing.geometry, active)?.length ?? 0) < 3);
  const issues = frame && check?.frameRef === frame.frameRef && draft?.version === check.version && !dirty && !compare ?
    check.issues : [];
  const canSave = canEdit && !waiting && !receipt && (resume || (!disabled && !compare && (dirty || (!matching && !applied))));
  const { requestLeave, dialog } = useExit({ ref, onExit, dirty, busy, error, save: canSave ? save : undefined });
  const submitted = matching && !!draft?.submitted && !dirty;
  const label = waiting ? "发布中" : dirty ? "未保存" : applied ? "已发布" :
    submitted ? "已提交复核" : matching ? "已保存" : "待标定";

  /** 切换工具取消未提交的手势，已有点列保留。 */
  function changeTool(id: Tool, open = false): void {
    setTool(id);
    setDrawingOpen(open);
    setFocusIssue(null);
    setSelectionEpoch(/** 旧指针和选点不能用于下一次编辑。 */ (n): number => n + 1);
  }
  /** 选择业务对象，自动恢复隐藏区域，矩形工具只可用于新建或主动重画。 */
  function choose(target: Layer | null, open?: boolean): void {
    select(target);
    if (target?.kind === "zones") {
      const key = drawing?.geometry.zones[target.index]?.key;
      setHidden(/** 未隐藏的区域保持原样。 */ (keys): string[] => keys.filter(
        /** 显式选择的区域需要可见。 */ (id): boolean => id !== key));
    }
    const unfinished = !!target && !!drawing && (vertices(drawing.geometry, target)?.length ?? 0) < 3;
    changeTool(!target ? "select" : target.kind === "line" ? "line" : "polygon", open ?? unfinished);
  }
  /** 画布直接点选轮廓只切换对象，随后可整体拖动或点选顶点。 */
  function chooseLayer(target: Layer | null): void {
    if (target) setStep(!("index" in target) ? "door" : target.kind === "zones" ? "zone" : target.kind === "position_regions" ? "position" : "mask");
    select(target);
    changeTool("select");
  }
  /** 折叠时保留已有顶点并结束连续绘制。 */
  function go(id: Step | null): void {
    setStep(id);
    setCompare(false);
    choose(id === "door" && drawing?.geometry.door ? doorLine : null);
  }
  /** 只有主动点击问题时才定位。 */
  function locate(issue: Issue): void {
    const target = issue.layer;
    if (!canEdit || !frame || disabled) return;
    setCompare(false);
    setStep(!("index" in target) ? "door" : target.kind === "zones" ? "zone" : target.kind === "position_regions" ? "position" : "mask");
    choose(target);
    setFocusIssue({ ...issue });
  }
  /** 每次完整拖动计为一次编辑，新分支剪除原重做历史。 */
  function edit(change: Drawing): void {
    if (!frame || !drawing || !editable || change === drawing) return;
    const rows = history ? history.entries.slice(0, history.index + 1) : [drawing];
    const entries = [...rows.slice(-79), change];
    setHistory({ base: frame.base, version: draft?.version ?? 0, entries, index: entries.length - 1 });
    setFocusIssue(null);
    setCheck(null);
    invalidate();
  }
  /** 仅在当前基础版本内回退或重做，不复用此前的发布确认。 */
  function move(delta: number): void {
    if (!history || !editable || !history.entries[history.index + delta]) return;
    const after = history.entries[history.index + delta];
    const unfinished = layer && (vertices(after.geometry, layer)?.length ?? 0) < 3;
    choose(layer, !!unfinished || (drawingOpen && sketching));
    setHistory({ ...history, index: history.index + delta });
    setCheck(null);
    invalidate();
  }

  /** 保存草稿不会触发预检或启停分析，回执后再清理历史。 */
  async function save(): Promise<boolean> {
    if (!canSave || !drawing || !await execute("save", drawing)) return false;
    setHistory(null);
    choose(layer);
    return true;
  }
  /** 仅对当前已保存草稿预检。问题保持在复核列表，手动点击后才定位。 */
  async function validate(): Promise<void> {
    if (!drawing || !frame || !draft || dirty || !matching || disabled || compare) return;
    const issues = inspectGeometry(drawing.geometry, frame.width, frame.height);
    setCheck({ frameRef: frame.frameRef, version: draft.version, issues });
    if (!issues.some(/** 提醒不影响提交给整计划核查。 */ (issue): boolean => !issue.warning)) {
      await execute("validate", drawing);
    }
  }

  return <div className={styles.app} data-embedded={!!onExit}>
    <header className={styles.header}>
      {onExit ? <strong>{channelName}</strong> : <>
        <span className={styles.logo}><Crosshair size={22} /></span>
        <div className={styles.title}><h1>客流标定</h1>
          <span>{status.shopName} <span aria-hidden="true">/</span> {channelName}</span></div>
      </>}
      <span className={styles.badge} data-warn={!receipt && (dirty || maintenance)}>
        {receipt ? "机位已核准" : (maintenance ? "维护中 · " : "") + label}</span>
      <span className={styles.grow} />
      <small>任务至 {clock(status.expiresAt)}</small>
      <ReturnButton shop={shop} onExit={onExit} requestLeave={requestLeave} />
    </header>
    <div className={styles.work}>
      <section className={styles.canvas} aria-label="标定画面">
        <div className={styles.canvasHead}>
          <ScanLine size={17} />
          <strong>{frame ? "已定格" : receipt ? "发布结果" : waiting ? "发布进度" : "标定画面"}</strong>
          {frame && <small><span>{frame.width} × {frame.height}　</span>修订 {frame.revision}</small>}
          <span className={styles.grow} />
          {frame && !maintenance && <button type="button" aria-pressed={compare} disabled={busy}
            onClick={/** 不改动草稿，仅比较当前正式图层。 */ (): void => { changeTool("select"); setCompare(!compare); }}>
            {compare ? "查看草稿" : "看当前规则"}</button>}
          {!waiting && !receipt && <button type="button" disabled={busy} onClick={renew}>
            <Camera size={15} />{frame ? "重新定格" : "取帧"}</button>}
        </div>
        {frame && drawing && !waiting ? <Stage key={frame.frameRef} frame={frame} active={active}
          geometry={compare ? frame.geometry : drawing.geometry}
          selectionEpoch={selectionEpoch} issues={focusIssue && !compare ? [focusIssue] : []} focusIssue={focusIssue}
          tool={active ? tool : "select"} assist={assist} hidden={compare || step === "review" ? [] : hidden}
          chooseLayer={editable && step !== "review" ? chooseLayer : undefined}
          setTool={canEdit ? /** 切回多边形时允许继续落笔。 */ (id): void => changeTool(id, id === "polygon") : undefined}
          sketching={sketching} finish={/** 终止追加，保留当前图层用于沿边编辑。 */ (): void => changeTool("select")}
          change={/** 拖动只提交一个图形的完整顶点集合。 */ (points): void => {
            if (active) edit(replace(drawing, active, points, frame.geometry));
          }}
          undo={editable && history && history.index > 0 ? /** 返回上一次编辑。 */ (): void => move(-1) : undefined}
          redo={editable && history && history.index + 1 < history.entries.length ?
            /** 恢复撤销的顶点或图层。 */ (): void => move(1) : undefined} />
          : <div className={styles.empty}>
            {receipt ? <ShieldCheck size={32} /> :
              busy || waiting ? <LoaderCircle size={26} className={styles.spin} /> : <Camera size={28} />}
            <b>{receipt ? "已完成机位复核" : waiting ? "正在核实发布进度" :
              busy ? "正在读取授权画面…" : "定格不可用"}</b>
            {waiting && job && <ol aria-label="切换步骤" className={styles.schedule}>
              <li data-reached>等待窗口</li>
              <li data-reached={job.state !== "queued"}>切换计划</li>
              <li data-reached={job.state === "waiting"}>核验观测</li>
            </ol>}
            {job && <JobNotice job={job} />}
            {error && <button type="button" onClick={renew}>
              <RefreshCw size={15} />{access.conflict ? "读取最新版本" : "重新核实"}</button>}
          </div>}
        {frame && <p className={styles.hint}>{compare ? "正在对照当前规则，返回草稿后可继续编辑。" :
          maintenance ? "维护中的新视角。退出标定不会恢复分析或解除维护。" :
            active && tool === "rect" ? "拖动对角线绘制矩形。松开后可调整顶点。" :
            active?.kind === "line" ? "拖动端点调整角度，拖动线身整体移动。仅穿过实线的轨迹参与计数。" :
            sketching ? "点选轮廓，点首点、双击或按回车结束。按 Esc 取消拖动。" :
            active ? "拖动内部可整体移动，点击边或加号插点，点选顶点后可拖动、微调或删除。" :
              "画面已按当前规则遮挡。编辑和保存草稿不会中断分析。"}</p>}
      </section>
      <aside className={styles.side} aria-label="标定工具">
        <div className={styles.body}>
          {job && frame && <JobNotice job={job} />}
          {frame && stale && history && <div className={styles.notice} role="alert" data-alert>
            <b>另一终端已保存或基础计划已变化</b>
            {saved && <p>{changes(history.entries[history.index].geometry, saved.geometry).join("、") || "草稿依据已更新。"}</p>}
            <button type="button" onClick={/** 必须显式放弃旧编辑，不自动将冲突版本合并。 */ (): void => {
              setHistory(null); choose(null); invalidate();
            }}>放弃本地修改，使用最新版本</button>
          </div>}
          {!!frame && draft && !matching && !applied && !stale && !dirty && <p className={styles.warning}>
            原草稿基于其他修订。当前展示新计划，须重新核对机位并编辑保存。</p>}
          {maintenance && frame && !matching && <p className={styles.warning}>
            新视角只保留原隐私遮挡，请核对遮挡并按当前画面重新标定。</p>}
          {frame && drawing ? steps.map(/** 一次可展开一个业务组，也允许全部收起。 */ ({ id, label, Icon }): JSX.Element | null => {
            if (!canEdit && id !== "review") return null;
            const expanded = step === id;
            return <section key={id} className={styles.fold}>
              <button type="button" disabled={busy} aria-expanded={expanded} aria-label={label}
                onClick={/** 切换或收起当前工具。 */ (): void => go(expanded ? null : id)}>
                <Icon size={17} />{label}<span className={styles.grow} /><ChevronDown size={16} />
              </button>
              {expanded && (id === "review" ? <div className={styles.tools}>
                {issues.map(/** 本地问题按图层顺序列出，只有支持编辑时才显示定位。 */ (issue, index): JSX.Element =>
                  <div key={index} className={styles.problem} data-warning={issue.warning} aria-live="polite">
                    <p><CircleAlert size={16} /> {issue.message}</p>
                    {canEdit && <button type="button" disabled={disabled}
                      onClick={/** 返回该图层修改。 */ (): void => locate(issue)}>定位问题</button>}
                  </div>)}
                <Review before={frame.geometry} after={drawing.geometry}
                  preview={preview} rollback={!maintenance && editable && frame.rollback ? /** 回退只合并经过本机筛选的旧几何。 */ (): void => {
                    if (frame.rollback) edit({ geometry: frame.rollback, names: {} });
                  } : undefined} />
                  {drawing.geometry.door && <p>请核对进店方向。箭头应从蓝色门外指向绿色门内。</p>}
                  <div className={styles.row}>
                    <button type="button" disabled={disabled || dirty || !matching || compare}
                      onClick={/** 整计划只检查当前保存的版本。 */ (): void => { void validate(); }}>预检</button>
                    {canEdit && !submitted && <button type="button" className={styles.primary}
                      disabled={disabled || !preview?.changed || dirty || !matching || compare}
                      onClick={/** 提交复核不触发正式切换。 */ (): void => { void execute("submit", drawing); }}>
                      提交复核</button>}
                    {canPublish && (submitted || !canEdit) && <button type="button" className={styles.primary}
                      disabled={disabled || !submitted || !preview?.changed || compare}
                      onClick={/** 口令确认只对应这一版预检。 */ (): void => setApproval(frame.frameRef)}>核准发布</button>}
                  </div>
                  {status.canPublish && !canPublish && <p role="alert">核准发布需要门店绑定覆盖整份计划，请联系安装人员核对。</p>}
                  {canEdit && submitted && preview?.changed && <>
                    <p>如切换时间已变，请重新提交最新预检结果。</p>
                    <button type="button" disabled={disabled || compare} onClick={/** 切换边界改变后重新绑定候选摘要。 */ (): void => {
                      void execute("submit", drawing);
                    }}>重新提交复核</button>
                  </>}
                </div> :
                  <fieldset className={styles.tools} disabled={!editable}>
                    <Tools step={id} channel={channel} approved={frame.geometry} drawing={drawing}
                      active={layer} choose={choose} edit={edit} tool={tool} sketching={sketching}
                      assist={assist} setAssist={setAssist} hidden={hidden}
                      toggle={/** 显隐仅改变本次画面，不写入草稿。 */ (key): void => setHidden(hidden.includes(key) ?
                        hidden.filter(/** 显示刚刚点选的区域。 */ (value): boolean => value !== key) : [...hidden, key])} />
                  </fieldset>)}
            </section>;
          }) : receipt ? <>
              <h2>维护取景已结束</h2>
              <p>原定格已清除。本任务仅显示发布回执，查看新画面请返回门店监控。</p>
            </> : <>
              <h2>{waiting ? "发布中" : "请先核对画面"}</h2>
              <p>{waiting ? "本次标定已提交给本机服务。切换期间请勿调整机位，关闭页面后可重新进入查询。" :
                resume ? "画面不可用，可续存原有草稿。请重新定格后再编辑或发布。" :
                  "仅允许在当前授权和定格有效时进行标定。重新读取不会启动设备或客流分析。"}</p>
              {waiting && <>
                <h2>如何判断已生效</h2>
                <p>切换后需核对新修订、机位画面和观测记录。原来未运行分析的通道会保持停用。</p>
                <p>原有热度会重新积累。若客流共享失效，请在门店管理重新核准配对。</p>
              </>}
            </>}
        </div>
      </aside>
    </div>
    {error && <div role="alert" className={styles.error}><CircleAlert size={16} />{error}</div>}
    <footer className={styles.footer}>
      <span role="status">{draft ? "草稿 v" + draft.version + " · " + clock(draft.updatedAt) : "尚未保存草稿"}
        {submitted && !canPublish && "　等待管理员核准"}</span>
      {!waiting && !receipt && <div className={styles.row}>
        {canEdit && <button type="button" className={styles.primary} disabled={!canSave}
          onClick={/** 允许保存尚未闭合的几何。 */ (): void => { void save(); }}><Save size={15} />保存草稿</button>}
        {onPreview && !maintenance && <button type="button" disabled={disabled || dirty || !matching || compare}
          title={dirty || !matching ? "请先保存草稿" : "在原监控窗口中查看"}
          onClick={/** 只交付已保存且匹配本次画面的草稿，不传递定格图像。 */ (): void => {
            if (draft && frame && matching && !dirty && !disabled) requestLeave(
              /** 对照前监控墙仍须复核最新权限和草稿版本。 */ (): void =>
                onPreview(draft, { version: frame.version, frameRef: frame.frameRef }));
          }}><Eye size={15} />预览草稿</button>}
      </div>}
    </footer>
    {dialog}

    {frame && preview && submitted && canPublish && drawing && approval === frame.frameRef &&
      <Approval report={preview} maintenance={maintenance} busy={busy}
        close={/** 清除本次确认意图。 */ (): void => setApproval(null)}
        publish={/** 仅交给本次发布请求。 */ (password): Promise<boolean> => execute("publish", drawing, password)} />}
  </div>;
}
