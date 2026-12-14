/** A2 顾客工作区入口，管理点位样片、当前设备私有作品与可复用母版。 */
"use client";
import { useContentFetch, useContentScope } from "./content-scope";

import Image from "next/image";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useMemo, useState } from "react";
import {
  ArrowRight,
  Film,
  FolderOpen,
  LayoutTemplate,
  Trash2,
  Scissors,
  X,
} from "lucide-react";
import { getA2Assets, getA2Samples } from "@/config/a2-samples";
import type {
  A2Asset,
  A2Platform,
  A2Record,
  A2Sample,
} from "@/domain/a2/model";
import type { ShopConfig } from "@/domain/shops";
import { createAnonymousId } from "@/lib/anonymous-id";
import { VideoEditor, type StudioDraft } from "./video-editor";
import { OccStart } from "./occ-start";
import { uploadStudioFiles } from "./studio-media";
import { libraryHref, listProjectHref, type StudioLocation } from "@/components/c1/navigation";
import { lengthFrames, seconds } from "./timeline";
import styles from "./studio.module.css";

interface StudioProps {
  cardId: string;
  merchantName: string;
  startBlank?: boolean;
  location: StudioLocation;
  fromA2: boolean;
  samplePack: ShopConfig["a2SamplePack"];
}
interface Library {
  assets: A2Asset[];
  works: A2Record[];
  templates: A2Record[];
}
interface OpenEditor {
  mode: "start" | "classic" | "occ";
  key: string;
  draft: StudioDraft;
  record?: A2Record;
}
interface ApiError {
  error?: string;
}
type LibraryTab = "work" | "template";

/** 展示接口返回的业务提示；代理或网络失败时仍保留当前编辑。 */
async function responseJson<T>(response: Response): Promise<T> {
  if (!response.ok) {
    const body = (await response.json().catch(() => ({}))) as ApiError;
    throw new Error(
      body.error || `请求失败（${response.status}），请稍后重试。`,
    );
  }
  return response.json() as Promise<T>;
}

