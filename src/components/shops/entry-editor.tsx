/** 门店顾客入口、二维码和可选的第三方评价平台。 */
"use client";

import { useState } from "react";
import { MapPin, Pencil, Plus } from "lucide-react";
import { merchantExperienceHref } from "@/components/agent-experience/merchant-experience";
import { workspaceAppHref } from "@/components/merchant-shell/navigation-items";
import { REVIEW_PLATFORM_PRESETS, type ReviewPlatformPreset } from "@/config/review-platforms";
import type { NfcCard, ReviewTarget } from "@/domain/a1/schema";
import {
  isShopAppOpen, normalizedPointType, POINT_TYPE_OPTIONS, pointTypeLabel, type ShopApp, type ShopConfig,
} from "@/domain/shops";
import { DEFAULT_MEMBER_PREFERENCE, memberRules } from "@/domain/a3/member";
import type { MemberPreference } from "@/domain/shops";
import { APPLICATIONS } from "./shop-admin";
import { createAnonymousId } from "@/lib/anonymous-id";
import { CustomerShareActions, WorkspaceExperienceLink } from "./storefront-links";
import styles from "./stores.module.css";

/** 两种身份共用当前选择的点位和服务，只有公开地址能复制或扫码。 */
function EntryLink({ card, available }: { card: NfcCard; available: ReadonlyArray<(typeof APPLICATIONS)[number]> }) {
  const [selected, setSelected] = useState<string>("");
  const destination = available.find(app => app.id === selected);
  const name = destination?.name ?? "门店首页";
  const endpoint = "/api/stores/entry/" + card.cardId + "/share" + (destination ? "?app=" + destination.id : "");
  const experience = destination
    ? workspaceAppHref(destination.id, card.merchantId, card.cardId)
    : merchantExperienceHref(card.merchantId, card.cardId);
  return <div className={styles.entryLink} role="group" aria-label={"点位入口 · " + card.pointLabel}>
    <div className={styles.pointLaunch}>
      <label className={styles.field}>体验与分享入口
        <select value={destination?.id ?? ""} onChange={event => setSelected(event.target.value)}>
          <option value="">门店首页</option>
          {available.map(app => <option value={app.id} key={app.id}>{app.name}</option>)}
        </select>
      </label>
      <WorkspaceExperienceLink href={experience} />
    </div>
    <CustomerShareActions key={endpoint} endpoint={endpoint} destination={name} qrLabel="显示二维码" />
  </div>;
}

