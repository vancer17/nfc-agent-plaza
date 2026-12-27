/** 在服务进程中定时推进持久化任务，前端刷新或关页后仍可生成和取回成片。 */
import { recordA2Entry } from "./entry-scope";
import { mkdtemp, open, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { A2Error } from "./http";
import { dataRoot } from "./library";
import { applyA2Brand } from "./brand-film";
import { SHOP_CATEGORIES, type ShopConfig } from "@/domain/shops";
import { probe, requireVisual } from "@/server/media/processing";
import { claimGeneration, checkpoint, completeGeneration, generationRefs, jobInput, releaseGeneration, type JobRow, type Progress } from "./generation-store";
import { GenerationNotReady, LianjingClient, LianjingError, LianjingRejection, lianjingConfig, modelProblem } from "./lianjing";

/** 下载真实视频后再登记，失败时自动清理不完整的文件。 */
async function collectFilm(row: JobRow, state: Progress, client: LianjingClient) {
  const response = await client.download(state.output!);
  if (!response.body) throw new LianjingError("连镜返回了空的视频文件。");
  const dir = await mkdtemp(join(dataRoot(), "film-"));
  try {
    const raw = join(dir, "source.mp4"), branded = join(dir, "output.mp4");
    const handle = await open(raw, "wx", 0o600), reader = response.body.getReader();
    let size = 0;
    try {
      while (true) {
        const part = await reader.read();
        if (part.done) break;
        size += part.value.length;
        if (size > 200*1024*1024) throw new A2Error(413, "生成视频超过个人素材空间上限。");
        await handle.writeFile(part.value);
      }
    } finally { await reader.cancel().catch(() => undefined); await handle.close(); }
    let path = raw;
    const overlay = jobInput(row).overlay;
    if (overlay && (overlay.shopName || overlay.logoPhotoId)) {
      await applyA2Brand(raw, recordA2Entry(row.card).cardId, branded, overlay);
      path = branded;
    }
    const metadata = await probe(path, "mov");
    const video = requireVisual(metadata, "video");
    const duration = Number(metadata.format?.duration);
    if (!Number.isFinite(duration) || duration <= 0 || duration > 60.01) throw new A2Error(422, "连镜成片时长无效。");
    const frames = Math.min(1800, Math.max(1, Math.round(duration * 30)));
    const bytes = (await stat(path)).size;
    if (!bytes) throw new A2Error(422, "连镜成片为空。");
    completeGeneration(row, state.title?.trim().slice(0,64) || "我的到店短片", path, {
      width:video.width!, height:video.height!, bytes, frames,
    });
  } finally { await rm(dir, { recursive:true,force:true }); }
}

/** 仅使用门店页公开的资料。优先保留完整创作要求，连镜描述上限为 1000 字。 */
function directorBrief(shop: ShopConfig, intent: string, textOnly: boolean) {
  const { merchant, items } = shop;
  const name = "门店：" + merchant.name;
  if (!textOnly) return [name, intent].filter(Boolean).join("\n");
  const lines = [
    name + "（" + SHOP_CATEGORIES[merchant.category] + "）",
    intent ? "顾客创意：" + intent : "AI 自由发挥，根据门店公开资料构思一条有连贯镜头的短片。",
    items.length ? "本店项目：" + items.slice(0, 5).map(item => item.name).join("、") : "",
    merchant.description && "门店简介：" + merchant.description,
  ];
  return Array.from(lines.filter(Boolean).join("\n")).slice(0,1000).join("");
}

/** 已发出的旧版请求只按独占上传编号对账。新版按服务账号和本地任务 UUID 重放同一份请求。 */
async function createProject(row: JobRow, state: Progress, client: LianjingClient,
  refs: ReturnType<typeof generationRefs>, brief: string): Promise<string> {
  if (state.creating) {
    const existing = await client.findProjectForUploads(state.uploads, row.created);
    if (!existing) throw new LianjingError("仍未确认已提交的编剧请求，请稍后查看。本次尚未提交视频。", true);
    return existing;
  }
  if (state.pendingProject) {
    if (state.pendingProject.account !== client.account) throw new GenerationNotReady("account");
    return client.create(state.pendingProject.body);
  }
  const body = client.projectRequest(state.uploads, refs, brief, row.id);
  state.pendingProject = { account:client.account, body };
  checkpoint(row, state);
  return client.create(body);
}

/** 每轮只推进一项任务阶段，提交过的视频按同一幂等键和项目 ID 恢复。 */
async function advance(row: JobRow, state: Progress, client: LianjingClient): Promise<void> {
  const entry = recordA2Entry(row.card);
  const input = { ...jobInput(row), cardId: entry.cardId };
  const account = state.account ?? state.pendingProject?.account;
  if (account && account !== client.account) throw new GenerationNotReady("account");
  state.account = client.account;
  if (!state.project) {
    const refs = generationRefs(row.owner, input);
    // 旧版在途请求只能按上传编号对账。新请求在上传和实际建单前再核验一次。
    if (!state.creating) await client.requireReady();
    if (state.uploads.length < refs.length) {
      state.uploads.push(await client.upload(refs[state.uploads.length]));
      releaseGeneration(row, "planning", state);
      return;
    }
    state.project = await createProject(row, state, client, refs, directorBrief(entry.shop, input.intent, !refs.length));
    delete state.pendingProject;
    delete state.creating;
    releaseGeneration(row, "planning", state);
    return;
  }

  if (state.output) {
    await collectFilm(row, state, client);
    return;
  }

  if (state.script && !state.renderSubmitted) {
    if (state.renderAttempted) {
      const previous = (await client.project(state.project)).rounds[0].scripts?.find(
        /** 只核对已提交的这一份分镜。 */ (item): boolean => item.id === state.script);
      if (previous?.takes?.length) {
        state.renderSubmitted = true;
        releaseGeneration(row, "rendering", state);
        return;
      }
      // 暂无渲染记录不代表请求没有生效，不重新发起可能计费的请求。
      if (previous?.status === "failed") throw new LianjingError(modelProblem("video", previous.error));
      throw new LianjingError("尚未确认视频提交结果，请继续核对原任务。", true);
    }
    // 审片期间经营者可能撤回用途或停用门店。提交付费视频前用当前权限再次解析全部素材。
    generationRefs(row.owner, input);
    await client.requireReady();
    if (state.edited && row.plan && state.format) await client.edit(state.script, state.format, row.plan);
    state.renderAttempted = true;
    checkpoint(row, state);
    try { await client.render(state.script, row.id); }
    catch (error) {
      // 仅本次提交被明确拒绝才允许再试。后续对账阶段的鉴权失败不能删除待核对标记。
      if (error instanceof LianjingRejection) delete state.renderAttempted;
      throw error;
    }
    state.renderSubmitted = true;
    releaseGeneration(row, "rendering", state, {delay:4000});
    return;
  }

  const project = await client.project(state.project);
  const round = project.rounds[0];
  const script = state.script ? round.scripts?.find(item=>item.id === state.script) : round.scripts?.[0];
  if (script?.status === "failed") {
    const take = script.takes?.at(-1);
    throw new LianjingError(modelProblem("video", take?.error_message, script.error));
  }
  if (round.status === "canceled") throw new LianjingError("本次生成已取消，可重新发起出片");
  if (round.status === "failed") {
    const failed = round.steps?.find(step => step.status === "failed") ?? round.steps?.find(step => step.error);
    const stage = state.renderSubmitted ? "video" : failed?.step === "facts" && state.uploads.length ? "facts" : "plan";
    throw new LianjingError(modelProblem(stage, failed?.error, round.error));
  }
  if (!state.script && script && round.status === "ready") {
    const draft = await client.prompt(script.id);
    state.script = script.id;
    state.title = script.title;
    state.format = draft.format;
    releaseGeneration(row, input.mode === "review" ? "review" : "rendering", state, { plan: draft.prompt });
    return;
  }
  if (script?.status === "done") {
    const output = script.takes?.flatMap(take => take.outputs ?? []).find(item => item.asset_id && item.media_type === "video");
    if (!output?.asset_id) throw new LianjingError("连镜已结束，但未返回可下载的视频素材。");
    state.output = output.asset_id;
    releaseGeneration(row, "finalizing", state);
    return;
  }
  releaseGeneration(row, state.renderSubmitted ? "rendering" : "planning", state, { delay: state.renderSubmitted ? 5000 : 2000 });
}

/** 推进一次租约。外部依赖短时中断时有限退避，超出预算也保留原任务和对账依据。 */
export async function advanceGeneration(): Promise<boolean> {
  const row = claimGeneration();
  if (!row) return false;
  const state = JSON.parse(row.progress) as Progress;
  const started = Date.now();
  try {
    await advance(row, state, new LianjingClient(lianjingConfig()));
    if (row.attempts) console.info(`[A2] job=${row.id} stage=${row.status} recovered durationMs=${Date.now() - started}`);
  } catch (error) {
    const known = error instanceof LianjingError || error instanceof A2Error;
    const interrupted = error instanceof LianjingError && (error.transient || error.authentication);
    const retry = interrupted && row.attempts < 6;
    if (interrupted && !retry && !state.output) state.resumeStage = row.status;
    const category = error instanceof GenerationNotReady ? error.reason :
      interrupted ? "interrupted" : known ? "rejected" : "unexpected";
    if (!retry || !row.attempts) {
      console.warn(`[A2] job=${row.id} stage=${row.status} error=${category} retry=${retry} durationMs=${Date.now() - started}`);
    }
    const message = known ? error.message : "连镜返回的数据或成片无法读取，请联系经营者核对生成服务。";
    const pending = state.renderAttempted && !state.renderSubmitted
      ? "正在核对视频提交结果，请勿重复创建任务。" : "出片服务暂时中断，已保留进度。";
    releaseGeneration(row, retry ? row.status : "failed", state, {
      retry, error: interrupted ? pending : message, delay: retry ? Math.min(60000, 3000 * 2**row.attempts) : 0,
    });
  }
  return true;
}

interface WorkerState { timer?: ReturnType<typeof setInterval>; running: boolean }
const workerGlobal = globalThis as typeof globalThis & { a2GenerationWorker?: WorkerState };

/** 全进程一个轻量定时器；SQLite 的租约对多个 Next 实例同样生效。 */
export function startGenerationWorker(): void {
  const state = workerGlobal.a2GenerationWorker ??= { running:false };
  if (state.timer) return;
  const tick = async () => {
    if (state.running) return;
    state.running = true;
    try {
      for (let budget=0; budget<12; budget++) if (!(await advanceGeneration())) break;
    } catch (error) { console.error("[A2] 工作队列读取失败", error instanceof Error ? error.name : "unknown"); }
    finally { state.running=false; }
  };
  state.timer = setInterval(() => { void tick(); }, 1500);
  state.timer.unref?.();
  void tick();
}
