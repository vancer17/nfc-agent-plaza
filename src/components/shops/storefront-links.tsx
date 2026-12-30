/**
 * 门店管理的线上主页和实体点位分享。
 * 仅在打开面板后加载已发布的目标，公开链接与二维码由服务端生成，工作台体验沿用站内路径。
 */
"use client";

import Image from "next/image";
import Link from "next/link";
import { useEffect, useRef, useState, type MouseEvent, type ReactElement } from "react";
import { ArrowRight, Copy, ExternalLink, QrCode, Share2 } from "lucide-react";
import { merchantExperienceHref } from "@/components/agent-experience/merchant-experience";
import { EditorDrawer } from "@/components/merchant-shell/editor-drawer";
import { workspaceAppHref } from "@/components/merchant-shell/navigation-items";
import { isShopAppOpen, type ShopConfig } from "@/domain/shops";
import { copyText } from "@/lib/clipboard";
import { APPLICATIONS } from "./shop-admin";
import styles from "./stores.module.css";
import layout from "./entry-editor.module.css";

/** 分享接口返回的顾客地址与匹配的二维码资源。 */
interface CustomerShare {
  url: string;
  qrUrl: string;
}

/** 已保存的门店和可选实体点位，未指定点位时使用稳定的线上门店入口。 */
interface ShareProps {
  saved: ShopConfig;
  card?: ShopConfig["cards"][number];
}

/** 同窗体验使用经营侧地址，保留门店编辑器的离开检查。 */
export function WorkspaceExperienceLink({ href }: { href: string }): ReactElement {
  return <Link href={href} prefetch={false} className="b-button-secondary">
    在工作台体验<ArrowRight size={16} aria-hidden="true" />
  </Link>;
}

