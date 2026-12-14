/** 当前门店只设置回复语气与自有样例，默认即可自然起草。 */
"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import { Save, X } from "lucide-react";
import type { B2Preferences, B2PreferencesInput } from "@/domain/b2/schema";
import { b2Request } from "./api";
import styles from "./workspace.module.css";

/** 原生对话框提供焦点约束和 Escape 关闭，不占用回复正文的常驻空间。 */
export function PreferencesDialog({ shopId, shopName, preferences, open, onClose, onSaved }: {
  shopId: string; shopName: string; preferences: B2Preferences; open: boolean;
  onClose: () => void; onSaved: (value: B2Preferences) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const trigger = useRef<HTMLElement | null>(null);
  const [form, setForm] = useState<B2PreferencesInput>(preferences);
  const [examples, setExamples] = useState(preferences.examples.join("\n\n---\n\n"));
  const [version, setVersion] = useState(preferences.version);
  const [busy, setBusy] = useState(false), [error, setError] = useState("");
  useEffect(() => {
    const node = dialog.current;
    if (open && node && !node.open) {
      trigger.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      setForm(preferences); setExamples(preferences.examples.join("\n\n---\n\n")); setVersion(preferences.version); setError("");
      node.showModal();
    } else if (!open && node?.open) node.close();
  }, [open, preferences]);
  function close(): void {
    if (busy) return;
    dialog.current?.close(); onClose();
    requestAnimationFrame(() => trigger.current?.isConnected && trigger.current.focus());
  }
  async function submit(event: FormEvent): Promise<void> {
    event.preventDefault(); setBusy(true); setError("");
    const samples = examples.split(/\n\s*---\s*\n/).map(value => value.trim()).filter(Boolean);
    if (samples.length > 8 || samples.some(value => value.length > 1500)) {
      setError("最多保存 8 条回复样例，每条不超过 1500 字。"); setBusy(false); return;
    }
    try {
      const body = await b2Request<{ preferences: B2Preferences }>("/api/b2/preferences", {
        method: "PUT", body: JSON.stringify({ voice: form.voice, examples: samples, shopId, version }),
      });
      onSaved(body.preferences); setVersion(body.preferences.version);
      dialog.current?.close(); onClose();
      requestAnimationFrame(() => trigger.current?.isConnected && trigger.current.focus());
    } catch (failure) { setError(failure instanceof Error ? failure.message : "保存失败，请稍后重试。"); }
    finally { setBusy(false); }
  }
  return <dialog ref={dialog} className={styles.drawer} aria-labelledby="b2-preferences-title"
    onCancel={event => { event.preventDefault(); close(); }}
    onClose={() => onClose()}
    onClick={event => { if (event.target === event.currentTarget) close(); }}>
    <header className={styles.drawerHead}>
      <div><h2 id="b2-preferences-title">门店回复偏好</h2><p>{shopName}</p></div>
      <button className={styles.iconButton} type="button" aria-label="关闭回复偏好" onClick={close} disabled={busy}><X size={18} aria-hidden /></button>
    </header>
    <form onSubmit={event => { void submit(event); }} className={styles.drawerBody}>
      <p className={styles.drawerNote}>默认会按日常交流的方式起草。想让回复更像你，可以补充语气偏好或自己的回复样例，也可以全部留空。</p>
      <label className={styles.field}><span>回复语气</span>
        <textarea value={form.voice} onChange={event => setForm({ ...form, voice: event.target.value })}
          rows={3} maxLength={1200} placeholder="例如：像店主正常说话，简洁直接，不使用“亲亲”等称呼。" disabled={busy} />
      </label>
      <label className={styles.field}><span>商家历史回复样例</span>
        <textarea value={examples} onChange={event => setExamples(event.target.value)} rows={7} maxLength={12400}
          placeholder={"粘贴你自己写过并认可的回复。\n\n多条样例之间单独写一行 ---"} disabled={busy} />
        <small>最多 8 条，仅用来参考表达习惯。不要把其他顾客的个人信息写入样例。</small>
      </label>
      {error && <p role="alert" className={styles.notice + " " + styles.error}>{error}</p>}
      <div className={styles.formActions}><button type="submit" className={styles.primary} disabled={busy}>
        <Save size={15} aria-hidden />{busy ? "正在保存…" : "保存回复偏好"}
      </button></div>
    </form>
  </dialog>;
}
