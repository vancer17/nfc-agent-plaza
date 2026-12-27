/** 提供整店恢复或跨版本差异核对，所有旧值仅来自同一经营范围。 */
import { pointTypeLabel, SHOP_APPLICATIONS, type ShopConfig, type ShopPhoto } from "@/domain/shops";
import type { StoreDraft } from "./store-draft";
import styles from "./stores.module.css";
import layout from "./directory-editor.module.css";

/** 版本已更新时只展示可核对、复制的内容，不用旧表单覆盖新配置。 */
function summary(shop: ShopConfig) {
  const { merchant, cards, items, photos, facts } = shop;
  const pin = merchant.mapPin;
  const projects = new Map(items.map(/** 按项目编号核对主图归属。 */ (item) => [item.id, item]));

  /** 对比指定主图、裁剪参数和公开范围，保留同名照片的顺序。 */
  function photoSummary(photo: ShopPhoto, index: number): string {
    const item = photo.itemId ? projects.get(photo.itemId) : undefined;
    const view = photo.coverView;
    const crop = view?.fit === "cover" ? `裁剪 ${view.zoom}×（${Math.round(view.x * 100)}%, ${Math.round(view.y * 100)}%）` : "";
    return [item?.name, photo.caption || "照片 " + (index + 1), photo.cover ? "封面" : "",
      item?.mainPhotoId === photo.id ? "主图" : "", crop, photo.visible ? "公开" : "私有", photo.a2Enabled ? (photo.a2Role === "logo" ? "片尾品牌标识" : "出片参考") : "",
    ].filter(Boolean).join(" · ");
  }

  return {
    门店名称: merchant.name,
    地址: merchant.address,
    地图位置: pin ? `${pin.label} (${pin.lat}, ${pin.lng})` : "",
    营业时间: merchant.businessHours,
    门店简介: merchant.description,
    开通应用: shop.enabledApps.map(app => SHOP_APPLICATIONS[app].name).join("、"),
    入会偏好: shop.memberPreference ? [shop.memberPreference.question, ...shop.memberPreference.options.map(/** 保留选项顺序。 */ option => option.label)].join(" · ") : "",
    评价平台: merchant.reviewTargets.map(t => t.displayName + " " + t.webUrl).join("\n"),
    点位: cards.map(c => pointTypeLabel(c.pointType) + " · " + c.pointLabel).join("\n"),
    本店项目: items.map(i => i.name + " " + i.description).join("\n"),
    评价标签: facts.map(f => [f.dimension, f.label, f.enabled ? "开启" : "关闭"].join(" · ")).join("\n"),
    照片: photos.map(photoSummary).join("\n"),
  };
}

export function StoreDraftRecovery({ draft, saved, onRestore, onDiscard }: {
  draft: StoreDraft; saved: ShopConfig; onRestore(): void; onDiscard(): void;
}) {
  const stale = draft.shop.version !== saved.version;
  const current = summary(saved);
  const previous = summary(draft.shop);
  return <section className={styles.panel} aria-label="未保存的门店修改">
    <h2>{stale ? "门店配置已有更新" : "发现上次未保存的修改"}</h2>
    {stale ? <>
      <p>请先核对并复制需要保留的内容。为保护其他窗口的更新，旧草稿不能直接恢复。</p>
      <div className={layout.draftDiff}>
        {(Object.keys(previous) as (keyof typeof previous)[]).map(label => previous[label] !== current[label] &&
          <details key={label}>
            <summary>{label}</summary>
            <p>旧草稿　{previous[label] || "未填写"}</p>
            <p>最新版本　{current[label] || "未填写"}</p>
          </details>)}
      </div>
    </> : <p>恢复后可以继续编辑，保存后才会更新门店配置。</p>}
    {draft.uploading && <p>上次上传已中断，请重新选择未上传完成的照片。</p>}
    <div className={styles.actions}>
      {!stale && <button type="button" className="b-button-primary" onClick={onRestore}>恢复修改</button>}
      <button type="button" className="b-button-secondary" onClick={onDiscard}>{stale ? "舍弃旧草稿，使用最新版本" : "舍弃修改"}</button>
    </div>
  </section>;
}
