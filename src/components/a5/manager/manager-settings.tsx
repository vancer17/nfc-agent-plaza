/** A5 经营者工作台。当前表单、已存草稿和顾客可访问的版本相互独立。 */
"use client";

import { useRef, useState, type ReactElement } from "react";
import Link from "next/link";
import dynamic from "next/dynamic";
import { useRouter } from "next/navigation";
import { Headset, ChevronRight, CirclePause, MapPin, Plus, Store, Trash2 } from "lucide-react";
import { XiaoheAvatar, type AvatarControl } from "@/components/a5/call/avatar/xiaohe-avatar";
import { merchantExperienceHref } from "@/components/agent-experience/merchant-experience";
import { ConfirmDialog } from "@/components/merchant-shell/confirm-dialog";
import { workspaceAppHref } from "@/components/merchant-shell/navigation-items";
import { useUnsavedGuard } from "@/components/merchant-shell/use-unsaved-guard";
import { errorText, shopRequest } from "@/components/shops/shop-admin";
import { profileSchema, type A5Settings, type A5Profile } from "@/domain/a5/types";
import type { ShopConfig } from "@/domain/shops";
import { ProjectOptions, type ItemOption } from "./project-options";
import field from "@/components/shops/stores.module.css";
import styles from "./manager.module.css";

const PreviewCall = dynamic(/** 试用时再加载通话与麦克风代码。 */ () =>
  import("./preview-call").then(/** 使用预览专属模态窗口。 */ module => module.PreviewCall));

type Section = "profile" | "projects" | "points";
type Update = "draft" | "publish" | "remove";

/** 服务端只投影可用于本次接待编辑的资料与名称。 */
interface ManagerProps {
  stores: Array<{ id: string; name: string }>;
  shop: Pick<ShopConfig["merchant"], "id" | "name" | "address" | "businessHours" | "description"> & {
    status: ShopConfig["status"];
    items: ItemOption[];
    points: Array<Pick<ShopConfig["cards"][number], "pointId" | "pointLabel" | "cardId">>;
  };
  initial: A5Settings;
}

/** FAQ 中的提问与回答必须成对保存，未填完的内容只留在当前页面。 */
function Questions({ faqs, change }: {
  faqs: A5Profile["faqs"]; change: (faqs: A5Profile["faqs"]) => void;
}): ReactElement {
  /** 本地操作不更改其余问答。 */
  function update(index: number, patch: Partial<A5Profile["faqs"][number]>): void {
    const next = faqs.slice();
    next[index] = { ...next[index], ...patch };
    change(next);
  }
  return <section className={field.section}>
    <div className={styles.line}>
      <h2>常见问题</h2>
      <button type="button" className={field.textAction} disabled={faqs.length >= 30}
        onClick={/** 提供一组空白问答。 */ () => change([...faqs, { question: "", answer: "" }])}>
        <Plus size={16} aria-hidden="true" />添加问答
      </button>
    </div>
    {faqs.length === 0 && <p className={field.hint}>可补充顾客常问的流程、注意事项或服务范围。</p>}
    {faqs.map(/** 每行受控输入，顺序随商户编辑。 */ (faq, index) => <div className={styles.faq} key={index}>
      <div className={styles.line}><strong>问答 {index + 1}</strong>
        <button className={field.subtleDanger} type="button" aria-label={"移除问答 " + (index + 1)}
          onClick={/** 只从表单中去掉对应行。 */ () => change(faqs.filter((_, i) => i !== index))}>
          <Trash2 size={15} aria-hidden="true" />移除
        </button>
      </div>
      <label className={field.field}>问题
        <input value={faq.question} maxLength={120} placeholder="顾客会怎么问？"
          onChange={/** 更新问题。 */ event => update(index, { question: event.target.value })} />
      </label>
      <label className={field.field}>回答
        <textarea value={faq.answer} rows={2} maxLength={500} placeholder="填写可以向顾客说明的内容"
          onChange={/** 更新回答。 */ event => update(index, { answer: event.target.value })} />
      </label>
    </div>)}
  </section>;
}

