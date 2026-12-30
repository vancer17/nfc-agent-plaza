/** A5 经营者工作台。当前表单、已存草稿和顾客可访问的版本相互独立。 */
"use client";

import { useRef, useState, type ReactElement } from "react";
import Link from "next/link";
import dynamic from "next/dynamic";
import { useRouter } from "next/navigation";
import { ChevronDown, CirclePause, ExternalLink, Globe, Headset, MapPin, RefreshCw, RotateCcw, Store } from "lucide-react";
import { XiaoheAvatar, type AvatarControl } from "@/components/a5/call/avatar/xiaohe-avatar";
import { merchantExperienceHref } from "@/components/agent-experience/merchant-experience";
import { ConfirmDialog } from "@/components/merchant-shell/confirm-dialog";
import { workspaceAppHref } from "@/components/merchant-shell/navigation-items";
import { useUnsavedGuard } from "@/components/merchant-shell/use-unsaved-guard";
import { errorText, shopRequest } from "@/components/shops/shop-admin";
import { profileSchema, type A5Settings, type A5Profile } from "@/domain/a5/types";
import type { ShopConfig } from "@/domain/shops";
import { Questions } from "./questions";
import field from "@/components/shops/stores.module.css";
import styles from "./manager.module.css";

const PreviewCall = dynamic(/** 试用时再加载通话与麦克风代码。 */ () =>
  import("./preview-call").then(/** 使用预览专属模态窗口。 */ module => module.PreviewCall));

type Section = "profile" | "points";
type Update = "draft" | "publish" | "remove";

/** 服务端只投影可用于本次接待编辑的资料与名称。 */
interface ManagerProps {
  stores: Array<{ id: string; name: string }>;
  shop: Pick<ShopConfig["merchant"], "id" | "name" | "description"> & {
    status: ShopConfig["status"];
    hasInformation: boolean;
    points: Array<Pick<ShopConfig["cards"][number], "pointId" | "pointLabel" | "cardId">>;
  };
  initial: A5Settings;
}

