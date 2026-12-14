/** A2 私人素材上传与门店素材选择，浏览器选片后立即展示本机预览。 */
"use client";
import Image from "next/image";
import { useEffect, useRef, useState } from "react";
import {
  Camera,
  FileVideo,
  ImagePlus,
  Plus,
  RefreshCw,
  Trash2,
  Upload,
} from "lucide-react";
import type { A2Asset } from "@/domain/a2/model";
import styles from "./studio.module.css";

interface AssetPickerProps {
  assets: A2Asset[];
  privateIds: Set<string>;
  canAppend: boolean;
  hasShot: boolean;
  ready: boolean;
  onChoose: (asset: A2Asset, mode: "append" | "replace") => void;
  onUpload: (files: File[]) => Promise<string | undefined>;
  onDelete: (id: string) => Promise<void>;
}

interface LocalPreview {
  name: string;
  type: string;
  url: string;
}

/** 导入后允许顾客自行决定新建镜头或用于替换，不改变已有编排。 */
export function AssetPicker({
  assets,
  privateIds,
  canAppend,
  hasShot,
  ready,
  onChoose,
  onUpload,
  onDelete,
}: AssetPickerProps) {
  const fileInput = useRef<HTMLInputElement>(null);
  const captureInput = useRef<HTMLInputElement>(null);
  const [selectedId, setSelectedId] = useState("");
  const [local, setLocal] = useState<LocalPreview | null>(null);
  const [busy, setBusy] = useState(false);
  const selected = assets.find((asset) => asset.id === selectedId) ?? assets[0];

  useEffect(() => {
    if (!local) return;
    return () => URL.revokeObjectURL(local.url);
  }, [local]);

  async function handleFiles(input: HTMLInputElement) {
    const files = [...(input.files ?? [])];
    input.value = "";
    if (!files.length || busy) return;
    setBusy(true);
    const file = files[0];
    setLocal({
      name: file.name,
      type: file.type,
      url: URL.createObjectURL(file),
    });
    try {
      const id = await onUpload(files);
      if (id) setSelectedId(id);
    } finally {
      setBusy(false);
      setLocal(null);
    }
  }

  return (
    <section className={styles.library} aria-label="素材库">
      <div className={styles.toolbar}>
        <h3 className={styles.sectionTitle}>素材库</h3>
        <div className={styles.actions}>
          <button
            className={styles.button}
            type="button"
            disabled={busy || !ready}
            onClick={() => fileInput.current?.click()}
          >
            <Upload size={15} />
            上传素材
          </button>
          <button
            className={styles.icon}
            type="button"
            aria-label="使用相机拍摄"
            title="使用相机拍摄"
            disabled={busy || !ready}
            onClick={() => captureInput.current?.click()}
          >
            <Camera size={17} />
          </button>
        </div>
      </div>
      <input
        ref={fileInput}
        type="file"
        multiple
        accept="image/*,video/*"
        className="sr-only"
        tabIndex={-1}
        aria-label="选择上传文件"
        onChange={(event) => void handleFiles(event.currentTarget)}
      />
      <input
        ref={captureInput}
        type="file"
        accept="image/*,video/*"
        capture="environment"
        className="sr-only"
        tabIndex={-1}
        aria-label="拍摄素材文件"
        onChange={(event) => void handleFiles(event.currentTarget)}
      />
      {local && (
        <div className={styles.localPreview} role="status">
          {local.type.startsWith("image/") && (
            <Image
              src={local.url}
              unoptimized
              width={56}
              height={56}
              alt="本机选中图片"
            />
          )}
          {local.type.startsWith("video/") && (
            <video
              src={local.url}
              playsInline
              muted
              preload="metadata"
              aria-label="本机选中视频"
            />
          )}
          <span>正在上传并处理 {local.name}</span>
        </div>
      )}
      <p className={styles.muted}>
        单个文件最多 25 MiB，视频最长 60 秒。上传素材仅自己可见。
      </p>
      {assets.length ? (
        <>
          <div className={styles.assets} role="group" aria-label="选择素材">
            {assets.map((asset) => (
              <button
                key={asset.id}
                type="button"
                className={styles.asset}
                aria-pressed={selected?.id === asset.id}
                aria-label={asset.name}
                onClick={() => setSelectedId(asset.id)}
              >
                {asset.kind === "image" ? (
                  <Image
                    unoptimized
                    width={72}
                    height={64}
                    src={asset.url}
                    alt=""
                  />
                ) : (
                  <span className={styles.videoIcon}>
                    <FileVideo size={21} />
                  </span>
                )}
                <span>{asset.name}</span>
              </button>
            ))}
          </div>
          {selected && (
            <div className={styles.actions}>
              <button
                className={styles.button}
                disabled={!canAppend}
                type="button"
                onClick={() => onChoose(selected, "append")}
              >
                <Plus size={15} />
                添加镜头
              </button>
              <button
                className={styles.button}
                disabled={!hasShot}
                type="button"
                onClick={() => onChoose(selected, "replace")}
              >
                <RefreshCw size={14} />
                替换当前镜头
              </button>
              {privateIds.has(selected.id) && (
                <button
                  className={styles.icon}
                  type="button"
                  aria-label="删除选中私人素材"
                  onClick={async () => {
                    if (
                      window.confirm(
                        "删除此私人素材？已保存在作品或母版中的素材需要先解除引用。",
                      )
                    )
                      await onDelete(selected.id);
                  }}
                >
                  <Trash2 size={15} />
                </button>
              )}
            </div>
          )}
        </>
      ) : (
        <p className={styles.empty}>
          <ImagePlus size={16} className="mr-2 inline" />
          上传一张照片或一段视频，开始编排。
        </p>
      )}
    </section>
  );
}
