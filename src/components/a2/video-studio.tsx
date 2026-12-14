/** A2 只负责创作与生成记录。剪辑项目以原作品 ID 进入 C1。 */
"use client";

import { useCallback, useEffect, useState } from "react";
import type { Surface } from "@/components/c1/navigation";
import type { A2Asset, A2Record } from "@/domain/a2/model";
import { GenerationStudio } from "./generation-studio";
import { uploadStudioFiles } from "./studio-media";
import styles from "./studio.module.css";

interface StudioProps {
  surface: Surface;
  cardId: string;
  merchantName: string;
  merchantId: string;
  initialJobId?: string;
  basePath?: string;
  returnShop?: string;
}

function Creator(props: StudioProps) {
  const { cardId } = props;
  const [assets, setAssets] = useState<A2Asset[]>([]);
  const [works, setWorks] = useState<Set<string>>(() => new Set());
  const [ready, setReady] = useState(false);
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);
  const refresh = useCallback(() => setRevision(n => n + 1), []);

  useEffect(() => {
    const controller = new AbortController();
    async function load() {
      try {
        const response = await fetch("/api/a2/library?cardId=" + encodeURIComponent(cardId), {cache: "no-store", signal: controller.signal});
        const data = await response.json();
        if (!response.ok) throw new Error(data.error || "暂时无法读取个人素材。");
        if (!controller.signal.aborted) {
          setAssets(data.assets); setWorks(new Set(data.works.map((record: A2Record) => record.id)));
          setReady(true); setError("");
        }
      } catch (err) {
        if (!controller.signal.aborted) setError(err instanceof Error ? err.message : "暂时无法读取个人素材。");
      }
    }
    void load();
    return () => controller.abort();
  }, [cardId, revision]);

  return <div className={styles.studio}>
    {error && <p className={styles.error} role="alert">{error} <button type="button" className={styles.button} onClick={refresh}>重新读取素材</button></p>}
    <GenerationStudio {...props}
      ready={ready} assets={assets} works={works} onFinish={refresh}
      onUpload={files => uploadStudioFiles(files, asset => setAssets(old => [...old.filter(item => item.id !== asset.id), asset]))}/>
  </div>;
}

export function VideoStudio(props: StudioProps) {
  return <Creator key={props.cardId} {...props}/>;
}