/** 仅已保存且已启用的入口可打开；未保存的点位在保存后获得短码。 */
export function EntryEditor({ shop, saved, onChange }: { shop: ShopConfig; saved: ShopConfig; onChange: (next: ShopConfig) => void }) {
  const [editingPoint, setEditingPoint] = useState<string | null>(null);
  const memberQuestions = shop.enabledApps.includes("a3") ? memberRules(shop.memberPreference) : null;
  const memberPreference = shop.memberPreference ?? DEFAULT_MEMBER_PREFERENCE;
  const openApps = APPLICATIONS.filter(app => isShopAppOpen(saved, app.id));
  const presetIds = new Set(REVIEW_PLATFORM_PRESETS.map((preset) => preset.id));
  const customTargets = shop.merchant.reviewTargets.filter((target) => !presetIds.has(target.platform));

  function selectApp(id: ShopApp, enabled: boolean) {
    const enabledApps = enabled ? [...shop.enabledApps, id] : shop.enabledApps.filter(app => app !== id);
    onChange({ ...shop, enabledApps });
  }

  function update(pointId: string, patch: Partial<NfcCard>) {
    onChange({ ...shop, cards: shop.cards.map((entry) => entry.pointId === pointId ? { ...entry, ...patch } : entry) });
  }

  function updateTarget(preset: ReviewPlatformPreset, url: string) {
    const current = shop.merchant.reviewTargets.find((target) => target.platform === preset.id);
    const targets = shop.merchant.reviewTargets.filter((target) => target.platform !== preset.id);
    if (url.trim()) targets.push({
      ...current, id: current?.id ?? createAnonymousId(), platform: preset.id, displayName: preset.name,
      webUrl: url.trim(), appUrl: current?.appUrl ?? preset.appUrl,
    });
    onChange({ ...shop, merchant: { ...shop.merchant, reviewTargets: targets } });
  }

  /** 添加自定义评价平台，使用独立稳定标识而不是把商户名称当作键。 */
  function addCustomTarget() {
    const platform = "custom-" + createAnonymousId().slice(0, 24);
    onChange({ ...shop, merchant: { ...shop.merchant, reviewTargets: [
      ...shop.merchant.reviewTargets,
      { id: createAnonymousId(), platform, displayName: "", webUrl: "" },
    ] } });
  }

  /** 更新一条自定义评价平台的展示名、网页地址或 App 跳转地址。 */
  function updateCustomTarget(id: string, patch: Partial<ReviewTarget>) {
    onChange({ ...shop, merchant: { ...shop.merchant, reviewTargets:
      shop.merchant.reviewTargets.map((target) => target.id === id ? { ...target, ...patch } : target) } });
  }

  /** 删除一条自定义评价平台。 */
  function removeCustomTarget(id: string) {
    onChange({ ...shop, merchant: { ...shop.merchant, reviewTargets:
      shop.merchant.reviewTargets.filter((target) => target.id !== id) } });
  }

  /** 写入门店自定义偏好问题；省略时仍使用通用默认题。 */
  function updateMemberPreference(next: MemberPreference) {
    onChange({ ...shop, memberPreference: next });
  }

  /** 新增一个偏好选项，数量控制在 2 至 6 项。 */
  function addMemberOption() {
    if (memberPreference.options.length >= 6) return;
    updateMemberPreference({ ...memberPreference, options: [
      ...memberPreference.options,
      { id: "option-" + createAnonymousId().slice(0, 20), label: "新选项" },
    ] });
  }

  /** 删除一个偏好选项，保留至少两项以保证单选题成立。 */
  function removeMemberOption(id: string) {
    if (memberPreference.options.length <= 2) return;
    updateMemberPreference({ ...memberPreference, options: memberPreference.options.filter((option) => option.id !== id) });
  }

  return <div className={styles.stack}><section className={styles.panel}>
    <h2>应用开放情况</h2>
    <p className={styles.hint}>勾选要向顾客开放的应用，发布门店或保存修改后生效。</p>
    <div className={styles.appChoices}>{APPLICATIONS.map(app => {
      const configured = saved.enabledApps.includes(app.id);
      const checked = shop.enabledApps.includes(app.id);
      let state = isShopAppOpen(saved, app.id) ? "已开放" : "未启用";
      if (configured !== checked) state = "待保存";
      else if (configured && saved.status === "paused") state = "已暂停";
      else if (configured && saved.status === "draft") state = "待发布";
      return <label className={styles.appChoice} key={app.id}>
        <input type="checkbox" aria-label={app.name} checked={checked} onChange={event => selectApp(app.id, event.target.checked)} />
        <span>{app.name}</span><small data-state={state}>{state}</small>
      </label>;
    })}</div>
    {memberQuestions && <details className={styles.questionPreview}>
      <summary>入会偏好问题设置</summary>
      <div className={styles.questionEditor}>
        <p className={styles.hint}>到店频率问题保持通用；偏好题可按门店实际关注点自定义 2 至 6 个选项。</p>
        <label className={styles.field}>偏好问题<input maxLength={80} value={memberPreference.question} onChange={(event) => updateMemberPreference({ ...memberPreference, question: event.target.value })} /></label>
        <div className={styles.questionOptions}>{memberPreference.options.map((option, index) => <div key={option.id}>
          <input aria-label={`偏好选项 ${index + 1}`} maxLength={80} value={option.label} onChange={(event) => updateMemberPreference({
            ...memberPreference,
            options: memberPreference.options.map((entry) => entry.id === option.id ? { ...entry, label: event.target.value } : entry),
          })} />
          <button type="button" className={styles.subtleDanger} disabled={memberPreference.options.length <= 2} onClick={() => removeMemberOption(option.id)}>移除</button>
        </div>)}</div>
        <button type="button" className="b-button-secondary" disabled={memberPreference.options.length >= 6} onClick={addMemberOption}>添加偏好选项</button>
      </div>
    </details>}
  </section><section className={styles.panel}>
    <div className={styles.entryHeading}><h2>顾客入口 <small>{shop.cards.length} 个点位</small></h2>
      <button type="button" className="b-button-secondary" onClick={() => {
        const pointId = createAnonymousId();
        onChange({ ...shop, cards: [...shop.cards, { cardId: "", merchantId: shop.merchant.id, pointId, pointType: "entrance", pointLabel: "" }] });
        setEditingPoint(pointId);
      }}><Plus size={15} />添加点位</button>
    </div>
    <p className={styles.hint}>{saved.status === "active" ? "体验和分享使用已保存的点位与服务，实际提交会留下记录。"
      : saved.status === "paused" ? "恢复门店后，可体验和分享各点位的顾客入口。" : "发布门店后，可体验和分享各点位的顾客入口。"}</p>
    {shop.cards.map((card) => {
      const active = saved.status === "active" && saved.cards.find((entry) => entry.pointId === card.pointId);
      return <div className={styles.entry} key={card.pointId}>
        <div className={styles.entryHeading}>
          <div className={styles.pointLabel}><MapPin size={17} aria-hidden="true" /><strong>{card.pointLabel || "新点位"}</strong><small>{pointTypeLabel(card.pointType)}</small></div>
          <button className={styles.textAction} type="button" aria-expanded={editingPoint === card.pointId} onClick={() => setEditingPoint(editingPoint === card.pointId ? null : card.pointId)}>
            <Pencil size={14} aria-hidden="true" />{editingPoint === card.pointId ? "收起编辑" : "编辑点位"}
          </button>
        </div>
        {editingPoint === card.pointId && <div className={styles.grid}>
          <label className={styles.field}>点位名称<input maxLength={60} value={card.pointLabel} placeholder="例如：门店入口" onChange={(e) => update(card.pointId, { pointLabel: e.target.value })} /></label>
          <label className={styles.field}>点位类型<select value={normalizedPointType(card.pointType)} onChange={(e) => update(card.pointId, { pointType: e.target.value as NfcCard["pointType"] })}>{POINT_TYPE_OPTIONS.map(({ value, label }) => <option key={value} value={value}>{label}</option>)}</select></label>
        </div>}
        {active && <EntryLink key={saved.enabledApps.join("-")} card={active} available={openApps} />}
        {editingPoint === card.pointId && shop.cards.length > 1 && <button type="button" className={styles.subtleDanger} onClick={() => onChange({ ...shop, cards: shop.cards.filter((entry) => entry.pointId !== card.pointId) })}>移除此点位</button>}
      </div>;
    })}
  </section><details className={styles.platformConfig}>
    <summary>第三方评价平台（选填）</summary>
    <div className={styles.platformBody}><p className={styles.hint}>顾客确认并复制草稿后，可前往已配置的门店页面。内置平台只是快捷建议，也可以添加任意 HTTPS 页面。</p>
    {REVIEW_PLATFORM_PRESETS.map((preset) => <label key={preset.id} className={styles.field}>{preset.name}门店链接<input type="url" placeholder="https://" value={shop.merchant.reviewTargets.find((entry) => entry.platform === preset.id)?.webUrl ?? ""} onChange={(e) => updateTarget(preset, e.target.value)} /></label>)}
    {customTargets.map((target) => <div key={target.id} className={styles.customPlatform}>
      <label className={styles.field}>平台名称<input maxLength={40} value={target.displayName} placeholder="例如：品牌官网" onChange={(e) => updateCustomTarget(target.id, { displayName: e.target.value })} /></label>
      <label className={styles.field}>评价页面链接<input type="url" placeholder="https://" value={target.webUrl} onChange={(e) => updateCustomTarget(target.id, { webUrl: e.target.value })} /></label>
      <label className={styles.field}>App 跳转地址（选填）<input maxLength={256} placeholder="例如：brand://review" value={target.appUrl ?? ""} onChange={(e) => updateCustomTarget(target.id, { appUrl: e.target.value || undefined })} /></label>
      <button type="button" className={styles.subtleDanger} onClick={() => removeCustomTarget(target.id)}>移除自定义平台</button>
    </div>)}
    <button type="button" className="b-button-secondary" onClick={addCustomTarget}>添加自定义评价平台</button>
    </div>
  </details></div>;
}
