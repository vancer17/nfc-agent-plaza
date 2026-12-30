/** A2 在同一内容归属下读取素材、保存出片和跳转 C1。 */
"use client";

import { useCallback, useEffect, useState } from "react";
import type { Surface } from "@/components/c1/navigation";
import type { ContentScope } from "@/domain/a2/content-scope";
import type { A2Asset, A2Record } from "@/domain/a2/model";
import { ContentScopeProvider, useContentFetch, useContentScope } from "./content-scope";
import { GenerationStudio } from "./generation-studio";
import { uploadStudioFiles } from "./studio-media";
import styles from "./studio.module.css";

interface StudioProps {
  surface: Surface;
  contentScope?: ContentScope;
  cardId: string;
  merchantName: string;
  merchantId: string;
  initialJobId?: string;
  basePath?: string;
  returnShop?: string;
}

/** 初始读取与上传共用服务端确认的内容范围。 */
function Creator(props: StudioProps): React.JSX.Element {
  const { cardId } = props;
  const request = useContentFetch();
  const scope = useContentScope();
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
        const response = await request("/api/a2/library?cardId=" + encodeURIComponent(cardId), {cache: "no-store", signal: controller.signal});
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
  }, [cardId, revision, request]);

  return <div className={styles.studio}>
    {error && <p className={styles.error} role="alert">{error} <button type="button" className={styles.button} onClick={refresh}>重新读取素材</button></p>}
    <GenerationStudio {...props}
      ready={ready} assets={assets} works={works} onFinish={refresh}
      onUpload={files => uploadStudioFiles(files, asset => setAssets(old => [...old.filter(item => item.id !== asset.id), asset]), scope)}/>
  </div>;
}

/** 顾客页和商户模拟体验始终使用匿名范围。切换身份或点位时卸载旧任务。 */
export function VideoStudio({ contentScope, ...props }: StudioProps): React.JSX.Element {
  const scope = props.surface === "workspace" && contentScope === "merchant" ? "merchant" : "customer";
  return <ContentScopeProvider key={scope + ":" + props.cardId} scope={scope}>
    <Creator {...props}/>
  </ContentScopeProvider>;
}
