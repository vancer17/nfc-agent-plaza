"use client";
import { ContentScopeProvider, useContentFetch, useContentScope } from "@/components/a2/content-scope";
import { locationScope } from "./navigation";
import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { FolderOpen } from "lucide-react";
import { OccEditor } from "@/components/a2/occ-editor";
import { VideoEditor, type StudioDraft } from "@/components/a2/video-editor";
import { uploadStudioFiles, readStudioJson } from "@/components/a2/studio-media";
import type { A2Asset, A2Record } from "@/domain/a2/model";
import type { C1ProjectContext } from "@/domain/c1/projects";
import { isA2Origin, libraryHref, listProjectHref, projectExit, type StudioLocation, type Source } from "./navigation";
import { useStudioResource } from "./use-studio-resource";
import ui from "./workspace.module.css";

function Editor({context, source, location}: {context: C1ProjectContext; source: Source; location: StudioLocation}) {
  const router = useRouter();
  const contentFetch = useContentFetch();
  const contentScope = useContentScope();
  const {record, cardId} = context;
  const [assets, setAssets] = useState(context.assets);
  const [privateIds, setPrivateIds] = useState(() => new Set(context.privateIds));
  const [draft] = useState(() => {
    const ids = new Set(context.assets.map(a => a.id));
    return { name: record.name, platform: record.platform, shots: record.shots.map(s =>
      s.assetId && !ids.has(s.assetId) ? {...s, assetId: null, startFrame: 0, replaceable: true} : s) };
  });
  const hasSlots = draft.shots.some(s => !s.assetId);
  const [status, setStatus] = useState(hasSlots ? "请为待填镜头选择素材。" : "");
  const [native, setNative] = useState(record.editor === "occ" || (record.kind === "work" && !hasSlots));
  const exit = projectExit(location, context, source);
  const onExit = () => router.push(exit.href);
  function addAsset(asset: A2Asset) {
    setAssets(old => [...old.filter(a => a.id !== asset.id), asset]);
    setPrivateIds(old => new Set([...old, asset.id]));
  }
  const upload = (files: File[]) => uploadStudioFiles(files, addAsset, contentScope);
  function open(next: A2Record) {
    if (next.id === record.id) { setNative(true); return; }
    const fromA2 = (location.card === cardId || !!location.returnCard) && isA2Origin(location.surface, source);
    const target = location.surface === "workspace" && location.card !== cardId ? {...location, card:undefined} : location;
    router.push(listProjectHref(target, next.id, fromA2));
  }
  async function save(kind: A2Record["kind"], next: StudioDraft, existing?: A2Record) {
    const payload = {kind, cardId, ...next, ...(existing && existing.kind === kind ? {id: existing.id, version: existing.version} : {})};
    const response = await contentFetch("/api/a2/library", {method:"POST", headers:{"Content-Type":"application/json"}, body:JSON.stringify(payload)});
    return (await readStudioJson<{record:A2Record}>(response)).record;
  }
  async function removeAsset(id: string) {
    try {
      const response = await contentFetch("/api/a2/assets/" + encodeURIComponent(id), {method:"DELETE"});
      if (!response.ok) await readStudioJson(response);
      setAssets(old => old.filter(a => a.id !== id));
      setPrivateIds(old => {const next = new Set(old); next.delete(id); return next;});
      setStatus("素材已删除。");
    } catch (error) { setStatus(error instanceof Error ? error.message : "无法删除素材。"); }
  }
  if (native) return <OccEditor record={record} cardId={cardId} assets={assets} privateIds={privateIds} onExit={onExit} exitLabel={exit.label}
    onOpen={open} onCopied={() => router.refresh()} onAsset={addAsset} onUpload={upload}/>;
  return <VideoEditor initial={draft} existing={record} assets={assets} privateIds={privateIds} merchantName={context.merchantName} entryCardId={cardId}
    status={status} ready onExit={onExit} exitLabel={exit.label} onProject={open} onSave={save} onDeleteAsset={removeAsset}
    onUpload={async files => {const result = await upload(files); setStatus(result.failures.join(" ") || (contentScope === "merchant" ? "素材已保存到门店内容库。" : "素材已加入本次创作。")); return result.uploaded.at(-1)?.id;}}/>;
}

type ProjectProps = {workId: string; source: Source; location: StudioLocation};
export function ProjectPage(props: ProjectProps) {
  return <ContentScopeProvider key={locationScope(props.location)} scope={locationScope(props.location)}><ProjectPageContent {...props}/></ContentScopeProvider>;
}

function ProjectPageContent({workId, source, location}: ProjectProps) {
  // 同店不同点位可共享作品。把本次入口交给服务端核验，保留作品原始点位。
  const scope = location.card ? "?cardId=" + encodeURIComponent(location.card) : "";
  const {data, error, retry} = useStudioResource<C1ProjectContext>("/api/a2/projects/" + encodeURIComponent(workId) + scope);
  const matching = data && (!location.card || data.cardId === location.card);
  const failure = error ?? (data && !matching ? "找不到这个剪辑工程。" : "");
  return <div className={ui.editorWrap}>
    {matching ? <Editor context={data} source={source} location={location}/> : failure ?
      <div className={ui.empty} role="alert"><FolderOpen/><h1>无法打开这个项目</h1><p>{failure}</p><div className={ui.launch}>
        <Link className={ui.primary} href={libraryHref(location, isA2Origin(location.surface, source))}>
          {location.surface === "tap" ? "返回我的剪辑" : "返回项目库"}
        </Link>
        <button className={ui.secondary} onClick={retry}>重试</button>
      </div></div>
      : <p className={ui.loading} role="status">正在打开剪辑项目…</p>}
  </div>;
}