export function StudioCollection({ cardId, merchantName, samplePack, startBlank = false, location, fromA2 }: StudioProps) {
  const contentFetch = useContentFetch();
  const contentScope = useContentScope();
  const router = useRouter();
  const [showSamples, setShowSamples] = useState(false);
  const [platform, setPlatform] = useState<A2Platform>("douyin");
  const [library, setLibrary] = useState<Library>({
    assets: [],
    works: [],
    templates: [],
  });
  const [ready, setReady] = useState(false);
  const [retry, setRetry] = useState(0);
  const refreshLibrary = useCallback(() => setRetry(n => n + 1), []);
  const [status, setStatus] = useState("");
  const [loadError, setLoadError] = useState("");
  const [tab, setTab] = useState<LibraryTab>("work");
  const [sample, setSample] = useState<A2Sample | null>(null);
  const [editor, setEditor] = useState<OpenEditor | null>(() => startBlank ? { mode: "start", key: "new", draft: {name: "我的新作品", platform: "douyin", shots: []} } : null);
  const storeAssets = useMemo(() => getA2Assets(samplePack), [samplePack]);
  const samples = useMemo(
    () => getA2Samples(samplePack, platform),
    [samplePack, platform],
  );
  const assets = useMemo(
    () => [...storeAssets, ...library.assets],
    [storeAssets, library.assets],
  );
  const privateIds = useMemo(
    () => new Set(library.assets.map((asset) => asset.id)),
    [library.assets],
  );

  useEffect(() => {
    const controller = new AbortController();
    void contentFetch(`/api/a2/library?cardId=${encodeURIComponent(cardId)}`, {
      signal: controller.signal,
      cache: "no-store",
    })
      .then(responseJson<Library>)
      .then((data) => {
        if (!controller.signal.aborted) {
          setLibrary(data);
          setReady(true);
          setLoadError("");
        }
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted)
          setLoadError(
            error instanceof Error ? error.message : "内容库暂时不可用。",
          );
      });
    return () => controller.abort();
  }, [cardId, retry, contentFetch]);

  /** 套用模板或点位样片时新建工作副本，另存与继续编辑采用各自的版本号。 */
  function open(
    draft: StudioDraft,
    record?: A2Record,
    availableAssets = assets,
    preferred?: OpenEditor["mode"],
  ) {
    let emptied = false;
    const shots = draft.shots.map((item) => {
      if (
        item.assetId &&
        !availableAssets.some((asset) => asset.id === item.assetId)
      ) {
        emptied = true;
        return { ...item, assetId: null, startFrame: 0, replaceable: true };
      }
      return { ...item };
    });
    const mode = preferred ?? (record && (record.editor === "occ" || (record.kind === "work" && !emptied))
      ? "occ" : !record && !draft.shots.length ? "start" : "classic");
    if (mode === "occ" && record) {
      router.push(listProjectHref(location, record.id, fromA2));
      return;
    }
    setEditor({
      key: createAnonymousId(), mode,
      draft: { name: draft.name, platform: draft.platform, shots },
      record,
    });
    setStatus(
      emptied ? "有些镜头的素材已停止提供，可以选择自己的素材替换。" : "",
    );
    setSample(null);
  }

  function uploadFiles(files: File[]) {
    return uploadStudioFiles(files, asset => {
      setLibrary(old => ({ ...old, assets: [...old.assets.filter(item => item.id !== asset.id), asset] }));
    }, contentScope);
  }

  async function upload(files: File[]) {
    const { uploaded, failures } = await uploadFiles(files);
    setStatus(
      failures.length
        ? failures.join(" ")
        : "素材已加入当前内容库，可以添加或替换镜头。",
    );
    return uploaded.at(-1)?.id;
  }

  async function save(
    kind: A2Record["kind"],
    draft: StudioDraft,
    record?: A2Record,
  ) {
    const payload = {
      kind,
      cardId,
      ...draft,
      ...(record && record.kind === kind && (record.canUpdateFromEntry ?? record.cardId === cardId)
        ? { id: record.id, version: record.version }
        : {}),
    };
    const result = await responseJson<{ record: A2Record }>(
      await contentFetch("/api/a2/library", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      }),
    );
    const list = kind === "work" ? "works" : "templates";
    setLibrary((old) => ({
      ...old,
      [list]: [
        result.record,
        ...old[list].filter((item) => item.id !== result.record.id),
      ],
    }));
    setTab(kind);
    return result.record;
  }

  function copied(record: A2Record) {
    const list = record.kind === "work" ? "works" : "templates";
    setLibrary(old => ({ ...old, [list]: [record, ...old[list].filter(item => item.id !== record.id)] }));
    setTab(record.kind);
  }

  function exitEditor() {
    if (startBlank) {
      router.push(libraryHref(location, fromA2));
      return;
    }
    setEditor(null); setStatus(""); refreshLibrary();
  }

  async function applyProjectTemplate(record: A2Record) {
    try {
      const res = await contentFetch("/api/a2/library/" + encodeURIComponent(record.id) + "/editor/copy?cardId=" + encodeURIComponent(cardId), {
        method: "POST", headers: {"Content-Type":"application/json"},
        body: JSON.stringify({kind:"work", name:(record.name + " · 新作品").slice(0,64), cardId}),
      });
      const data = await responseJson<{record:A2Record}>(res);
      copied(data.record); open(data.record, data.record, assets, "occ");
    } catch(err) {setStatus(err instanceof Error ? err.message : "套用母版失败。");}
  }

  async function removeAsset(id: string) {
    try {
      const res = await contentFetch(`/api/a2/assets/${encodeURIComponent(id)}`, {
        method: "DELETE",
      });
      if (!res.ok) await responseJson(res);
      setLibrary((old) => ({
        ...old,
        assets: old.assets.filter((item) => item.id !== id),
      }));
      setStatus("所选素材已删除。");
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "删除失败，请重试。");
    }
  }

  async function removeRecord(record: A2Record) {
    if (!window.confirm(`删除「${record.name}」？此操作无法撤销。`)) return;
    try {
      const res = await contentFetch(
        `/api/a2/library/${encodeURIComponent(record.id)}`,
        { method: "DELETE" },
      );
      if (!res.ok) await responseJson(res);
      const list = record.kind === "work" ? "works" : "templates";
      setLibrary((old) => ({
        ...old,
        [list]: old[list].filter((item) => item.id !== record.id),
      }));
      setStatus("已删除。");
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "删除失败，请重试。");
    }
  }
  const records = tab === "work" ? library.works : library.templates;
  return (
    <div className={styles.studio}>
      {loadError && (
        <div className={styles.error} role="alert">
          内容库暂时不可用。{loadError}{" "}
          <button
            type="button"
            className={styles.button}
            onClick={() => {
              setLoadError("");
              setRetry((n) => n + 1);
            }}
          >
            重新加载
          </button>
        </div>
      )}
      {!editor && status && (
        <p className={styles.notice} role="status">
          {status}
        </p>
      )}
      {editor?.mode === "start" ? (
        <OccStart key={editor.key} draft={editor.draft} assets={assets} ready={ready} onExit={exitEditor}
          onCreate={draft=>save("work",draft)} onOpen={r=>open(r,r,assets,"occ")}
          onUpload={uploadFiles} onClassic={draft=>open(draft,undefined,assets,"classic")}/>
      ) : editor ? (
        <VideoEditor
          key={editor.key}
          initial={editor.draft}
          existing={editor.record}
          assets={assets}
          privateIds={privateIds}
          ready={ready}
          merchantName={merchantName}
          entryCardId={cardId}
          status={status}
          onExit={exitEditor}
          exitLabel={location.surface === "tap" ? "返回我的剪辑" : undefined}
          onProject={r=>open(r,r,assets,"occ")}
          onSave={save}
          onUpload={upload}
          onDeleteAsset={removeAsset}
        />
      ) : (
        <>
          <section className={styles.panel} aria-label="可选剪辑">
            <div className={styles.toolbar}>
              <h2 className={styles.sectionTitle}>剪辑台</h2>
              <div className={styles.actions}>
                {samples.length > 0 && <button className={styles.button} type="button" aria-expanded={showSamples}
                  onClick={() => setShowSamples(!showSamples)}><Film size={16}/>查看插画样片</button>}
                <button type="button" className={styles.button} onClick={() => open({name: "我的新作品", platform, shots: []})}>
                  <Scissors size={16}/>手动剪辑</button>
              </div>
            </div>
            <p className={styles.cardMeta}>手动或用一句话调整片段、字幕、声音和转场，可保存为剪辑母版。</p>
          </section>
          {showSamples && <section className={styles.panel} aria-label="门店预制样片">
            <div className={styles.toolbar}>
              <div>
                <h2 className={styles.sectionTitle}>门店预制样片</h2>
                {samples.length > 0 && (
                  <p className={styles.cardMeta}>餐饮主题 · 预制插画短片</p>
                )}
              </div>
            </div>
            {samples.length > 0 ? (
              <>
                <div className={styles.line} style={{ marginBottom: ".9rem" }}>
                  <div
                    className={styles.pills}
                    role="group"
                    aria-label="草稿平台"
                  >
                    {(["douyin", "xiaohongshu"] as const).map((key) => (
                      <button
                        type="button"
                        key={key}
                        className={styles.pill}
                        aria-pressed={platform === key}
                        onClick={() => {
                          setPlatform(key);
                          setSample(null);
                        }}
                      >
                        {key === "douyin" ? "抖音" : "小红书"}
                      </button>
                    ))}
                  </div>
                </div>
                <div className={styles.cards}>
                  {samples.map((item, index) => (
                    <button
                      type="button"
                      className={styles.card}
                      key={item.id}
                      aria-label={`预览：${item.name}`}
                      onClick={() => setSample(item)}
                    >
                      <div className={styles.cardImage}>
                        <Image
                          src={item.coverUrl}
                          loading={index === 0 ? "eager" : "lazy"}
                          alt=""
                          width={360}
                          height={240}
                          unoptimized
                        />
                        <span className={styles.duration}>
                          {seconds(lengthFrames(item.shots))}s
                        </span>
                      </div>
                      <div className={styles.cardBody}>
                        <strong className={styles.cardTitle}>
                          {item.name}
                        </strong>
                        <span className={styles.cardMeta}>
                          <Film size={13} />
                          {item.shots.length} 个镜头
                        </span>
                      </div>
                    </button>
                  ))}
                </div>
                {sample && (
                  <div className={styles.screening} aria-label="门店样片预览">
                    <div className={styles.toolbar}>
                      <h3 className={styles.sectionTitle}>{sample.name}</h3>
                      <button
                        type="button"
                        className={styles.icon}
                        aria-label="关闭样片预览"
                        onClick={() => setSample(null)}
                      >
                        <X size={16} />
                      </button>
                    </div>
                    <video
                      key={sample.id + platform}
                      controls
                      playsInline
                      preload="metadata"
                      poster={sample.coverUrl}
                      src={sample.videoUrl}
                      aria-label="门店样片"
                    />
                    <div className={styles.line}>
                      <button
                        className={styles.primary}
                        type="button"
                        onClick={() =>
                          open({
                            name: sample.name,
                            platform,
                            shots: sample.shots,
                          })
                        }
                      >
                        基于这条草稿剪辑
                        <ArrowRight size={15} />
                      </button>
                    </div>
                  </div>
                )}
              </>
            ) : (
              <p className={styles.empty}>
                这个点位还没有启用样片。可从空白创建，上传自己的照片或视频。
              </p>
            )}
          </section>}
          <section className={styles.panel} aria-label="内容库">
            <div className={styles.toolbar}>
              <h2 className={styles.sectionTitle}>我的创作</h2>
              <div
                className={styles.pills}
                role="group"
                aria-label="查看我的创作"
              >
                <button
                  type="button"
                  className={styles.pill}
                  aria-pressed={tab === "work"}
                  onClick={() => setTab("work")}
                >
                  <FolderOpen size={14} />
                  我的作品
                </button>
                <button
                  type="button"
                  className={styles.pill}
                  aria-pressed={tab === "template"}
                  onClick={() => setTab("template")}
                >
                  <LayoutTemplate size={14} />
                  我的母版
                </button>
              </div>
            </div>
            {records.length > 0 ? (
              <div className={styles.list}>
                {records.map((item) => (
                  <div key={item.id} className={styles.listRow}>
                    <div className={styles.listName}>
                      {item.name}
                      <div className={styles.cardMeta}>
                        {item.platform === "douyin" ? "抖音" : "小红书"} ·{" "}
                        {item.editor === "occ" ? "时间线工程" : item.shots.length + " 个镜头 · " + seconds(lengthFrames(item.shots)) + " 秒"}
                      </div>
                    </div>
                    <div className={styles.actions}>
                      {item.kind === "template" && (
                        <button
                          type="button"
                          className={styles.primary}
                          onClick={() => item.editor === "occ" ? void applyProjectTemplate(item) :
                            open(
                              {
                                ...item,
                                name: (item.name + " · 新作品").slice(0, 64),
                              },
                            )
                          }
                        >
                          套用母版
                        </button>
                      )}
                      <button
                        type="button"
                        className={styles.button}
                        onClick={() => open(item, item)}
                      >
                        {item.kind === "work"
                          ? "继续剪辑"
                          : (item.canUpdateFromEntry ?? item.cardId === cardId)
                            ? "编辑母版"
                            : "跨店另存母版"}
                      </button>
                      <button
                        type="button"
                        className={styles.icon}
                        aria-label={`删除${item.name}`}
                        onClick={() => void removeRecord(item)}
                      >
                        <Trash2 size={15} />
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            ) : (
              <p className={styles.empty}>
                {!ready
                  ? loadError
                    ? "请重新加载内容库。"
                    : "正在读取内容库…"
                  : tab === "work"
                    ? "尚未保存作品。生成短片或保存剪辑后，可在这里继续编辑。"
                    : "尚未保存剪辑母版。剪辑时可将镜头结构另存，供下次套用。"}
              </p>
            )}
          </section>
        </>
      )}
    </div>
  );
}
