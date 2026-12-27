/** 上游生成近邻候选，B1 根据供应方 ID、地址和楼层核对门店身份。 */
import { execFile } from "node:child_process";
import { join } from "node:path";
import type { B1MapPlace } from "@/domain/b1/map-investigation";
import { getServerRuntimeConfig } from "@/config/runtime";

async function upstreamPairs(rows: B1MapPlace[], signal?: AbortSignal): Promise<Set<string>> {
  if (rows.length < 2) return new Set();
  const script = join(process.cwd(), "third-party", "site-selection", "poi_candidates.py");
  const output = await new Promise<string>((resolve, reject) => {
    const child = execFile(
      /* turbopackIgnore: true */ getServerRuntimeConfig().storage.b1MapPython,
      ["-I", "-B", script],
      { signal, timeout: 4500, encoding: "utf8", maxBuffer: 128 * 1024 },
      (err, stdout) => (err ? reject(err) : resolve(stdout)),
    );
    child.stdin?.on("error", () => {
      /* execFile 将启动失败或提前退出反馈给调用方。 */
    });
    child.stdin?.end(JSON.stringify(rows.map(({ name, lat, lng }) => ({ name, lat, lng }))));
  });
  const pairs: [number, number][] = JSON.parse(output);
  return new Set(pairs.map(([i, j]) => i + ":" + j));
}

export async function reconcilePlaces(
  rows: B1MapPlace[],
  signal?: AbortSignal,
): Promise<{ places: B1MapPlace[]; checked: boolean }> {
  let pairs = new Set<string>(),
    checked = true;
  try {
    pairs = await upstreamPairs(rows, signal);
  } catch {
    signal?.throwIfAborted();
    checked = false;
  }
  const kept: { index: number; place: B1MapPlace }[] = [];
  for (const [index, input] of rows.entries()) {
    const row = { ...input, references: [...input.references] };
    const sameId = kept.find(({ place }) =>
      place.references.some((ref) =>
        row.references.some((other) => ref.source === other.source && ref.id === other.id),
      ),
    );
    if (sameId) continue;
    let duplicate: B1MapPlace | undefined;
    const suspicious: B1MapPlace[] = [];
    for (const { index: earlier, place: candidate } of kept) {
      if (!pairs.has(earlier + ":" + index)) continue;
      const sameProvider = candidate.references.some((ref) => ref.source === row.source);
      const addressMatches =
        !!row.address && row.address.replace(/\s/g, "") === candidate.address.replace(/\s/g, "");
      if (
        !sameProvider &&
        addressMatches &&
        row.floor === candidate.floor &&
        row.name === candidate.name &&
        !candidate.needsReview
      ) {
        if (duplicate) suspicious.push(duplicate);
        duplicate = candidate;
      } else suspicious.push(candidate);
    }
    if (duplicate && !suspicious.length) {
      duplicate.references.push(...row.references);
      continue;
    }
    if (duplicate) suspicious.push(duplicate);
    if (suspicious.length) {
      row.needsReview = true;
      for (const candidate of suspicious) candidate.needsReview = true;
    }
    kept.push({ index, place: row });
  }
  const places = kept
    .map((item) => item.place)
    .sort((a, b) => (a.distanceMeters ?? Infinity) - (b.distanceMeters ?? Infinity));
  return { places, checked };
}
