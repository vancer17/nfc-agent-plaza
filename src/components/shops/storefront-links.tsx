/** 已发布门店的工作台体验与顾客分享。 */
"use client";
import Image from "next/image";
import Link from "next/link";
import { useEffect, useState } from "react";
import { ArrowRight, Copy, ExternalLink, QrCode } from "lucide-react";
import { copyText } from "@/lib/clipboard";
import styles from "./stores.module.css";

export type CustomerShare = { url: string; homeUrl: string; qrUrl: string };

/** 同一窗口进入商家体验，沿用编辑器离开前的未保存检查。 */
export function WorkspaceExperienceLink({ href }: { href: string }) {
  return <Link href={href} prefetch={false} className={"b-button-primary " + styles.experienceLink}>
    在工作台体验<ArrowRight size={16} aria-hidden="true" />
  </Link>;
}
/** 由服务端配置决定分享域名，避免后台在 localhost 打开时复制错误地址。 */
export function CustomerShareActions({ endpoint, destination, qrLabel }: { endpoint: string; destination?: string; qrLabel: string }) {
  const [share, setShare] = useState<CustomerShare | null>(null);
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const [showQr, setShowQr] = useState(false);
  const [message, setMessage] = useState("");
  useEffect(() => {
    const controller = new AbortController();
    fetch(endpoint, { signal: controller.signal, cache: "no-store" }).then(async response => {
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || "暂时无法读取顾客链接。");
      return data as CustomerShare;
    }).then(data => {
      if (!controller.signal.aborted) setShare(data);
    }).catch(cause => {
      if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : "暂时无法读取顾客链接。");
    });
    return () => controller.abort();
  }, [endpoint, attempt]);
  return <div className={styles.shareActions}>
    <strong>顾客分享</strong>
    {share ? <>
      <div className={styles.actions}>
        <a className={styles.textAction} href={share.url} target="_blank" rel="noopener noreferrer">
          <ExternalLink size={15} aria-hidden="true" />以顾客身份打开{destination} · 新窗口
        </a>
        <button className={styles.textAction} type="button" onClick={async () => setMessage(await copyText(share.url) ? "顾客链接已复制" : "自动复制失败，请手动复制上方链接。")}>
          <Copy size={15} aria-hidden="true" />复制链接
        </button>
        <button className={styles.textAction} type="button" aria-expanded={showQr} onClick={() => setShowQr(!showQr)}>
          <QrCode size={15} aria-hidden="true" />{showQr ? "收起二维码" : qrLabel}
        </button>
      </div>
      <p className={styles.shareUrl}>{share.url}</p>
      {message && <small role="status">{message}</small>}
      {showQr && <figure className={styles.qr}>
        <Image width={168} height={168} unoptimized src={share.qrUrl} alt="顾客页面二维码" />
        <figcaption>用手机扫码打开</figcaption>
      </figure>}
    </> : error ? <p role="alert" className={styles.error}>{error} <button type="button" className={styles.textAction}
      onClick={() => { setError(""); setAttempt(value => value + 1); }}>重试</button></p> : <p role="status" className={styles.hint}>正在读取顾客链接…</p>}
  </div>;
}