/** 切换门店由服务端重新鉴权，预览与正式访问分别读取草稿和公开版本。 */
export function ManagerSettings({ stores, shop, initial }: ManagerProps): ReactElement {
  const router = useRouter();
  const [saved, setSaved] = useState(initial);
  const [form, setForm] = useState(initial.profile);
  const [section, setSection] = useState<Section>("profile");
  const [pointId, setPointId] = useState(shop.points[0]?.pointId ?? "");
  const [clearing, setClearing] = useState(false);
  const [busy, setBusy] = useState<Update>();
  const [preview, setPreview] = useState<A5Profile>();
  const [confirmStop, setConfirmStop] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const submitting = useRef(false);
  const avatar = useRef<AvatarControl>(null);
  const changed = JSON.stringify(form) !== JSON.stringify(saved.profile);
  const leave = useUnsavedGuard(busy ? "正在保存接待资料，确定要离开吗？" : changed ? "接待资料尚未保存，离开将丢失本次修改。继续离开？" : "");
  const ready = shop.status === "active" && shop.points.length > 0;
  const hasInformation = !!(shop.hasInformation || form.introduction.trim() || form.guidance.trim() || form.faqs.length);
  const active = saved.published && ready;
  const status = !hasInformation ? "请补充经营内容、到店指引或常见问题"
    : changed ? "有未保存的修改"
    : saved.hasChanges ? "草稿已保存，等待发布"
    : saved.published ? "资料已发布"
    : ready ? "资料已就绪，可直接开通" : "仅商家可见";
  const selected = shop.points.find(/** 空值为本店线上入口。 */ point => point.pointId === pointId);
  const pointNote = form.points.find(/** 按标识切换专属说明。 */ point => point.pointId === pointId)?.detail ?? "";

  /** 同一版本编辑时保留其他分区，修改后清除之前的保存反馈。 */
  function edit(patch: Partial<A5Profile>): void {
    setError("");
    setNotice("");
    setForm({ ...form, ...patch });
  }

  /** 按当前点位保存说明，清空时不保留无意义空记录。 */
  function editPoint(detail: string): void {
    const points = form.points.filter(/** 仅替换当前点位。 */ point => point.pointId !== pointId);
    if (detail) points.push({ pointId, detail });
    edit({ points });
  }

  /** 共用草稿、预览、发布的输入校验；未填完时切回对应编辑区。 */
  function checkedProfile(): A5Profile | null {
    const check = profileSchema.safeParse(form);
    if (check.success) return check.data;
    const issue = check.error.issues[0]?.path;
    setSection(issue?.[0] === "points" ? "points" : "profile");
    setError(issue?.[0] === "faqs" ? "请补全问答 " + (Number(issue[1]) + 1) + " 的问题与回答，或将其移除。" : "请核对当前分区的输入。");
    setNotice("");
    return null;
  }

  /** 用同一组版本号保护门店资料与接待配置。失败保留输入，停用不误存当前编辑。 */
  async function save(action: Update): Promise<void> {
    if (submitting.current) return;
    setConfirmStop(false);
    const remove = action === "remove";
    const profile = remove ? saved.profile : checkedProfile();
    if (!profile) return;
    setNotice("");
    setError("");
    setBusy(action);
    submitting.current = true;
    try {
      const { revision, shopVersion } = saved;
      const next = await shopRequest<A5Settings>("/api/a5/stores/" + encodeURIComponent(shop.id), {
        method: remove ? "DELETE" : "PUT",
        signal: AbortSignal.timeout(15_000),
        body: JSON.stringify(remove ? { revision, shopVersion } : { revision, shopVersion, publish: action === "publish", profile }),
      });
      setSaved(next);
      if (!remove) setForm(next.profile);
      setNotice(remove ? "已停用接待，草稿保留。" : action === "publish" ? "已发布，顾客可从本店入口找到小禾。" : "草稿已保存，顾客端未改变。");
    } catch (cause) {
      setError(cause instanceof TypeError || cause instanceof DOMException ? "网络连接中断，请核对保存结果后重试。" : errorText(cause));
    } finally {
      setBusy(undefined);
      submitting.current = false;
    }
  }

  // 两个分区共用同一选择，预览与已发布版本均跟随点位切换。
  const pointPicker = <div className={styles.picker}>
    <MapPin size={16} aria-hidden="true" />
    <select aria-label={section === "profile" ? "预览点位" : "选择点位"} value={pointId} disabled={!!busy}
      onChange={/** 只切换接待位置，不改变已有说明。 */ event => setPointId(event.target.value)}>
      <option value="">线上门店</option>
      {shop.points.map(/** 按实体点位标识选择。 */ point =>
        <option key={point.pointId} value={point.pointId}>{point.pointLabel}</option>)}
    </select>
    <ChevronDown size={15} aria-hidden="true" />
  </div>;

  return <div className={`b-workspace-page ${styles.page}`}>
    <header className={`b-page-header ${styles.heading}`}>
      <div className={field.titleRow}>
        <h1>碰卡 AI 店长</h1>
        <span className={field.status} data-state={active ? "active" : "draft"}>
          {active ? "接待中" : saved.published ? "门店已暂停" : "未开通"}
        </span>
      </div>
      <label className={styles.picker}>
        <Store size={17} aria-hidden="true" />
        <select aria-label="选择门店" value={shop.id} disabled={!!busy} onChange={/** 导航只使用已授权的门店 ID。 */ event => {
          if (leave()) router.push(workspaceAppHref("a5", event.target.value));
        }}>
          {stores.map(/** 经营者可以管理未发布门店的草稿。 */ store =>
            <option key={store.id} value={store.id}>{store.name}</option>)}
        </select>
        <ChevronDown size={15} aria-hidden="true" />
      </label>
    </header>
    {!ready && <p className={styles.alert}>当前可编辑草稿，正式接待需要先在门店管理发布门店并保留实体点位。</p>}
    <div className={styles.layout}>
      <fieldset disabled={!!busy} className={field.panel} aria-label="接待配置">
        <div className={styles.tabs} role="group" aria-label="接待设置">
          <button type="button" aria-pressed={section === "profile"}
            onClick={/** 介绍和问答。 */ () => setSection("profile")}>接待资料</button>
          <button type="button" aria-pressed={section === "points"}
            onClick={/** 设置位置说明。 */ () => setSection("points")}>点位指引</button>
        </div>
        {section === "profile" && <>
          <div>
            <h2>门店介绍</h2>
            <p className={styles.description}>小禾会自动使用门店已公开的地址、营业时间和项目。</p>
          </div>
          <div className={field.field}>
            <div className={styles.line}>
              <label htmlFor="a5-introduction">经营内容</label>
              {form.introduction ? <button type="button" className={field.textAction}
                onClick={/** 删除专用介绍，继续跟随门店管理中的简介。 */ () => edit({ introduction: "" })}>
                <RotateCcw size={14} aria-hidden="true" />恢复沿用
              </button> : <span className={styles.origin}><RefreshCw size={14} aria-hidden="true" />沿用门店简介</span>}
            </div>
            <textarea id="a5-introduction" rows={3} maxLength={1000} placeholder="介绍本店提供的商品或服务"
              value={clearing ? "" : form.introduction || shop.description}
              onChange={/** 允许在清空后连续输入，保留空值作为沿用标记。 */ event => {
                setClearing(!event.target.value);
                edit({ introduction: event.target.value === shop.description ? "" : event.target.value });
              }}
              onBlur={/** 离开空白编辑框时显示门店简介。 */ () => {
                setClearing(false);
                const trimmed = form.introduction.trim();
                if (form.introduction && (!trimmed || trimmed === shop.description)) edit({ introduction: "" });
              }} />
          </div>
          <label className={field.field}>
            <span>到店指引 <small>（选填）</small></span>
            <textarea rows={2} maxLength={1000} placeholder="例如，第一次来如何登记、在哪里找店员"
              value={form.guidance} onChange={/** 更新公开指引。 */ event => edit({ guidance: event.target.value })} />
          </label>
          <Questions faqs={form.faqs} change={/** 回写问答草稿。 */ faqs => edit({ faqs })} />
        </>}
        {section === "points" && <>
          <div>
            <h2>点位指引</h2>
            <p className={styles.description}>顾客碰卡时，小禾会结合当前位置回答。</p>
          </div>
          <div className={styles.position}>选择点位{pointPicker}</div>
          {selected && <label className={field.field}>
            <span>专属说明 <small>（选填）</small></span>
            <textarea rows={5} maxLength={500} value={pointNote} placeholder="描述这个位置的设施、使用方式或行走路线"
              onChange={/** 当前点位独立编辑。 */ event => editPoint(event.target.value)} />
          </label>}
          <div className={styles.note}>
            {selected ? <><MapPin size={16} aria-hidden="true" />
              <span>仅从「{selected.pointLabel}」碰卡进入时使用。留空时只使用全店的到店指引。</span>
            </> : <><Globe size={16} aria-hidden="true" />线上门店没有实体位置，小禾会沿用全店的到店指引。</>}
          </div>
        </>}
      </fieldset>
      <aside className={styles.aside} aria-label="小禾接待">
        <div className={styles.identity} onPointerMove={/** 预览也保留轻缓跟随。 */ event =>
          avatar.current?.follow(event.clientX, event.clientY)} onPointerLeave={/** 离开后缓慢回正。 */ () => avatar.current?.release()}>
          <div className={styles.avatar}>{!preview && <XiaoheAvatar ref={avatar} />}</div>
          <div><h2>你好呀，我是小禾</h2>
            <p>虚拟店长 · 软萌</p></div>
        </div>
        <div className={styles.summary}>
          {section === "profile" ? pointPicker :
            <span><MapPin size={15} aria-hidden="true" />{selected?.pointLabel ?? "线上门店"}</span>}
          <button type="button" className={styles.try} disabled={!!busy} aria-haspopup="dialog"
            onClick={/** 使用未发布的当前表单，预览不记顾客访问。 */ () => {
              const profile = checkedProfile();
              if (profile) setPreview(profile);
            }}>
            <Headset size={16} aria-hidden="true" />预览接待
          </button>
          <p>仅自己可见，不计顾客访问</p>
          {active && <Link href={merchantExperienceHref(shop.id, selected?.cardId, "a5")}
            title="正式体验会记录访问和实际操作" prefetch={false} className={field.textAction}>
            <ExternalLink size={15} aria-hidden="true" />体验已发布版本
          </Link>}
        </div>
      </aside>
    </div>
    <div className={`${field.saveBar} ${styles.footer}`}>
      {error && <p className={field.error} role="alert">{error}</p>}
      <div className={styles.line}>
        <div className={field.actions}>
          {saved.published && <button className={field.subtleDanger} type="button" disabled={!!busy}
            onClick={/** 停用时要求明确确认。 */ () => setConfirmStop(true)}>
            <CirclePause size={15} aria-hidden="true" />停用接待</button>}
          {notice && <p className={field.notice} role="status">{notice}</p>}
          {(!notice || changed) && <small>{status}</small>}
        </div>
        <div className={field.actions}>
          <button type="button" className="b-button-secondary" disabled={!!busy || !changed}
            onClick={/** 保存到本店草稿。 */ () => void save("draft")}>{busy === "draft" ? "保存中…" : "保存草稿"}</button>
          <button type="button" className="b-button-primary" disabled={!!busy || !ready || !hasInformation || (active && !saved.hasChanges && !changed)}
            onClick={/** 由服务端事务校验、发布并启用。 */ () => void save("publish")}>
            {busy === "publish" ? "发布中…" : active ? "发布更新" : "发布并开通"}
          </button>
        </div>
      </div>
    </div>
    {preview && <PreviewCall shopId={shop.id} shopName={shop.name} pointId={pointId}
      pointLabel={selected?.pointLabel} profile={preview} close={/** 不改动当前输入。 */ () => setPreview(undefined)} />}
    {confirmStop && <ConfirmDialog title="停用小禾接待？" confirmLabel="确认停用"
      onCancel={/** 保留公开版本。 */ () => setConfirmStop(false)}
      onConfirm={/** 撤下公开版本，保留草稿。 */ () => void save("remove")}>
      停用后，顾客将无法从「{shop.name}」的线上入口或实体点位与小禾通话。接待资料仍会保留。
    </ConfirmDialog>}
  </div>;
}