/** 切换门店由服务端重新鉴权，预览与正式访问分别读取草稿和公开版本。 */
export function ManagerSettings({ stores, shop, initial }: ManagerProps): ReactElement {
  const router = useRouter();
  const [saved, setSaved] = useState(initial);
  const [form, setForm] = useState(initial.profile);
  const [section, setSection] = useState<Section>("profile");
  const [pointId, setPointId] = useState("");
  const [busy, setBusy] = useState<Update>();
  const [preview, setPreview] = useState<A5Profile>();
  const [confirmStop, setConfirmStop] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const submitting = useRef(false);
  const avatar = useRef<AvatarControl>(null);
  const changed = JSON.stringify(form) !== JSON.stringify(saved.profile);
  const leave = useUnsavedGuard(busy ? "正在保存接待资料，确定要离开吗？" : changed ? "接待资料尚未保存，离开将丢失本次修改。继续离开？" : "");
  const editor = "/merchant/stores/" + encodeURIComponent(shop.id);
  const ready = shop.status === "active" && shop.points.length > 0;
  const active = saved.published && ready;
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
    setSection(issue?.[0] === "items" ? "projects" : issue?.[0] === "points" ? "points" : "profile");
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

  return <div className={`b-workspace-page ${styles.page}`}>
    <header className="b-page-header">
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
      </label>
    </header>
    {!ready && <p className={styles.alert}>当前可编辑草稿，正式接待需要先发布门店并保留实体点位。 <Link href={editor}>前往门店管理</Link></p>}
    <div className={styles.layout}>
      <fieldset disabled={!!busy} className={field.panel}>
        <div className={styles.tabs} role="group" aria-label="接待设置">
          <button type="button" aria-pressed={section === "profile"}
            onClick={/** 介绍和问答。 */ () => setSection("profile")}>接待资料</button>
          <button type="button" aria-pressed={section === "projects"}
            onClick={/** 选用本店项目。 */ () => setSection("projects")}>项目与价格</button>
          <button type="button" aria-pressed={section === "points"}
            onClick={/** 设置位置说明。 */ () => setSection("points")}>点位指引</button>
        </div>
        {section === "profile" && <>
          <div className={styles.line}>
            <h2>门店介绍</h2>
            {shop.description && !form.introduction && <button className={field.textAction} type="button"
              onClick={/** 明确选择后才复制现有简介。 */ () => edit({ introduction: shop.description })}>带入门店简介</button>}
          </div>
          <p className={field.hint}>填写小禾可以向顾客介绍的内容。不需要设置项目或价格。</p>
          <label className={field.field}>经营内容
            <textarea rows={4} maxLength={1000} placeholder="介绍本店是做什么的，能帮顾客解决什么问题。"
              value={form.introduction} onChange={/** 更新公开介绍。 */ event => edit({ introduction: event.target.value })} />
          </label>
          <label className={field.field}>到店指引
            <textarea rows={3} maxLength={1000} placeholder="选填，例如首次到店流程、在哪里找店员。"
              value={form.guidance} onChange={/** 更新公开指引。 */ event => edit({ guidance: event.target.value })} />
          </label>
          <div className={styles.inherit}>
            <div className={styles.line}><h3>沿用门店资料</h3><Link href={editor} className={field.textAction}>
              编辑门店<ChevronRight size={15} aria-hidden="true" /></Link></div>
            <label className={styles.check}>
              <input type="checkbox" checked={form.showAddress} disabled={!shop.address && !form.showAddress}
                onChange={/** 用本店现有地址回答。 */ event => edit({ showAddress: event.target.checked })} />
              <span>门店地址<small>{shop.address || "门店暂未填写"}</small></span>
            </label>
            <label className={styles.check}>
              <input type="checkbox" checked={form.showHours} disabled={!shop.businessHours && !form.showHours}
                onChange={/** 用本店现有营业时间回答。 */ event => edit({ showHours: event.target.checked })} />
              <span>营业时间<small>{shop.businessHours || "门店暂未填写"}</small></span>
            </label>
          </div>
          <Questions faqs={form.faqs} change={/** 回写问答草稿。 */ faqs => edit({ faqs })} />
        </>}
        {section === "projects" && <>
          <div className={styles.line}><h2>接待项目 · 已选 {form.items.length}</h2>
            <Link className={field.textAction} href={editor + "#store-catalog"}>管理项目<ChevronRight size={15} aria-hidden="true" /></Link>
          </div>
          <p className={field.hint}>{shop.items.length
            ? "选中的名称、类型与公开主图将供小禾介绍。可另填说明和报价。"
            : "本店尚无项目，可直接使用门店资料接待顾客。"}</p>
          {shop.items.length > 0 && <label className={styles.check}>
            <input type="checkbox" checked={form.allowSelection}
              onChange={/** 决定是否允许顾客整理项目意向。 */ event => edit({ allowSelection: event.target.checked })} />
            <span>允许顾客整理意向<small>只供到店沟通，不会下单或预约。</small></span>
          </label>}
          <ProjectOptions options={shop.items} items={form.items} onChange={/** 更新当前授权项目。 */ items => edit({ items })} />
        </>}
        {section === "points" && <>
          <div className={styles.line}><h2>点位专属说明</h2>
            <Link className={field.textAction} href={editor + "#store-entries"}>管理点位<ChevronRight size={15} aria-hidden="true" /></Link>
          </div>
          <p className={field.hint}>顾客碰卡时，小禾会结合该位置的说明接待。留空则只使用通用资料。</p>
          <label className={field.field}>选择点位
            <select value={pointId} onChange={/** 与右侧预览共用当前点位。 */ event => setPointId(event.target.value)}>
              <option value="">线上门店</option>
              {shop.points.map(/** 按实体点位标识选择。 */ point =>
                <option key={point.pointId} value={point.pointId}>{point.pointLabel}</option>)}
            </select>
          </label>
          {selected ? <label className={field.field}>{selected.pointLabel} · 专属说明
            <textarea rows={5} maxLength={500} value={pointNote} placeholder="介绍这个位置的设施或使用方式。"
              onChange={/** 当前点位独立编辑。 */ event => editPoint(event.target.value)} />
          </label> : <p className={styles.note}>线上入口使用「接待资料」中的到店指引。</p>}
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
          <span><MapPin size={15} aria-hidden="true" />{selected?.pointLabel ?? "线上门店"}</span>
          <p>{form.faqs.length} 组问答 · {form.items.length} 个项目</p>
          <button type="button" className="b-button-primary" disabled={!!busy} aria-haspopup="dialog"
            onClick={/** 使用未发布的当前表单，预览不记顾客访问。 */ () => {
              const profile = checkedProfile();
              if (profile) setPreview(profile);
            }}>
            <Headset size={16} aria-hidden="true" />预览接待
          </button>
          <p className={styles.previewNote}>试用当前草稿，不记录顾客访问。</p>
          {active && <div className={styles.live}>
            <Link href={merchantExperienceHref(shop.id, selected?.cardId, "a5")} prefetch={false} className={field.textAction}>
              体验已发布版本<ChevronRight size={15} aria-hidden="true" />
            </Link>
            <p>正式体验会记录访问和实际操作。</p>
          </div>}
        </div>
      </aside>
    </div>
    <div className={field.saveBar}>
      {error && <p className={field.error} role="alert">{error}</p>}
      {notice && <p className={field.notice} role="status">{notice}</p>}
      <div className={styles.line}>
        <div className={field.actions}>
          {saved.published && <button className={field.subtleDanger} type="button" disabled={!!busy}
            onClick={/** 停用时要求明确确认。 */ () => setConfirmStop(true)}>
            <CirclePause size={15} aria-hidden="true" />停用接待</button>}
          <small>{changed ? "有未保存的修改" : saved.hasChanges ? "草稿待发布" : saved.published ? "资料已发布" : "仅商家可见"}</small>
        </div>
        <div className={field.actions}>
          <button type="button" className="b-button-secondary" disabled={!!busy || !changed}
            onClick={/** 保存到本店草稿。 */ () => void save("draft")}>{busy === "draft" ? "保存中…" : "保存草稿"}</button>
          <button type="button" className="b-button-primary" disabled={!!busy || !ready || (active && !saved.hasChanges && !changed)}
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