/** 判断公开链接是否仅能指向当前设备，保留局域网地址的正常扫码能力。 */
function isLocalAddress(url: string): boolean {
  const host = new URL(url).hostname.replace(/\.$/u, "");
  return host === "localhost" || host.endsWith(".localhost") || /^127\.\d+\.\d+\.\d+$/u.test(host) ||
    host === "[::1]" || host === "[::]" || host === "0.0.0.0" || /^\[::ffff:7f[\da-f]{2}:/u.test(host);
}

/** 仅记住本浏览器上一次看到的门店站点，点位或服务路径变化不影响地址判断。 */
function originChanged(shopId: string, url: string): boolean {
  const key = "storefront:origin:" + shopId;
  const origin = new URL(url).origin;
  try {
    const previous = localStorage.getItem(key);
    if (previous !== origin) localStorage.setItem(key, origin);
    return !!previous && previous !== origin;
  } catch {
    // 浏览器禁用本地存储时，复制和扫码仍然可用。
    return false;
  }
}

/** 校验服务端响应中的分享目标，防止错误页面被当作可复制的顾客链接。 */
async function loadShare(endpoint: string, signal: AbortSignal): Promise<CustomerShare> {
  // 跳过同一轮渲染中已经关闭的面板，包括开发模式的挂载检查。
  await Promise.resolve();
  signal.throwIfAborted();
  const response = await fetch(endpoint, { signal, cache: "no-store" });
  const data: unknown = await response.json();
  if (data && typeof data === "object") {
    if (!response.ok && "error" in data && typeof data.error === "string") throw new Error(data.error);
    if (response.ok && "url" in data && typeof data.url === "string" && /^https?:\/\//iu.test(data.url) &&
        URL.canParse(data.url) && "qrUrl" in data && typeof data.qrUrl === "string" && data.qrUrl.startsWith("/api/stores/")) {
      return { url: data.url, qrUrl: data.qrUrl };
    }
  }
  throw new Error("暂时无法读取顾客链接。");
}

/** 加载单个公开目标，目标切换时父级按接口地址重建本组件，避免错用上一条链接。 */
function CustomerShareActions({ shopId, endpoint, destination }: {
  shopId: string; endpoint: string; destination: string;
}): ReactElement {
  const [share, setShare] = useState<(CustomerShare & { changed: boolean }) | null>(null);
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const [message, setMessage] = useState("");
  const [qrFailed, setQrFailed] = useState(false);
  const urlField = useRef<HTMLInputElement>(null);

  useEffect(/** 取消离开面板或切换目标后的请求，超时后允许手动重试。 */ () => {
    const controller = new AbortController();
    const timeout = AbortSignal.timeout(15_000);
    const signal = AbortSignal.any([controller.signal, timeout]);
    loadShare(endpoint, signal)
      .then(/** 只记住成功展示的顾客站点，取消请求或切换门店时不触碰上次记录。 */ (data: CustomerShare): void => {
        if (!signal.aborted) setShare({ ...data, changed: originChanged(shopId, data.url) });
      })
      .catch(/** 区分主动取消与加载失败。 */ (cause: unknown) => {
        if (controller.signal.aborted) return;
        setError(timeout.aborted ? "读取链接超时。" : cause instanceof Error ? cause.message : "暂时无法读取顾客链接。");
      });
    return /** 卸载时不保留请求。 */ () => controller.abort();
  }, [shopId, endpoint, attempt]);

  /** 重试时重新解析服务端公开域名，同时清空失效的二维码和提示。 */
  function retry(): void {
    setShare(null);
    setError("");
    setQrFailed(false);
    setMessage("");
    setAttempt(attempt + 1);
  }

  /** 原生模态框外的临时选区无法获得焦点，局域网 HTTP 回退前先选中框内的实际地址。 */
  async function copy(event: MouseEvent<HTMLButtonElement>): Promise<void> {
    if (!share) return;
    const trigger = event.currentTarget;
    if (!window.isSecureContext || !navigator.clipboard) urlField.current?.select();
    const ok = await copyText(share.url);
    if (!ok) {
      urlField.current?.focus();
      urlField.current?.select();
    } else if (document.activeElement === urlField.current) trigger.focus({ preventScroll: true });
    setMessage(ok ? "顾客链接已复制" : "已选中链接，请手动复制。");
  }

  if (error) return <p role="alert" className={styles.error}>{error} <button type="button"
    className={styles.textAction} onClick={retry}>重试</button></p>;
  if (!share) return <p role="status" className={layout.note}>正在读取顾客链接…</p>;
  const local = isLocalAddress(share.url);
  return <div className={layout.share}>
    {qrFailed ? <p role="alert" className={styles.error}>二维码加载失败。 <button type="button"
      className={styles.textAction} onClick={retry}>重试</button></p> :
      <Image width={180} height={180} unoptimized className={layout.qr} src={share.qrUrl} alt="顾客页面二维码"
        onError={/** 二维码失败时仍保留公开链接操作。 */ () => setQrFailed(true)} />}
    {local && <p role="alert" className={layout.warning}>此链接指向本机，其他设备无法扫码访问。请使用局域网或公网地址。</p>}
    {share.changed && !local && <p role="alert" className={layout.warning}>
      顾客入口地址已变化。请重新分享链接，并检查已张贴的二维码和 NFC 卡。
    </p>}
    <div className={layout.copyLine}>
      <input className={layout.address} ref={urlField} aria-label="顾客链接" readOnly value={share.url}
        onFocus={/** 选中完整链接，便于在窄屏复制。 */ event => event.currentTarget.select()} />
      <button className="b-button-secondary" type="button" onClick={copy}><Copy size={15} aria-hidden="true" />复制链接</button>
    </div>
    {message && <p role="status" className={layout.note}>{message}</p>}
    <a className={styles.textAction} href={share.url} target="_blank" rel="noopener noreferrer">
      <ExternalLink size={15} aria-hidden="true" />以顾客身份打开{destination} · 新窗口
    </a>
  </div>;
}

/** 区分线上与实体来源，公开分享与商家体验始终共用同一项已开放服务。 */
function ShareDrawer({ saved, card, onDismiss }: ShareProps & { onDismiss: () => void }): ReactElement {
  const [selected, setSelected] = useState("");
  const available = APPLICATIONS.filter(/** 只列出已生效的服务。 */ app => isShopAppOpen(saved, app.id));
  const destination = available.find(/** 空值对应入口首页。 */ app => app.id === selected);
  const id = saved.merchant.id;
  const target = card ? "entry/" + encodeURIComponent(card.cardId) : encodeURIComponent(id);
  const endpoint = "/api/stores/" + target + "/share" + (destination ? "?app=" + destination.id : "");
  const experience = destination && card && destination.id !== "a5"
    ? workspaceAppHref(destination.id, id, card.cardId)
    : merchantExperienceHref(id, card?.cardId, destination?.id);
  return <EditorDrawer title={"分享 · " + (card?.pointLabel ?? "线上门店")} onDismiss={onDismiss} cancelLabel="关闭">
    <label className={styles.field}>体验与分享入口
      <select value={destination?.id ?? ""} onChange={/** 切换当前入口的页面。 */ event => setSelected(event.target.value)}>
        <option value="">门店首页</option>
        {available.map(/** 复用门店应用名称与标识。 */ app => <option value={app.id} key={app.id}>{app.name}</option>)}
      </select>
    </label>
    <p className={styles.hint}>访问来源 · {card ? "实体点位「" + card.pointLabel + "」" : "线上门店"} · 仅使用已保存配置</p>
    <CustomerShareActions key={endpoint} shopId={id} endpoint={endpoint} destination={destination?.name ?? "门店首页"} />
    <div className={layout.experience}>
      <WorkspaceExperienceLink href={experience} />
      <small className={layout.note}>体验会记录访问和实际操作。</small>
    </div>
  </EditorDrawer>;
}

/** 在页头或点位行按需加载分享面板，草稿、暂停门店和未分配短码的新点位不生成链接。 */
export function StoreShareButton({ saved, card }: ShareProps): ReactElement | null {
  const [open, setOpen] = useState(false);
  if (saved.status !== "active" || (card && !card.cardId)) return null;
  return <>
    <button type="button" className={card ? styles.textAction : "b-button-secondary"} aria-haspopup="dialog"
      aria-label={card ? "分享点位 · " + card.pointLabel : "分享门店主页"}
      onClick={/** 打开当前来源的分享面板。 */ () => setOpen(true)}>
      {card ? <><QrCode size={16} aria-hidden="true" />分享</> : <><Share2 size={16} aria-hidden="true" />分享主页</>}
    </button>
    {open && <ShareDrawer saved={saved} card={card} onDismiss={/** 关闭后释放请求和目的地选择。 */ () => setOpen(false)} />}
  </>;
}
