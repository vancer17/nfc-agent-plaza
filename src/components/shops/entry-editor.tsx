/** 门店顾客入口、二维码和可选的第三方评价平台。 */
"use client";

import { useState } from "react";
import { MapPin, Pencil, Plus } from "lucide-react";
import { merchantExperienceHref } from "@/components/agent-experience/merchant-experience";
import { workspaceAppHref } from "@/components/merchant-shell/navigation-items";
import type { NfcCard, ReviewPlatform } from "@/domain/a1/schema";
import { isShopAppOpen, POINT_TYPE_LABELS, type ShopApp, type ShopConfig } from "@/domain/shops";
import { memberRules } from "@/domain/a3/member";
import { APPLICATIONS } from "./shop-admin";
import { createAnonymousId } from "@/lib/anonymous-id";
import { CustomerShareActions, WorkspaceExperienceLink } from "./storefront-links";
import styles from "./stores.module.css";

const PLATFORMS: Record<ReviewPlatform, string> = { dianping: "大众点评", meituan: "美团" };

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
  const memberQuestions = shop.enabledApps.includes("a3") ? memberRules(shop.merchant.category) : null;
  const openApps = APPLICATIONS.filter(app => isShopAppOpen(saved, app.id));

  function selectApp(id: ShopApp, enabled: boolean) {
    const enabledApps = enabled ? [...shop.enabledApps, id] : shop.enabledApps.filter(app => app !== id);
    onChange({ ...shop, enabledApps });
  }

  function update(pointId: string, patch: Partial<NfcCard>) {
    onChange({ ...shop, cards: shop.cards.map((entry) => entry.pointId === pointId ? { ...entry, ...patch } : entry) });
  }

  function updateTarget(platform: ReviewPlatform, url: string) {
    const current = shop.merchant.reviewTargets.find((target) => target.platform === platform);
    const targets = shop.merchant.reviewTargets.filter((target) => target.platform !== platform);
    if (url) targets.push({ ...current, id: current?.id ?? createAnonymousId(), platform, displayName: PLATFORMS[platform], webUrl: url });
    onChange({ ...shop, merchant: { ...shop.merchant, reviewTargets: targets } });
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
      <summary>预览入会问答</summary>
      <ol>{[memberQuestions.frequency, memberQuestions.preference].map(({ question, options }) =>
        <li key={question}><strong>{question}</strong>
          <ul>{options.map(option => <li key={option.id}>{option.label}</li>)}</ul>
        </li>)}</ol>
    </details>}
    {shop.enabledApps.includes("a2") && <label className={styles.field}>出片样片
      <select value={shop.a2SamplePack ?? ""} onChange={event => onChange({ ...shop, a2SamplePack: event.target.value === "noodle" ? "noodle" : null })}>
        <option value="">仅使用顾客个人素材</option>
        <option value="noodle">平台原创 · 面馆插画样片（适合餐饮门店）</option>
      </select>
    </label>}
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
          <div className={styles.pointLabel}><MapPin size={17} aria-hidden="true" /><strong>{card.pointLabel || "新点位"}</strong><small>{POINT_TYPE_LABELS[card.pointType]}</small></div>
          <button className={styles.textAction} type="button" aria-expanded={editingPoint === card.pointId} onClick={() => setEditingPoint(editingPoint === card.pointId ? null : card.pointId)}>
            <Pencil size={14} aria-hidden="true" />{editingPoint === card.pointId ? "收起编辑" : "编辑点位"}
          </button>
        </div>
        {editingPoint === card.pointId && <div className={styles.grid}>
          <label className={styles.field}>点位名称<input maxLength={60} value={card.pointLabel} placeholder="例如：门店入口" onChange={(e) => update(card.pointId, { pointLabel: e.target.value })} /></label>
          <label className={styles.field}>点位类型<select value={card.pointType} onChange={(e) => update(card.pointId, { pointType: e.target.value as NfcCard["pointType"] })}>{Object.entries(POINT_TYPE_LABELS).filter(([value]) => value !== "online").map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></label>
        </div>}
        {active && <EntryLink key={saved.enabledApps.join("-")} card={active} available={openApps} />}
        {editingPoint === card.pointId && shop.cards.length > 1 && <button type="button" className={styles.subtleDanger} onClick={() => onChange({ ...shop, cards: shop.cards.filter((entry) => entry.pointId !== card.pointId) })}>移除此点位</button>}
      </div>;
    })}
  </section><details className={styles.platformConfig}>
    <summary>第三方评价平台（选填）</summary>
    <div className={styles.platformBody}><p className={styles.hint}>顾客确认并复制草稿后，可前往已配置的门店页面。</p>
    {(Object.keys(PLATFORMS) as ReviewPlatform[]).map((platform) => <label key={platform} className={styles.field}>{PLATFORMS[platform]}门店链接<input type="url" placeholder="https://" value={shop.merchant.reviewTargets.find((entry) => entry.platform === platform)?.webUrl ?? ""} onChange={(e) => updateTarget(platform, e.target.value)} /></label>)}
    </div>
  </details></div>;
}
